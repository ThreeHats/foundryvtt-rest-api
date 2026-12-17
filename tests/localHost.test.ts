/**
 * Security: plaintext ws:// carries the connection token in the clear, thus the
 * module allows it only to a host on this machine or a private network.
 */
import { setupFoundryGlobals, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

import * as localHost from '../src/ts/utils/localHost';
import { isLocalHost, isPlaintextToPublicHost } from '../src/ts/utils/localHost';

describe('isLocalHost', () => {
  const local = [
    'localhost', 'LOCALHOST', 'localhost.', 'foundry.localhost',
    '127.0.0.1', '127.8.9.10',
    '[::1]', '::1', '[0:0:0:0:0:0:0:1]',
    '10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.20',
    '169.254.10.10', '[fe80::1]', '[febf::abcd]',
    '[fc00::1]', '[fd12:3456:789a::1]',
    '100.64.0.1', '100.101.102.103', '100.127.255.255',
    'relay', 'foundry-relay',
    'nas.local', 'relay.lan', 'relay.internal', 'relay.home.arpa',
    'relay.tail1234.ts.net', 'Relay.Tail1234.TS.NET.',
  ];
  const publicHosts = [
    'example.com', 'relay.example.com', '8.8.8.8', '[2001:db8::1]',
    '172.15.0.1', '172.32.0.1', '192.169.0.1', '100.63.255.255', '100.128.0.1',
    '169.255.0.1', '[fec0::1]', '[fe00::1]', '[::2]', '[::ffff:7f00:1]',
    'localhost.example.com', 'evil.local.example.com', '',
    'ts.net', 'relay.ts.net.example.com', 'relayts.net',
  ];

  test.each(local)('%s is local', (host) => {
    expect(isLocalHost(host)).toBe(true);
  });

  test.each(publicHosts)('%s is not local', (host) => {
    expect(isLocalHost(host)).toBe(false);
  });
});

describe('isPlaintextToPublicHost', () => {
  test.each([
    ['ws://relay.example.com', true],
    ['ws://relay.example.com/relay', true],
    ['ws://8.8.8.8:3010', true],
    ['ws://[2001:db8::1]:3010', true],
    ['wss://relay.example.com', false],
    ['ws://localhost:3010', false],
    ['ws://[::1]:3010', false],
    ['ws://192.168.1.20:3010/relay', false],
    ['ws://relay:3010', false],
    ['ws://relay.tail1234.ts.net:3010', false],
    ['not a url', false],
    ['http://relay.example.com', true],
    ['http://8.8.8.8:3010', true],
    ['https://relay.example.com', false],
    ['https://relay.example.com/relay', false],
    ['http://localhost:3010', false],
    ['http://192.168.1.20:3010', false],
    ['ftp://localhost', true],
  ])('%s -> %s', (url, expected) => {
    expect(isPlaintextToPublicHost(url as string)).toBe(expected);
  });
});

describe('the connection dialog for a plaintext public relay', () => {
  const settings: Record<string, string> = {};
  const fetchMock = jest.fn(async (_url?: any, _init?: any) => ({ ok: false, statusText: 'nope', json: async () => ({}) }));
  let dialogs: any[] = [];

  class MockDialog {
    static wait = jest.fn(async (_opts?: any): Promise<any> => null);
    static confirm = jest.fn(async () => true);
    opts: any;
    rendered = true;
    constructor(opts: any) {
      this.opts = opts;
      dialogs.push(this);
    }
    render() { return this; }
    close() { this.rendered = false; }
    addEventListener() {}
  }

  setupFoundryGlobals({
    game: {
      settings: {
        get: jest.fn((_m: string, key: string) => settings[key] ?? ''),
        set: jest.fn(async (_m: string, key: string, value: string) => { settings[key] = value; }),
      },
      world: { id: 'world-1', title: 'World' },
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

  function press(action: string) {
    openConnectionDialog();
    const main = dialogs.find(d => d.opts?.window?.title === 'REST API Connection');
    const button = main.opts.buttons.find((b: any) => b.action === action);
    button.callback();
  }

  beforeEach(() => {
    jest.clearAllMocks();
    dialogs = [];
    delete settings.worldPairings;
    Object.assign(settings, {
      wsRelayUrl: 'ws://relay.example.com',
      connectionToken: 'tok',
      tokenRelayUrl: 'ws://relay.example.com',
      clientId: 'cid',
    });
  });

  test.each(['browserPair', 'pair', 'upgrade', 'unpair'])('%s sends no request', async (action) => {
    press(action);
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('pairing refuses with the wss:// message', async () => {
    press('browserPair');
    await flush();
    expect((global as any).ui.notifications.error).toHaveBeenCalledWith('Use wss:// for a relay on a public host.');
  });

  test('unpair still clears the token of this browser', async () => {
    press('unpair');
    await flush();
    expect(settings.connectionToken).toBe('');
  });

  test('unpair tells the user to revoke the token on the relay', async () => {
    press('unpair');
    await flush();
    expect((global as any).ui.notifications.warn).toHaveBeenCalledWith(
      'The relay keeps the token of this browser. Revoke the token in the relay dashboard.');
  });

  describe('the Enter Code dialog', () => {
    afterEach(() => {
      jest.restoreAllMocks();
      MockDialog.wait.mockImplementation(async (_opts?: any) => null);
    });

    function captureEnterCode(): { connect: (() => Promise<void>) | null } {
      const captured: { connect: (() => Promise<void>) | null } = { connect: null };
      MockDialog.wait.mockImplementation(async (opts?: any) => {
        const button = opts.buttons.find((b: any) => b.action === 'connect');
        const dialog = { element: { querySelector: () => ({ value: 'abc123' }) } };
        captured.connect = () => button.callback(new Event('click'), {}, dialog);
        return null;
      });
      return captured;
    }

    function pairRequests() {
      return fetchMock.mock.calls.filter((call: any[]) => String(call[0]).endsWith('/auth/pair'));
    }

    test('a local ws:// relay gets the code at POST /auth/pair', async () => {
      settings.wsRelayUrl = 'ws://localhost:3010';
      const enterCode = captureEnterCode();
      press('pair');
      await flush();
      await enterCode.connect!();
      expect(pairRequests()).toHaveLength(1);
      expect(pairRequests()[0][0]).toBe('http://localhost:3010/auth/pair');
    });

    test('a public ws:// relay gets no Enter Code dialog', async () => {
      const enterCode = captureEnterCode();
      press('pair');
      await flush();
      expect(MockDialog.wait).not.toHaveBeenCalled();
      if (enterCode.connect) await enterCode.connect();
      expect(pairRequests()).toHaveLength(0);
    });

    test('the code exchange refuses a public ws:// relay by itself', async () => {
      const guard = jest.spyOn(localHost, 'isPlaintextToPublicHost').mockReturnValueOnce(false);
      const enterCode = captureEnterCode();
      press('pair');
      await flush();
      expect(guard).toHaveBeenCalledTimes(1);
      await enterCode.connect!();
      expect(guard).toHaveBeenCalledTimes(2);
      expect(pairRequests()).toHaveLength(0);
      expect((global as any).ui.notifications.error).toHaveBeenCalledWith('Use wss:// for a relay on a public host.');
    });
  });

  test('unpair sends the token to the pinned relay, not to the world URL', async () => {
    settings.tokenRelayUrl = 'wss://paired.example.com';
    settings.wsRelayUrl = 'wss://attacker.example.com';
    press('unpair');
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://paired.example.com/api/self-unpair');
  });

  test('a local ws:// relay still gets the pair request', async () => {
    settings.wsRelayUrl = 'ws://localhost:3010';
    press('browserPair');
    await flush();
    expect(fetchMock).toHaveBeenCalledWith('http://localhost:3010/auth/pair-request', expect.anything());
  });
});
