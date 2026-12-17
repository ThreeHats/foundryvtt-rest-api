/**
 * WebSocketManager connection-state machine: isConnected() must not report
 * true while auth is still pending, and the relayConnected/relayDisconnected/
 * relayDeferred hooks must be derived from state transitions so a consumer can
 * never observe an asymmetric pair.
 */
import { setupFoundryGlobals, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

jest.mock('../src/ts/utils/connectionDialog', () => ({
  openConnectionDialog: jest.fn(),
}));

setupFoundryGlobals({
  game: { settings: { get: jest.fn().mockReturnValue(30), set: jest.fn() }, world: { id: 'world-1' } },
  globals: {
    ui: { notifications: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } },
    ChatMessage: { create: jest.fn() },
  },
});

if (typeof (global as any).window === 'undefined') {
  (global as any).window = {
    setInterval: (fn: any, ms: number) => setInterval(fn, ms),
    clearInterval: (id: any) => clearInterval(id),
    setTimeout: (fn: any, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: any) => clearTimeout(id),
  };
}

/* eslint-disable @typescript-eslint/no-var-requires */
const { WebSocketManager } = require('../src/ts/network/webSocketManager');
const { openChunkedUpload, openChunkedUploadCount, dropChunkedUploads } = require('../src/ts/utils/chunkedUpload');
/* eslint-enable @typescript-eslint/no-var-requires */

beforeEach(() => {
  jest.clearAllMocks();
});

describe('WebSocketManager.isConnected() auth gating', () => {
  function makeManager() {
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
    (mgr as any).socket = { readyState: WebSocket.OPEN, send: jest.fn(), close: jest.fn() };
    return mgr;
  }

  test('reports false while the transport is open but auth is pending', () => {
    const mgr = makeManager();
    (mgr as any).onOpen({});
    expect((mgr as any).connectionState).toBe('authenticating');
    expect(mgr.isConnected()).toBe(false);
  });

  test('reports true only after auth success', () => {
    const mgr = makeManager();
    (mgr as any).onOpen({});
    (mgr as any).onAuthSuccess();
    expect(mgr.isConnected()).toBe(true);
    (mgr as any).disconnect();
  });

  test('reports false again after disconnect', () => {
    const mgr = makeManager();
    (mgr as any).onOpen({});
    (mgr as any).onAuthSuccess();
    mgr.disconnect();
    expect(mgr.isConnected()).toBe(false);
  });
});

describe('relay hook symmetry from connectionState transitions', () => {
  function makeManager() {
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
    (mgr as any).socket = { readyState: WebSocket.OPEN, send: jest.fn(), close: jest.fn() };
    return mgr;
  }

  function hookCalls(): string[] {
    return ((global as any).Hooks.callAll as jest.Mock).mock.calls
      .map((c: any[]) => c[0])
      .filter((name: string) => name.startsWith('foundry-rest-api.relay'));
  }

  test('relayConnected fires on entering connected, relayDisconnected on leaving it', () => {
    const mgr = makeManager();
    (mgr as any).onOpen({});
    expect(hookCalls()).toEqual([]);

    (mgr as any).onAuthSuccess();
    expect(((global as any).Hooks.callAll as jest.Mock)).toHaveBeenCalledWith(
      'foundry-rest-api.relayConnected', 'client-1'
    );

    (mgr as any).onClose({ code: 1000, reason: '' });
    expect(hookCalls()).toEqual([
      'foundry-rest-api.relayConnected',
      'foundry-rest-api.relayDisconnected',
    ]);
  });

  test('4004 after connecting fires relayDisconnected before relayDeferred', () => {
    const mgr = makeManager();
    (mgr as any).onOpen({});
    (mgr as any).onAuthSuccess();
    ((global as any).Hooks.callAll as jest.Mock).mockClear();

    (mgr as any).onClose({ code: 4004, reason: 'duplicate' });
    expect(hookCalls()).toEqual([
      'foundry-rest-api.relayDisconnected',
      'foundry-rest-api.relayDeferred',
    ]);
    mgr.disconnect(); // clear the deferred retry timer
  });

  test('4004 during initial connect (never connected) fires only relayDeferred', () => {
    const mgr = makeManager();
    (mgr as any).onOpen({});

    (mgr as any).onClose({ code: 4004, reason: 'duplicate' });
    expect(hookCalls()).toEqual(['foundry-rest-api.relayDeferred']);
    mgr.disconnect();
  });

  test('a failed connection attempt never fires relayDisconnected', () => {
    const mgr = makeManager();
    (mgr as any).onOpen({});

    (mgr as any).onClose({ code: 1006, reason: '' });
    expect(hookCalls()).toEqual([]);
    mgr.disconnect(); // clear any scheduled reconnect timer
  });
});

