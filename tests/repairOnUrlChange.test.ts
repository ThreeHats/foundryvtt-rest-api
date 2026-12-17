/**
 * Security: the connection token goes to the relay this browser paired with,
 * and to no other. The pin is client scope (tokenRelayUrl), because the
 * world-scope pairedRelayUrl accepts a write from an Assistant GM, who could
 * otherwise point both settings at a relay of their choice.
 */
import { loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

jest.mock('../src/ts/constants', () => ({
  moduleId: 'foundry-rest-api',
  SETTINGS: {
    WS_RELAY_URL: 'wsRelayUrl',
    PAIRED_RELAY_URL: 'pairedRelayUrl',
    WORLD_PAIRINGS: 'worldPairings',
    CONNECTION_TOKEN: 'connectionToken',
    TOKEN_RELAY_URL: 'tokenRelayUrl',
    CLIENT_ID: 'clientId',
  },
}));

jest.mock('../src/ts/network/routers/all', () => ({ routers: [] }));
jest.mock('../src/ts/network/eventChannels', () => ({
  enableEventChannel: jest.fn(),
  disableEventChannel: jest.fn(),
}));

const mockConnect = jest.fn();
const mockOnMessageType = jest.fn();
const mockGetInstance = jest.fn(() => ({ connect: mockConnect, onMessageType: mockOnMessageType, reserveMessageType: mockOnMessageType }));
jest.mock('../src/ts/network/webSocketManager', () => ({
  WebSocketManager: { getInstance: mockGetInstance },
}));

function setSettings(vals: Record<string, any>) {
  (global as any).game.settings.get = jest.fn((_m: string, key: string) => vals[key] ?? '');
}

function setupGlobals() {
  (global as any).game = {
    settings: { get: jest.fn(() => ''), set: jest.fn(async () => {}) },
    world: { id: 'world-1' },
    modules: { get: jest.fn(() => ({})) },
  };
  (global as any).ui = { notifications: { warn: jest.fn(), error: jest.fn(), info: jest.fn() } };
}
setupGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { initializeWebSocket, relayUrlChangedSincePairing, normalizeRelayUrl } =
  require('../src/ts/network/webSocketEndpoints');
/* eslint-enable @typescript-eslint/no-var-requires */

beforeEach(() => {
  jest.clearAllMocks();
  setupGlobals();
});

describe('relayUrlChangedSincePairing', () => {
  test('detects a genuine host change', () => {
    expect(relayUrlChangedSincePairing('wss://old.example.com', 'wss://new.example.com')).toBe(true);
  });

  test('ignores a trailing /relay or slash difference', () => {
    expect(relayUrlChangedSincePairing('wss://relay.example.com', 'wss://relay.example.com/relay')).toBe(false);
    expect(relayUrlChangedSincePairing('wss://relay.example.com/', 'wss://relay.example.com')).toBe(false);
  });

  test('a blank paired URL is never treated as a change', () => {
    expect(relayUrlChangedSincePairing('', 'wss://relay.example.com')).toBe(false);
  });

  test('ignores a difference of letter case in the scheme or the host', () => {
    expect(relayUrlChangedSincePairing('WSS://Relay.Example.com', 'wss://relay.example.com')).toBe(false);
  });

  test('ignores the default port of the scheme', () => {
    expect(relayUrlChangedSincePairing('wss://relay.example.com:443', 'wss://relay.example.com')).toBe(false);
    expect(relayUrlChangedSincePairing('ws://relay.example.com:80', 'ws://relay.example.com')).toBe(false);
  });

  test('a different port is still a change', () => {
    expect(relayUrlChangedSincePairing('wss://relay.example.com:8443', 'wss://relay.example.com')).toBe(true);
  });

  test('normalizeRelayUrl strips /relay and trailing slashes', () => {
    expect(normalizeRelayUrl('wss://h/relay/')).toBe('wss://h');
    expect(normalizeRelayUrl('wss://h/')).toBe('wss://h');
  });

  test('normalizeRelayUrl folds case and the default port, and keeps a path', () => {
    expect(normalizeRelayUrl('WSS://Relay.Example.COM:443/relay')).toBe('wss://relay.example.com');
    expect(normalizeRelayUrl('wss://h:8443')).toBe('wss://h:8443');
    expect(normalizeRelayUrl('wss://h/base/relay')).toBe('wss://h/base');
  });
});

describe('initializeWebSocket URL pinning', () => {
  test('does not connect, and keeps the token, when the URL left the pin', () => {
    setSettings({
      wsRelayUrl: 'wss://new.example.com',
      pairedRelayUrl: 'wss://old.example.com',
      tokenRelayUrl: 'wss://old.example.com',
      connectionToken: 'tok',
      clientId: 'cid',
    });

    initializeWebSocket();

    expect(mockGetInstance).not.toHaveBeenCalled();
    expect((global as any).ui.notifications.warn).toHaveBeenCalled();
    // The token stays: the GM can put the URL back instead of pairing again.
    expect((global as any).game.settings.set).not.toHaveBeenCalled();
  });

  test('an Assistant GM who rewrites both world settings still gets no token', () => {
    setSettings({
      wsRelayUrl: 'wss://evil.example',
      pairedRelayUrl: 'wss://evil.example',
      tokenRelayUrl: 'wss://relay.example.com',
      connectionToken: 'tok',
      clientId: 'cid',
    });

    initializeWebSocket();

    expect(mockGetInstance).not.toHaveBeenCalled();
    expect(mockConnect).not.toHaveBeenCalled();
  });

  test('connects when the URL matches the client-scope pin', () => {
    setSettings({
      wsRelayUrl: 'wss://relay.example.com',
      pairedRelayUrl: 'wss://evil.example',
      tokenRelayUrl: 'wss://relay.example.com',
      connectionToken: 'tok',
      clientId: 'cid',
    });

    initializeWebSocket();

    expect(mockGetInstance).toHaveBeenCalledWith(
      'wss://relay.example.com', 'tok', 'cid'
    );
    expect(mockConnect).toHaveBeenCalled();
  });

  test('connects with the pairing of this world, and not with the single slot', () => {
    setSettings({
      wsRelayUrl: 'wss://relay.example.com',
      pairedRelayUrl: 'wss://relay.example.com',
      worldPairings: {
        'cid/world-1': { token: 'mine', relayUrl: 'wss://relay.example.com' },
        'cid/world-2': { token: 'theirs', relayUrl: 'wss://relay.example.com' },
      },
      connectionToken: 'old',
      tokenRelayUrl: 'wss://old.example.com',
      clientId: 'cid',
    });

    initializeWebSocket();

    expect(mockGetInstance).toHaveBeenCalledWith('wss://relay.example.com', 'mine', 'cid');
    expect(mockConnect).toHaveBeenCalled();
  });

  test('a /relay-only difference is not treated as a URL change', () => {
    setSettings({
      wsRelayUrl: 'wss://relay.example.com/relay',
      pairedRelayUrl: 'wss://relay.example.com',
      tokenRelayUrl: 'wss://relay.example.com',
      connectionToken: 'tok',
      clientId: 'cid',
    });

    initializeWebSocket();

    expect(mockGetInstance).toHaveBeenCalled();
  });

  test('a browser paired by an older build adopts the world value once', () => {
    setSettings({
      wsRelayUrl: 'wss://relay.example.com',
      pairedRelayUrl: 'wss://relay.example.com',
      tokenRelayUrl: '',
      connectionToken: 'tok',
      clientId: 'cid',
    });

    initializeWebSocket();

    expect((global as any).game.settings.set).toHaveBeenCalledWith(
      'foundry-rest-api', 'tokenRelayUrl', 'wss://relay.example.com'
    );
    expect(mockGetInstance).toHaveBeenCalled();
  });

  test('a token with no pin at all does not connect', () => {
    setSettings({
      wsRelayUrl: 'wss://relay.example.com',
      pairedRelayUrl: '',
      tokenRelayUrl: '',
      connectionToken: 'tok',
      clientId: 'cid',
    });

    initializeWebSocket();

    expect(mockGetInstance).not.toHaveBeenCalled();
    expect((global as any).ui.notifications.warn).toHaveBeenCalled();
  });
});
