/**
 * The Connection dialog: what a pairing stores, and what Unpair does with the
 * token of this browser.
 */
import { setupFoundryGlobals, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

const settings: Record<string, any> = {};
let fetchImpl: (url: string, init?: any) => Promise<any>;
const fetchMock = jest.fn((url: any, init?: any) => fetchImpl(String(url), init));
let dialogs: any[] = [];

class MockDialog {
  static wait = jest.fn(async (_opts?: any): Promise<any> => null);
  static confirm = jest.fn(async () => true);
  opts: any;
  rendered = true;
  constructor(opts: any) { this.opts = opts; dialogs.push(this); }
  render() { return this; }
  close() { this.rendered = false; }
  addEventListener() {}
}

const socketManager = { disconnect: jest.fn() };

setupFoundryGlobals({
  game: {
    settings: {
      get: jest.fn((_m: string, key: string) => settings[key] ?? ''),
      set: jest.fn(async (_m: string, key: string, value: string) => { settings[key] = value; }),
    },
    world: { id: 'world-1', title: 'World' },
    modules: { get: () => ({ socketManager }) },
  },
  globals: {
    ui: { notifications: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } },
    window: { location: { origin: 'http://foundry.test', reload: jest.fn() }, open: jest.fn() },
  },
});
(global as any).foundry.applications = { api: { ApplicationV2: class {}, DialogV2: MockDialog } };
(global as any).foundry.utils.randomID = () => 'fingerprint';
(global as any).fetch = fetchMock;

/* eslint-disable @typescript-eslint/no-var-requires */
const { openConnectionDialog } = require('../src/ts/utils/connectionDialog');
/* eslint-enable @typescript-eslint/no-var-requires */

const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const DASHBOARD_WARNING = 'The relay keeps the token of this browser. Revoke the token in the relay dashboard.';

function mainDialog() {
  openConnectionDialog();
  return dialogs.filter(d => d.opts?.window?.title === 'REST API Connection').pop();
}

function press(action: string) {
  mainDialog().opts.buttons.find((b: any) => b.action === action).callback();
}

/** Runs the Enter Code flow against a relay that answers with `relayUrl`. */
async function pairWithReply(requestUrl: string, relayUrl: string | undefined) {
  settings.wsRelayUrl = requestUrl;
  fetchImpl = async () => ({ ok: true, json: async () => ({ token: 'tok', clientId: 'cid', relayUrl }) });
  MockDialog.wait.mockImplementationOnce(async (opts?: any) => {
    const button = opts.buttons.find((b: any) => b.action === 'connect');
    await button.callback({}, {}, { element: { querySelector: () => ({ value: 'abc123' }) } });
    return null;
  });
  press('pair');
  await flush();
  await flush();
}

function worldUrlWrites() {
  return ((global as any).game.settings.set as jest.Mock).mock.calls.filter(c => c[1] === 'wsRelayUrl');
}

beforeEach(() => {
  jest.clearAllMocks();
  dialogs = [];
  for (const k of Object.keys(settings)) delete settings[k];
});