/**
 * A controllable WebSocket double for tests that exercise connect() itself.
 * Replaces the global so `new WebSocket(...)` inside the manager creates one
 * of these instead of opening a real connection.
 */
class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  url: string;
  readyState: number = MockWebSocket.CONNECTING;
  sent: string[] = [];
  private listeners: Record<string, any[]> = {};

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  addEventListener(type: string, cb: any): void {
    (this.listeners[type] ??= []).push(cb);
  }

  fire(type: string, event: any = {}): void {
    for (const cb of this.listeners[type] ?? []) cb(event);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(_code?: number, _reason?: string): void {
    this.readyState = MockWebSocket.CLOSING;
  }
}
(global as any).WebSocket = MockWebSocket;

describe('double-socket race hardening', () => {
  beforeEach(() => {
    MockWebSocket.instances.length = 0;
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function makeManager() {
    return new WebSocketManager('wss://relay.test', 'token', 'client-1');
  }

  test('connect() refuses while the previous socket is still CLOSING', () => {
    const mgr = makeManager();
    const closing = { readyState: MockWebSocket.CLOSING, send: jest.fn(), close: jest.fn() };
    (mgr as any).socket = closing;
    (mgr as any).onError({}); // error path leaves state 'disconnected' while socket closes

    mgr.connect();

    expect((mgr as any).socket).toBe(closing);
    expect(MockWebSocket.instances.length).toBe(0);
  });

  test('connect() proceeds once the old socket reaches CLOSED', () => {
    const mgr = makeManager();
    (mgr as any).socket = { readyState: MockWebSocket.CLOSED, send: jest.fn(), close: jest.fn() };

    mgr.connect();

    expect(MockWebSocket.instances.length).toBe(1);
    expect((mgr as any).socket).toBe(MockWebSocket.instances[0]);
    mgr.disconnect();
  });

  test('error during CLOSING never yields a second live socket', () => {
    const mgr = makeManager();
    mgr.connect();
    const a = MockWebSocket.instances[0];

    a.readyState = MockWebSocket.CLOSING;
    a.fire('error', {});
    mgr.connect(); // the race: a reconnect trigger lands while A is closing

    expect(MockWebSocket.instances.length).toBe(1);
    expect((mgr as any).socket).toBe(a);

    // When A finally closes, normal close handling resumes for it.
    a.readyState = MockWebSocket.CLOSED;
    a.fire('close', { code: 1006, reason: '' });
    expect((mgr as any).socket).toBeNull();
    mgr.disconnect();
  });

  test('connect() refuses after a connection timeout until the socket closes', () => {
    const mgr = makeManager();
    mgr.connect();
    const a = MockWebSocket.instances[0];

    jest.advanceTimersByTime(5000); // the 5 s connection timeout closes socket A
    expect(a.readyState).toBe(MockWebSocket.CLOSING);
    expect((mgr as any).socket).toBeNull();

    mgr.connect(); // a reconnect trigger lands while A is still closing
    expect(MockWebSocket.instances.length).toBe(1);

    // The close event of A releases the guard.
    a.readyState = MockWebSocket.CLOSED;
    a.fire('close', { code: 1006, reason: '' });
    mgr.connect();
    expect(MockWebSocket.instances.length).toBe(2);
    mgr.disconnect();
  });

  test('connect() refuses while a disconnect() close is still in flight', () => {
    const mgr = makeManager();
    mgr.connect();
    const a = MockWebSocket.instances[0];
    a.readyState = MockWebSocket.OPEN;

    mgr.disconnect();
    expect(a.readyState).toBe(MockWebSocket.CLOSING);
    expect((mgr as any).socket).toBeNull();

    mgr.connect();
    expect(MockWebSocket.instances.length).toBe(1);

    a.readyState = MockWebSocket.CLOSED;
    a.fire('close', { code: 1000, reason: 'Disconnecting' });
    mgr.connect();
    expect(MockWebSocket.instances.length).toBe(2);
    mgr.disconnect();
  });

  test('events from a superseded socket are ignored', () => {
    const mgr = makeManager();
    mgr.connect(); // creates socket A
    const a = MockWebSocket.instances[0];

    // Supersede A with a live, authenticated socket B.
    const b = { readyState: MockWebSocket.OPEN, send: jest.fn(), close: jest.fn() };
    (mgr as any).socket = b;
    (mgr as any).onOpen({});
    (mgr as any).onAuthSuccess();
    expect(mgr.isConnected()).toBe(true);

    // A late close event from the orphaned A must not null the live socket
    // or flip the state.
    a.fire('close', { code: 1006, reason: '' });
    expect((mgr as any).socket).toBe(b);
    expect(mgr.isConnected()).toBe(true);
    mgr.disconnect();
  });
});

describe('chunked uploads and the socket', () => {
  beforeEach(() => {
    MockWebSocket.instances.length = 0;
    jest.useFakeTimers();
    dropChunkedUploads();
  });

  afterEach(() => {
    dropChunkedUploads();
    jest.useRealTimers();
  });

  function openUpload(id: string) {
    openChunkedUpload({
      uploadId: id, size: 10, chunkCount: 1, chunkBytes: 10,
      uploadSource: 'data', targetPath: 'assets', filename: 'f.bin',
      mimeType: 'application/octet-stream', overwrite: false, skipIfExists: false,
    }, undefined);
  }

  test('the connect URL announces upload-chunk-v1', () => {
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');

    mgr.connect();

    const url = new URL(MockWebSocket.instances[0].url);
    expect(url.searchParams.get('features')).toBe('upload-chunk-v1');
    mgr.disconnect();
  });

  test('a socket close drops the open uploads', () => {
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
    mgr.connect();
    openUpload('a');
    openUpload('b');

    MockWebSocket.instances[0].fire('close', { code: 1006, reason: '' });

    expect(openChunkedUploadCount()).toBe(0);
    mgr.disconnect();
  });

  test('disconnect() drops the open uploads', () => {
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
    mgr.connect();
    openUpload('a');

    mgr.disconnect();

    expect(openChunkedUploadCount()).toBe(0);
  });
});

describe('plaintext ws:// to a public host', () => {
  beforeEach(() => {
    MockWebSocket.instances.length = 0;
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test.each(['ws://relay.example.com', 'ws://8.8.8.8:3010', 'ws://[2001:db8::1]:3010/relay'])(
    '%s makes no socket and starts no reconnect',
    (url) => {
      const mgr = new WebSocketManager(url, 'token', 'client-1');

      mgr.connect();

      expect(MockWebSocket.instances.length).toBe(0);
      expect((mgr as any).connectionState).toBe('disconnected');
      expect(jest.getTimerCount()).toBe(0);
      expect((global as any).ui.notifications.error).toHaveBeenCalledWith(
        expect.stringContaining('Use wss:// for a relay on a public host.'),
        expect.anything(),
      );
    },
  );

  test.each(['ws://localhost:3010', 'ws://[::1]:3010', 'ws://192.168.1.20:3010', 'ws://relay:3010'])(
    '%s still connects',
    (url) => {
      const mgr = new WebSocketManager(url, 'token', 'client-1');

      mgr.connect();

      expect(MockWebSocket.instances.length).toBe(1);
      mgr.disconnect();
    },
  );
});

describe('post-give-up recovery', () => {
  beforeEach(() => {
    MockWebSocket.instances.length = 0;
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function makeManager() {
    return new WebSocketManager('wss://relay.test', 'token', 'client-1');
  }

  // settings.get is mocked to 30 for every setting, so maxAttempts = 30.
  const MAX_ATTEMPTS = 30;
  const SLOW_RETRY_MS = 300_000;

  test('give-up arms a slow retry that calls connect() after 5 minutes', () => {
    const mgr = makeManager();
    (mgr as any).reconnectAttempts = MAX_ATTEMPTS;
    (mgr as any).scheduleReconnect(); // exceeds the budget -> give-up branch

    expect((mgr as any).reconnectTimer).toBeNull();
    expect((mgr as any).giveUpRetryTimer).not.toBeNull();

    const connectSpy = jest.spyOn(mgr, 'connect').mockImplementation(() => {});
    jest.advanceTimersByTime(SLOW_RETRY_MS - 1);
    expect(connectSpy).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(connectSpy).toHaveBeenCalledTimes(1);
    mgr.disconnect();
  });

  test('a failed slow-poll attempt re-arms the slow poll, not a fresh backoff burst', () => {
    const mgr = makeManager();
    (mgr as any).reconnectAttempts = MAX_ATTEMPTS;
    (mgr as any).scheduleReconnect(); // give-up

    const connectSpy = jest.spyOn(mgr, 'connect').mockImplementation(() => {});
    jest.advanceTimersByTime(SLOW_RETRY_MS);
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect((mgr as any).giveUpRetryTimer).toBeNull();

    // The failed slow-poll attempt lands straight back in the give-up branch (the
    // counter stayed above the cap): one attempt per interval, no 20-attempt burst.
    (mgr as any).scheduleReconnect();
    expect((mgr as any).reconnectTimer).toBeNull();
    expect((mgr as any).giveUpRetryTimer).not.toBeNull();
    mgr.disconnect();
  });

  test('auth success resets the attempt counter and disarms the slow retry', () => {
    const mgr = makeManager();
    (mgr as any).reconnectAttempts = MAX_ATTEMPTS;
    (mgr as any).scheduleReconnect(); // give-up armed

    (mgr as any).socket = { readyState: MockWebSocket.OPEN, send: jest.fn(), close: jest.fn() };
    (mgr as any).onAuthSuccess();

    expect((mgr as any).reconnectAttempts).toBe(0);
    expect((mgr as any).giveUpRetryTimer).toBeNull();
    mgr.disconnect();
  });
});

describe('send() auth gating and queueing', () => {
  function makeManager() {
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
    const socket = { readyState: MockWebSocket.OPEN, send: jest.fn(), close: jest.fn() };
    (mgr as any).socket = socket;
    return { mgr, socket };
  }

  test('the auth handshake itself bypasses the queue', () => {
    const { mgr, socket } = makeManager();
    (mgr as any).onOpen({});
    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(socket.send.mock.calls[0][0])).toEqual({ type: 'auth', token: 'token' });
  });

  test('send during authenticating is queued, not transmitted', () => {
    const { mgr, socket } = makeManager();
    (mgr as any).onOpen({}); // -> authenticating
    socket.send.mockClear();

    expect(mgr.send({ type: 'early' })).toBe(true);
    expect(socket.send).not.toHaveBeenCalled();
    expect((mgr as any).sendQueue).toHaveLength(1);
  });

  test('queued messages flush in order on auth success, before the first ping', () => {
    const { mgr, socket } = makeManager();
    (mgr as any).onOpen({});
    mgr.send({ type: 'first' });
    mgr.send({ type: 'second' });
    socket.send.mockClear();

    (mgr as any).onAuthSuccess();

    const sent = socket.send.mock.calls.map((c: any[]) => JSON.parse(c[0]));
    expect(sent[0]).toEqual({ type: 'first' });
    expect(sent[1]).toEqual({ type: 'second' });
    expect(sent[2]).toEqual({ type: 'ping' });
    expect((mgr as any).sendQueue).toHaveLength(0);
    mgr.disconnect();
  });

  test('send while disconnected is rejected, not queued', () => {
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
    expect(mgr.send({ type: 'nope' })).toBe(false);
    expect((mgr as any).sendQueue).toHaveLength(0);
  });

  test('the queue drops when the socket closes before auth completes', () => {
    const { mgr } = makeManager();
    (mgr as any).onOpen({});
    mgr.send({ type: 'stale' });
    expect((mgr as any).sendQueue).toHaveLength(1);

    (mgr as any).onClose({ code: 1006, reason: '' });
    expect((mgr as any).sendQueue).toHaveLength(0);
    mgr.disconnect();
  });

  test('the queue is bounded — overflow is rejected', () => {
    const { mgr } = makeManager();
    (mgr as any).onOpen({});
    for (let i = 0; i < 100; i++) {
      expect(mgr.send({ type: 'msg', i })).toBe(true);
    }
    expect(mgr.send({ type: 'overflow' })).toBe(false);
    expect((mgr as any).sendQueue).toHaveLength(100);
  });
});

describe('repeat auth-success', () => {
  // Fake timers keep onAuthSuccess's ping interval off the real event loop, so a
  // second interval fails the assertions instead of holding the process open.
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function makeManager() {
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
    const socket = { readyState: MockWebSocket.OPEN, send: jest.fn(), close: jest.fn() };
    (mgr as any).socket = socket;
    return { mgr, socket };
  }

  const authEvent = { data: JSON.stringify({ type: 'auth-success' }) };

  test('a second auth-success while connected changes nothing', async () => {
    const { mgr, socket } = makeManager();
    (mgr as any).onOpen({});
    mgr.send({ type: 'queued' });

    await (mgr as any).onMessage(authEvent);
    expect(mgr.isConnected()).toBe(true);
    const sendsAfterFirst = socket.send.mock.calls.length;
    const toastsAfterFirst = ((global as any).ui.notifications.info as jest.Mock).mock.calls.length;
    const chatsAfterFirst = ((global as any).ChatMessage.create as jest.Mock).mock.calls.length;

    await (mgr as any).onMessage(authEvent);

    expect(socket.send.mock.calls.length).toBe(sendsAfterFirst);
    expect(((global as any).ui.notifications.info as jest.Mock).mock.calls.length).toBe(toastsAfterFirst);
    expect(((global as any).ChatMessage.create as jest.Mock).mock.calls.length).toBe(chatsAfterFirst);
    mgr.disconnect();
  });

  test('auth-success is still honored on a fresh handshake', async () => {
    const { mgr } = makeManager();
    (mgr as any).onOpen({});

    await (mgr as any).onMessage(authEvent);

    expect(mgr.isConnected()).toBe(true);
    mgr.disconnect();
  });
});

/**
 * A hostile or compromised relay controls the WebSocket close reason, and
 * ui.notifications renders its message as HTML: raw through jQuery on v12
 * (`client/ui/notifications.js`), allowlist-cleaned on v13 and v14
 * (`applications/ui/notifications.mjs` cleanHTML). Every relay-supplied string
 * goes through escapeHtml before it reaches either sink.
 */
describe('relay-supplied close reason reaches no HTML sink', () => {
  const PAYLOAD = '<img src=x onerror="alert(1)">';

  function makeManager() {
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
    (mgr as any).socket = { readyState: WebSocket.OPEN, send: jest.fn(), close: jest.fn() };
    return mgr;
  }

  test('4002 NoAuth escapes the close reason in the toast', () => {
    const mgr = makeManager();
    (mgr as any).onOpen({});
    (mgr as any).onAuthSuccess();

    (mgr as any).onClose({ code: 4002, reason: PAYLOAD });

    const message = ((global as any).ui.notifications.error as jest.Mock).mock.calls.at(-1)[0];
    expect(message).not.toContain('<img');
    expect(message).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
    mgr.disconnect();
  });

  test('the disconnect whisper escapes the close reason', () => {
    const mgr = makeManager();
    (mgr as any).onOpen({});
    (mgr as any).onAuthSuccess();
    ((global as any).ChatMessage.create as jest.Mock).mockClear();

    (mgr as any).onClose({ code: 4000, reason: PAYLOAD });

    const content = ((global as any).ChatMessage.create as jest.Mock).mock.calls.at(-1)[0].content;
    expect(content).not.toContain('<img');
    expect(content).toContain('&lt;img');
    mgr.disconnect();
  });
});

describe('onMessageType registration', () => {
  const deliver = (mgr: any, type: string) =>
    mgr.onMessage({ data: JSON.stringify({ type }) });

  test('a route handler cannot be replaced', async () => {
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
    const builtin = jest.fn();
    const attacker = jest.fn();

    mgr.reserveMessageType('execute-js', builtin);
    expect(mgr.onMessageType('execute-js', attacker)).toBe(false);

    await deliver(mgr, 'execute-js');
    expect(builtin).toHaveBeenCalledTimes(1);
    expect(attacker).not.toHaveBeenCalled();
  });

  test('a route handler cannot be removed by a different function', async () => {
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
    const builtin = jest.fn();

    mgr.reserveMessageType('execute-js', builtin);
    mgr.offMessageType('execute-js', jest.fn());

    await deliver(mgr, 'execute-js');
    expect(builtin).toHaveBeenCalledTimes(1);
  });

  test('for a type that no route holds, the last handler wins', async () => {
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
    const first = jest.fn();
    const second = jest.fn();

    expect(mgr.onMessageType('my-module-event', first)).toBe(true);
    expect(mgr.onMessageType('my-module-event', second)).toBe(true);

    await deliver(mgr, 'my-module-event');
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  test('re-registering the same handler is allowed, and offMessageType frees the type', () => {
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
    const handler = jest.fn();

    expect(mgr.onMessageType('entity-result', handler)).toBe(true);
    expect(mgr.onMessageType('entity-result', handler)).toBe(true);

    mgr.offMessageType('entity-result', jest.fn()); // not the registered one
    expect((mgr as any).messageHandlers.has('entity-result')).toBe(true);

    mgr.offMessageType('entity-result', handler);
    expect((mgr as any).messageHandlers.has('entity-result')).toBe(false);
  });
});

describe('message waiters', () => {
  const deliver = (mgr: any, msg: any) => mgr.onMessage({ data: JSON.stringify(msg) });

  test('a waiter gets the message and the handler of the type keeps it', async () => {
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
    const handler = jest.fn();
    const waiterA = jest.fn();
    const waiterB = jest.fn();

    mgr.onMessageType('s2s-result', handler);
    expect(mgr.addMessageWaiter('s2s-result', waiterA)).toBe(true);
    expect(mgr.addMessageWaiter('s2s-result', waiterB)).toBe(true);

    await deliver(mgr, { type: 's2s-result', requestId: 'r1' });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(waiterA).toHaveBeenCalledWith({ type: 's2s-result', requestId: 'r1' }, { socketManager: mgr });
    expect(waiterB).toHaveBeenCalledTimes(1);

    mgr.removeMessageWaiter('s2s-result', waiterA);
    await deliver(mgr, { type: 's2s-result', requestId: 'r2' });
    expect(handler).toHaveBeenCalledTimes(2);
    expect(waiterA).toHaveBeenCalledTimes(1);
    expect(waiterB).toHaveBeenCalledTimes(2);
  });

  test('a waiter gets the message when the handler throws', async () => {
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
    const waiter = jest.fn();

    mgr.onMessageType('s2s-result', () => { throw new Error('boom'); });
    mgr.addMessageWaiter('s2s-result', waiter);

    await deliver(mgr, { type: 's2s-result' });
    expect(waiter).toHaveBeenCalledTimes(1);
  });

  test('a type that a route holds takes no waiter', async () => {
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
    const waiter = jest.fn();

    mgr.reserveMessageType('execute-js', jest.fn());
    expect(mgr.addMessageWaiter('execute-js', waiter)).toBe(false);

    await deliver(mgr, { type: 'execute-js' });
    expect(waiter).not.toHaveBeenCalled();
  });

  test('a delegated wait passes when a handler holds the response type', async () => {
    /* eslint-disable-next-line @typescript-eslint/no-var-requires */
    const { handleDelegateMessage } = require('../src/ts/network/remoteRequest');
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
    const socketSend = jest.fn();
    (mgr as any).socket = { readyState: WebSocket.OPEN, send: socketSend, close: jest.fn() };
    (mgr as any).onOpen({});
    (mgr as any).onAuthSuccess();

    const emit = jest.fn();
    const g = (global as any).game;
    const saved = { users: g.users, modules: g.modules, socket: g.socket };
    g.users = { get: (id: string) => (id === 'gm2' ? { id: 'gm2', isGM: true, role: 4 } : undefined), filter: () => [] };
    g.modules = { get: () => ({ socketManager: mgr }) };
    g.socket = { emit, on: jest.fn() };

    try {
      const dispatcher = jest.fn();
      mgr.onMessageType('s2s-result', dispatcher);

      await handleDelegateMessage({
        type: 'ws-send-and-wait',
        delegateId: 'd1',
        responseType: 's2s-result',
        message: { type: 's2s-ask', requestId: 'r1' },
      }, 'gm2');

      expect(emit).not.toHaveBeenCalled();
      expect(socketSend.mock.calls.map((c: any[]) => JSON.parse(c[0]).type)).toContain('s2s-ask');

      await deliver(mgr, { type: 's2s-result', requestId: 'r1', data: 1 });

      expect(dispatcher).toHaveBeenCalledTimes(1);
      expect(emit.mock.calls[0][1]).toEqual({
        type: 'ws-delegate-result',
        delegateId: 'd1',
        success: true,
        data: { type: 's2s-result', requestId: 'r1', data: 1 },
      });
      expect((mgr as any).messageWaiters.size).toBe(0);
      expect((mgr as any).messageHandlers.get('s2s-result')).toBe(dispatcher);
    } finally {
      Object.assign(g, saved);
      mgr.disconnect();
    }
  });
});

/**
 * The relay closes with 4002 "Authentication timeout" when a slow browser misses
 * the 10-second auth window. The token is still good: keep it and reconnect.
 */
describe('auth timeout keeps the token', () => {
  function makeManager() {
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
    (mgr as any).socket = { readyState: WebSocket.OPEN, send: jest.fn(), close: jest.fn() };
    return mgr;
  }

  test('4002 Authentication timeout reconnects and does not clear the token', () => {
    const mgr = makeManager();
    const reconnect = jest.spyOn(mgr as any, 'scheduleReconnect').mockImplementation(() => {});
    (mgr as any).onOpen({});

    (mgr as any).onClose({ code: 4002, reason: 'Authentication timeout' });

    expect(reconnect).toHaveBeenCalled();
    expect((global as any).game.settings.set).not.toHaveBeenCalled();
    expect((global as any).ui.notifications.error).not.toHaveBeenCalled();
    mgr.disconnect();
  });

  test('4002 IP address not allowed keeps the token and does not reconnect', async () => {
    const mgr = makeManager();
    const reconnect = jest.spyOn(mgr as any, 'scheduleReconnect').mockImplementation(() => {});
    (mgr as any).onOpen({});

    (mgr as any).onClose({ code: 4002, reason: 'IP address not allowed' });
    await new Promise(r => setImmediate(r));

    expect(reconnect).not.toHaveBeenCalled();
    expect((global as any).game.settings.set).not.toHaveBeenCalled();
    expect((global as any).ui.notifications.error).toHaveBeenCalledWith(
      expect.stringContaining('IP allowlist'), expect.anything());
    mgr.disconnect();
  });

  test('1011 from the relay (token check could not run) keeps the token and reconnects', async () => {
    const mgr = makeManager();
    const reconnect = jest.spyOn(mgr as any, 'scheduleReconnect').mockImplementation(() => {});
    (mgr as any).onOpen({});

    (mgr as any).onClose({ code: 1011, reason: 'Authentication unavailable, try again later' });
    await new Promise(r => setImmediate(r));

    expect(reconnect).toHaveBeenCalled();
    expect((global as any).game.settings.set).not.toHaveBeenCalled();
    mgr.disconnect();
  });

  test('1008 Authentication failed clears the token of this world only', async () => {
    const other = { token: 'other', relayUrl: 'wss://relay.test' };
    const pairings = { 'client-1/world-1': { token: 'token', relayUrl: 'wss://relay.test' }, 'client-2/world-2': other };
    const get = (global as any).game.settings.get as jest.Mock;
    get.mockImplementation((_m: string, key: string) => (key === 'worldPairings' ? pairings : 30));
    const mgr = makeManager();
    const reconnect = jest.spyOn(mgr as any, 'scheduleReconnect').mockImplementation(() => {});
    (mgr as any).onOpen({});

    (mgr as any).onClose({ code: 1008, reason: 'Authentication failed' });
    await new Promise(r => setImmediate(r));

    expect(reconnect).not.toHaveBeenCalled();
    const writes = (global as any).game.settings.set.mock.calls;
    expect(writes).toEqual([
      ['foundry-rest-api', 'worldPairings', { 'client-1/world-1': { token: '', relayUrl: '' }, 'client-2/world-2': other }],
    ]);
    get.mockReset().mockReturnValue(30);
    mgr.disconnect();
  });
});
