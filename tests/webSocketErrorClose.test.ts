/**
 * The browser sends `error` and then `close` when a live connection drops. The
 * GM must still get the disconnect notice: onError must not hide that the
 * connection was live.
 */
import { setupFoundryGlobals, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

jest.mock('../src/ts/utils/connectionDialog', () => ({
  openConnectionDialog: jest.fn(),
}));

jest.mock('../src/ts/network/streaming/interactiveSession', () => ({
  endAllSessions: jest.fn(),
}));

setupFoundryGlobals({
  game: { settings: { get: jest.fn().mockReturnValue(30), set: jest.fn() } },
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

// The test calls the handlers directly, thus it needs the state constants only.
(global as any).WebSocket = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 };

/* eslint-disable @typescript-eslint/no-var-requires */
const { WebSocketManager } = require('../src/ts/network/webSocketManager');
const { endAllSessions } = require('../src/ts/network/streaming/interactiveSession');
/* eslint-enable @typescript-eslint/no-var-requires */

beforeEach(() => {
  jest.clearAllMocks();
});

test('an error then a close on a live connection tells the GM', () => {
  const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
  (mgr as any).socket = { readyState: WebSocket.OPEN, send: jest.fn(), close: jest.fn() };
  jest.spyOn(mgr as any, 'scheduleReconnect').mockImplementation(() => {});
  (mgr as any).onOpen({});
  (mgr as any).onAuthSuccess();
  expect(mgr.isConnected()).toBe(true);

  (mgr as any).onError({});
  (mgr as any).onClose({ code: 1006, reason: '' });

  expect((global as any).ui.notifications.warn).toHaveBeenCalledWith(
    expect.stringContaining('Disconnected from the relay'),
  );
  expect(mgr.isConnected()).toBe(false);
  mgr.disconnect();
});

test('a socket close and a disconnect end the interactive sessions', () => {
  const mgr = new WebSocketManager('wss://relay.test', 'token', 'client-1');
  (mgr as any).socket = { readyState: WebSocket.OPEN, send: jest.fn(), close: jest.fn() };
  jest.spyOn(mgr as any, 'scheduleReconnect').mockImplementation(() => {});
  (mgr as any).onOpen({});
  (mgr as any).onAuthSuccess();

  (mgr as any).onClose({ code: 1006, reason: '' });
  expect(endAllSessions).toHaveBeenCalledTimes(1);

  mgr.disconnect();
  expect(endAllSessions).toHaveBeenCalledTimes(2);
});