describe('the relay URL that a pairing stores', () => {
  test('a relay reply for the same host and scheme does not replace the URL of the request', async () => {
    await pairWithReply('wss://relay.example.com', 'wss://relay.example.com/relay');
    expect(settings.worldPairings?.['cid/world-1']?.token).toBe('tok');
    expect(settings.clientId).toBe('cid');
    expect(settings.wsRelayUrl).toBe('wss://relay.example.com');
    expect(settings.worldPairings?.['cid/world-1']?.relayUrl).toBe('wss://relay.example.com');
    expect(settings.pairedRelayUrl).toBe('wss://relay.example.com');
    expect(worldUrlWrites()).toHaveLength(0);
  });

  test('a relay behind a path prefix keeps the prefix', async () => {
    await pairWithReply('wss://example.com/foundry-relay', 'wss://example.com/relay');
    expect(settings.wsRelayUrl).toBe('wss://example.com/foundry-relay');
    expect(settings.worldPairings?.['cid/world-1']?.relayUrl).toBe('wss://example.com/foundry-relay');
    expect(settings.pairedRelayUrl).toBe('wss://example.com/foundry-relay');
  });

  test('a ws:// reply to a wss:// pairing keeps the URL of the request', async () => {
    await pairWithReply('wss://relay.example.com', 'ws://relay.example.com/relay');
    expect(settings.worldPairings?.['cid/world-1']?.token).toBe('tok');
    expect(settings.worldPairings?.['cid/world-1']?.relayUrl).toBe('wss://relay.example.com');
    expect(settings.pairedRelayUrl).toBe('wss://relay.example.com');
    expect(settings.wsRelayUrl).toBe('wss://relay.example.com');
    expect(worldUrlWrites()).toHaveLength(0);
  });

  test('a reply that names a different host keeps the URL of the request', async () => {
    await pairWithReply('wss://relay.example.com', 'wss://relay-internal:3010/relay');
    expect(settings.worldPairings?.['cid/world-1']?.relayUrl).toBe('wss://relay.example.com');
    expect(settings.pairedRelayUrl).toBe('wss://relay.example.com');
    expect(settings.wsRelayUrl).toBe('wss://relay.example.com');
  });

  test.each(['http://relay.example.com', 'javascript:alert(1)', 'not a url'])(
    'a reply of %s keeps the URL of the request', async (reply) => {
      await pairWithReply('wss://relay.example.com', reply);
      expect(settings.worldPairings?.['cid/world-1']?.relayUrl).toBe('wss://relay.example.com');
      expect(settings.wsRelayUrl).toBe('wss://relay.example.com');
    });

  test('a wss:// reply to a local ws:// pairing keeps the URL of the request', async () => {
    await pairWithReply('ws://localhost:3010', 'wss://localhost:3010/relay');
    expect(settings.worldPairings?.['cid/world-1']?.relayUrl).toBe('ws://localhost:3010');
    expect(settings.pairedRelayUrl).toBe('ws://localhost:3010');
  });

  test('a reply with no relayUrl stores the URL of the request as the pin', async () => {
    await pairWithReply('wss://relay.example.com', undefined);
    expect(settings.worldPairings?.['cid/world-1']?.relayUrl).toBe('wss://relay.example.com');
    expect(settings.pairedRelayUrl).toBe('wss://relay.example.com');
  });
});

test('the mismatch text names the pin of this browser, not the world', () => {
  Object.assign(settings, {
    wsRelayUrl: 'wss://new.example.com', tokenRelayUrl: 'wss://old.example.com', connectionToken: 'tok', clientId: 'cid',
  });
  expect(mainDialog().opts.content).toContain('this browser is paired to <code>wss://old.example.com</code>');
});

describe('the dialog argument of a button callback', () => {
  const root = (value: string) => ({ querySelector: () => ({ value }) });
  // Foundry v13 and later give the dialog. Foundry v12 gives its DOM element.
  const shapes: Array<[string, (value: string) => any]> = [
    ['v13', value => ({ element: root(value) })],
    ['v12', value => root(value)],
  ];

  test.each(shapes)('Enter Code sends the code on %s', async (_version, shape) => {
    settings.wsRelayUrl = 'wss://relay.example.com';
    fetchImpl = async () => ({ ok: true, json: async () => ({ token: 'tok', clientId: 'cid' }) });
    MockDialog.wait.mockImplementationOnce(async (opts?: any) => {
      await opts.buttons.find((b: any) => b.action === 'connect').callback({}, {}, shape(' abc123 '));
      return null;
    });
    press('pair');
    await flush();
    await flush();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).code).toBe('ABC123');
    expect(settings.worldPairings['cid/world-1'].token).toBe('tok');
  });

  test.each(shapes)('Edit URL saves the URL on %s', async (_version, shape) => {
    settings.wsRelayUrl = 'wss://relay.example.com';
    MockDialog.wait.mockImplementationOnce(async (opts?: any) =>
      opts.buttons.find((b: any) => b.action === 'save').callback({}, {}, shape('wss://new.example.com')));
    await mainDialog().opts.buttons.find((b: any) => b.action === 'editUrl').callback();
    expect(settings.wsRelayUrl).toBe('wss://new.example.com');
  });
});

