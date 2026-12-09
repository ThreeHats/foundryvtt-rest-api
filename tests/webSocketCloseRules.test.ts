/**
 * WebSocketManager: what each close of the relay socket does next, and the
 * timers that bring the connection back.
 */
import { setupFoundryGlobals, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());
jest.mock('../src/ts/utils/connectionDialog', () => ({ openConnectionDialog: jest.fn() }));

const settings: Record<string, any> = {};
const fetchMock = jest.fn();

setupFoundryGlobals({
  game: { settings: { get: jest.fn((_m: string, k: string) => settings[k]), set: jest.fn() } },
  globals: {
    ui: { notifications: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } },
    ChatMessage: { create: jest.fn() },
    fetch: fetchMock,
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
  constructor(url: string) { this.url = url; MockWebSocket.instances.push(this); }
  addEventListener(type: string, cb: any): void { (this.listeners[type] ??= []).push(cb); }
  fire(type: string, event: any = {}): void { for (const cb of this.listeners[type] ?? []) cb(event); }
  send(data: string): void { this.sent.push(data); }
  close(): void { this.readyState = MockWebSocket.CLOSING; }
}
(global as any).WebSocket = MockWebSocket;

/* eslint-disable @typescript-eslint/no-var-requires */
const { WebSocketManager } = require('../src/ts/network/webSocketManager');
const { ModuleLogger } = require('../src/ts/utils/logger');
/* eslint-enable @typescript-eslint/no-var-requires */

const DEFERRED_POLL_MS = 30_000;
const notifications = () => (global as any).ui.notifications;
const lastSocket = () => MockWebSocket.instances[MockWebSocket.instances.length - 1];

function timers(mgr: any) {
  return { reconnect: mgr.reconnectTimer, giveUp: mgr.giveUpRetryTimer, deferred: mgr.deferredRetryTimer };
}

/** A manager with an authenticated socket. */
function connectedManager() {
  const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
  mgr.connect();
  const socket = lastSocket();
  socket.readyState = MockWebSocket.OPEN;
  socket.fire('open', {});
  socket.fire('message', { data: JSON.stringify({ type: 'auth-success' }) });
  expect(mgr.isConnected()).toBe(true);
  return { mgr, socket };
}

function closeSocket(socket: MockWebSocket, code: number, reason = '') {
  socket.readyState = MockWebSocket.CLOSED;
  socket.fire('close', { code, reason });
}

function relayAnswersActive(active: boolean) {
  fetchMock.mockImplementation(async () => ({ ok: true, json: async () => ({ active }) }));
}

beforeEach(() => {
  MockWebSocket.instances.length = 0;
  jest.clearAllMocks();
  jest.useFakeTimers();
  Object.assign(settings, { reconnectMaxAttempts: 20, reconnectBaseDelay: 1000, pingInterval: 30, customName: '' });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('a connection timeout with a late close event', () => {
  test('the reconnect that the closing socket refused runs when the socket closes', () => {
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
    mgr.connect();
    const first = lastSocket();

    jest.advanceTimersByTime(5000); // the connection timeout closes the socket
    expect(first.readyState).toBe(MockWebSocket.CLOSING);
    jest.advanceTimersByTime(1000); // the reconnect timer fires, and connect() refuses
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(timers(mgr)).toEqual({ reconnect: null, giveUp: null, deferred: null });

    closeSocket(first, 1006);

    expect(MockWebSocket.instances).toHaveLength(2);
    expect((mgr as any).socket).toBe(lastSocket());
    mgr.disconnect();
  });

  test('disconnect() cancels the pending connect', () => {
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
    mgr.connect();
    const first = lastSocket();
    jest.advanceTimersByTime(6000);

    mgr.disconnect();
    closeSocket(first, 1006);

    expect(MockWebSocket.instances).toHaveLength(1);
  });
});

describe('1000 "Replaced by reconnect": a second tab took the slot', () => {
  test('the tab goes to the deferred state, with a notice and a poll', () => {
    const { mgr, socket } = connectedManager();
    notifications().info.mockClear();
    ((global as any).Hooks.callAll as jest.Mock).mockClear();

    closeSocket(socket, 1000, 'Replaced by reconnect');

    expect((mgr as any).deferredByDuplicate).toBe(true);
    expect(notifications().info).toHaveBeenCalledWith("REST API: Connected through another GM's browser.");
    expect((global as any).Hooks.callAll).toHaveBeenCalledWith('foundry-rest-api.relayDeferred');
    expect(timers(mgr)).toEqual({ reconnect: null, giveUp: null, deferred: expect.anything() });
    expect((mgr as any).deferredRetryTimer).not.toBeNull();
    mgr.disconnect();
  });

  test('the poll does not connect while the relay says that the slot is in use', async () => {
    const { mgr, socket } = connectedManager();
    relayAnswersActive(true);
    closeSocket(socket, 1000, 'Replaced by reconnect');

    await jest.advanceTimersByTimeAsync(DEFERRED_POLL_MS * 3);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0][0]).toBe('https://relay.test/api/clients/client-1/active');
    expect(MockWebSocket.instances).toHaveLength(1);
    expect((mgr as any).deferredRetryTimer).not.toBeNull();
    mgr.disconnect();
  });

  test('the poll connects again after the other tab left', async () => {
    const { mgr, socket } = connectedManager();
    relayAnswersActive(true);
    closeSocket(socket, 1000, 'Replaced by reconnect');
    await jest.advanceTimersByTimeAsync(DEFERRED_POLL_MS);
    expect(MockWebSocket.instances).toHaveLength(1);

    relayAnswersActive(false);
    await jest.advanceTimersByTimeAsync(DEFERRED_POLL_MS);

    expect(MockWebSocket.instances).toHaveLength(2);
    mgr.disconnect();
  });

  test.each([
    ['the request fails', async () => { throw new Error('offline'); }],
    ['the relay answers 500', async () => ({ ok: false, status: 500, json: async () => ({}) })],
  ])('the poll continues and does not connect when %s', async (_name, impl) => {
    const { mgr, socket } = connectedManager();
    fetchMock.mockImplementation(impl as any);
    closeSocket(socket, 1000, 'Replaced by reconnect');

    await jest.advanceTimersByTimeAsync(DEFERRED_POLL_MS);

    expect(MockWebSocket.instances).toHaveLength(1);
    expect((mgr as any).deferredRetryTimer).not.toBeNull();
    mgr.disconnect();
  });

  test('a 404 answer stops the poll and tells the GM to reload', async () => {
    const { mgr, socket } = connectedManager();
    fetchMock.mockImplementation(async () => ({ ok: false, status: 404, json: async () => ({ error: 'Unknown clientId' }) }));
    closeSocket(socket, 1000, 'Replaced by reconnect');

    await jest.advanceTimersByTimeAsync(DEFERRED_POLL_MS * 3);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(timers(mgr)).toEqual({ reconnect: null, giveUp: null, deferred: null });
    expect((mgr as any).deferredByDuplicate).toBe(false);
    expect(notifications().warn).toHaveBeenCalledWith(
      'REST API: Another tab or GM holds the connection. Reload this page to connect.', { permanent: true });
  });

  test('a GM who leaves starts the relay question, not a direct connect', async () => {
    const { mgr, socket } = connectedManager();
    relayAnswersActive(true);
    closeSocket(socket, 1000, 'Replaced by reconnect');

    (mgr as any).onUserDisconnected();
    await jest.advanceTimersByTimeAsync(0);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(MockWebSocket.instances).toHaveLength(1);
    mgr.disconnect();
  });

  test('a 4004 deferral still polls with a direct connect', async () => {
    const { mgr, socket } = connectedManager();
    closeSocket(socket, 4004, 'Client ID already connected');

    await jest.advanceTimersByTimeAsync(DEFERRED_POLL_MS);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(MockWebSocket.instances).toHaveLength(2);
    mgr.disconnect();
  });

  test('a 1000 close with a different reason still stops', async () => {
    const { mgr, socket } = connectedManager();
    closeSocket(socket, 1000, '');

    expect((mgr as any).deferredByDuplicate).toBe(false);
    expect(timers(mgr)).toEqual({ reconnect: null, giveUp: null, deferred: null });
    await jest.advanceTimersByTimeAsync(DEFERRED_POLL_MS * 2);
    expect(MockWebSocket.instances).toHaveLength(1);
  });
});

describe('timer settings below the lower limit', () => {
  test.each([0, '', null, undefined, NaN, -5])('a reconnect base delay of %p waits 250 ms', (value) => {
    settings.reconnectBaseDelay = value;
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
    mgr.connect();
    closeSocket(lastSocket(), 1006);

    jest.advanceTimersByTime(249);
    expect(MockWebSocket.instances).toHaveLength(1);
    jest.advanceTimersByTime(1);
    expect(MockWebSocket.instances).toHaveLength(2);
    mgr.disconnect();
  });

  test('a reconnect base delay above the limit stays as it is', () => {
    settings.reconnectBaseDelay = 2000;
    const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
    mgr.connect();
    closeSocket(lastSocket(), 1006);

    jest.advanceTimersByTime(1999);
    expect(MockWebSocket.instances).toHaveLength(1);
    jest.advanceTimersByTime(1);
    expect(MockWebSocket.instances).toHaveLength(2);
    mgr.disconnect();
  });

  test.each([0, '', null, 1])('a ping interval of %p sends a ping each 5 seconds', (value) => {
    settings.pingInterval = value;
    const { mgr, socket } = connectedManager();
    const pings = () => socket.sent.filter(m => JSON.parse(m).type === 'ping').length;
    const first = pings();

    jest.advanceTimersByTime(4999);
    expect(pings()).toBe(first);
    jest.advanceTimersByTime(1);
    expect(pings()).toBe(first + 1);
    mgr.disconnect();
  });
});

describe('a GM whisper that Foundry rejects', () => {
  test('the connect and disconnect whispers log the rejection', async () => {
    const create = (global as any).ChatMessage.create as jest.Mock;
    create.mockImplementation(async () => { throw new Error('no permission'); });
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);

    const { socket } = connectedManager();
    closeSocket(socket, 4000, 'bind failed');
    jest.useRealTimers();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    process.off('unhandledRejection', onRejection);
    create.mockReset();

    expect(rejections).toEqual([]);
    const warnings = (ModuleLogger.warn as jest.Mock).mock.calls.map(c => c[0]);
    expect(warnings).toContain('Failed to post connect chat message:');
    expect(warnings).toContain('Failed to post disconnect chat message:');
  });
});

describe('disconnect() before an unpair', () => {
  test('the 4002 close of the relay then gives no error and no dialog', () => {
    const { mgr, socket } = connectedManager();
    mgr.disconnect();
    notifications().error.mockClear();

    closeSocket(socket, 4002, 'Unpaired by owner');

    expect(notifications().error).not.toHaveBeenCalled();
    expect((global as any).game.settings.set).not.toHaveBeenCalled();
    expect(timers(mgr)).toEqual({ reconnect: null, giveUp: null, deferred: null });
  });
});