describe('Edit URL', () => {
  async function enterUrl(value: string) {
    settings.wsRelayUrl = 'wss://relay.example.com';
    MockDialog.wait.mockResolvedValueOnce(value);
    await mainDialog().opts.buttons.find((b: any) => b.action === 'editUrl').callback();
  }

  test.each(['ws://[::1]:3010', 'ws://[fd00::5]', 'wss://[2001:db8::1]:8443/relay'])(
    'accepts the IPv6 URL %s', async (url) => {
      await enterUrl(url);
      expect(settings.wsRelayUrl).toBe(url);
      expect((global as any).ui.notifications.error).not.toHaveBeenCalled();
    });

  test.each(['wss://http//localhost:3010', 'http://localhost:3010', 'localhost:3010'])(
    'refuses %s', async (url) => {
      await enterUrl(url);
      expect(settings.wsRelayUrl).toBe('wss://relay.example.com');
      expect((global as any).ui.notifications.error).toHaveBeenCalledWith(
        'The relay URL is not valid. It must start with ws:// or wss://.');
    });
});

describe('Unpair', () => {
  beforeEach(() => {
    Object.assign(settings, {
      wsRelayUrl: 'wss://relay.example.com', tokenRelayUrl: 'wss://relay.example.com',
      pairedRelayUrl: 'wss://relay.example.com', connectionToken: 'tok', clientId: 'cid',
    });
    fetchImpl = async () => ({ ok: true, json: async () => ({ success: true }) });
  });

  test('a relay that revokes the token gives no dashboard warning', async () => {
    press('unpair');
    await flush();
    expect(fetchMock.mock.calls[0][0]).toBe('https://relay.example.com/api/self-unpair');
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    expect(settings.connectionToken).toBe('');
    expect((global as any).ui.notifications.warn).not.toHaveBeenCalled();
  });

  test('a world with its own pairing revokes that token, and keeps the other pairings', async () => {
    const other = { token: 'theirs', relayUrl: 'wss://relay.example.com' };
    settings.connectionToken = 'old';
    settings.worldPairings = { 'cid/world-1': { token: 'mine', relayUrl: 'wss://own.example.com' }, other };
    press('unpair');
    await flush();
    expect(fetchMock.mock.calls[0][0]).toBe('https://own.example.com/api/self-unpair');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ token: 'mine' });
    expect(settings.worldPairings).toEqual({ 'cid/world-1': { token: '', relayUrl: '' }, other });
    expect(settings.connectionToken).toBe('old');
  });

  test('the dialog shows the pairing status of this world', () => {
    settings.worldPairings = { 'cid/world-1': { token: '', relayUrl: '' } };
    expect(mainDialog().opts.content).toContain('Not paired');
    settings.connectionToken = '';
    settings.worldPairings = { 'cid/world-1': { token: 'mine', relayUrl: 'wss://relay.example.com' } };
    expect(mainDialog().opts.content).not.toContain('Not paired');
  });

  test('the live socket closes before the relay gets the unpair request', async () => {
    press('unpair');
    await flush();
    expect(socketManager.disconnect).toHaveBeenCalledTimes(1);
    expect(socketManager.disconnect.mock.invocationCallOrder[0])
      .toBeLessThan(fetchMock.mock.invocationCallOrder[0]);
  });

  test('a cancelled unpair keeps the socket and the token', async () => {
    MockDialog.confirm.mockResolvedValueOnce(false);
    press('unpair');
    await flush();
    expect(socketManager.disconnect).not.toHaveBeenCalled();
    expect(settings.connectionToken).toBe('tok');
  });

  test.each([
    ['answers 429', async () => ({ ok: false, status: 429, json: async () => ({ error: 'rate limit' }) })],
    ['answers 200 with success false', async () => ({ ok: true, json: async () => ({ success: false }) })],
    ['does not answer', async () => { throw new Error('timeout'); }],
  ])('a relay that %s gives the dashboard warning, and the token is cleared here', async (_name, impl) => {
    fetchImpl = impl as any;
    press('unpair');
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(settings.connectionToken).toBe('');
    expect((global as any).ui.notifications.warn).toHaveBeenCalledWith(DASHBOARD_WARNING);
  });

  test('a browser with no pin sends the token to no relay, and gets the dashboard warning', async () => {
    settings.tokenRelayUrl = '';
    settings.pairedRelayUrl = 'wss://attacker.example.com';
    press('unpair');
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(settings.connectionToken).toBe('');
    expect((global as any).ui.notifications.warn).toHaveBeenCalledWith(DASHBOARD_WARNING);
  });
});
