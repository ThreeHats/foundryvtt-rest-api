/**
 * `execute-js` gates: the "Allow Execute JavaScript" world setting and the
 * role setting. The script text itself is not a gate.
 */
import { getHandler, makeSocket, setupFoundryGlobals, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: utilityRouter } = require('../src/ts/network/routers/utility');
const { moduleId, SETTINGS } = require('../src/ts/constants');
const { ModuleLogger } = require('../src/ts/utils/logger');
/* eslint-enable @typescript-eslint/no-var-requires */

let settings: Record<string, unknown>;

beforeEach(() => {
  jest.clearAllMocks();
  settings = {
    [SETTINGS.ALLOW_EXECUTE_JS]: true,
    [SETTINGS.CODE_EXECUTION_PERMISSION]: 4,
    [SETTINGS.NOTIFY_ON_EXECUTE_JS]: false,
  };
  const game = (global as any).game;
  game.settings.get = jest.fn((_ns: string, key: string) => settings[key]);
  game.settings.set = jest.fn(async () => undefined);
});

function settingsScript(): string {
  return `await game.settings.set("${moduleId}", "${SETTINGS.ALLOW_EXECUTE_JS}", true); return "ran";`;
}

test('execute-js is refused while the setting is off', async () => {
  settings[SETTINGS.ALLOW_EXECUTE_JS] = false;
  const socket = makeSocket();
  await getHandler(utilityRouter, 'execute-js')({ requestId: 'js-1', script: 'return 1;' }, socket);

  const msg = socket.last();
  expect(msg.type).toBe('execute-js-result');
  expect(msg.success).toBe(false);
  expect(msg.error).toMatch(/disabled/);
});

test('execute-js runs a script that names game.settings.set and the module ID', async () => {
  const socket = makeSocket();
  await getHandler(utilityRouter, 'execute-js')({ requestId: 'js-2', script: settingsScript() }, socket);

  const msg = socket.last();
  expect(msg.success).toBe(true);
  expect(msg.result).toBe('ran');
  expect((global as any).game.settings.set).toHaveBeenCalledWith(moduleId, SETTINGS.ALLOW_EXECUTE_JS, true);
});

test('execute-js refuses a user below the role setting', async () => {
  const socket = makeSocket();
  await getHandler(utilityRouter, 'execute-js')({
    requestId: 'js-3',
    userId: 'player-id',
    script: 'return 1;',
  }, socket);

  const msg = socket.last();
  expect(msg.success).toBe(false);
  expect(msg.error).toMatch(/does not have permission/);
});

test.each([
  ['a circular object', 'const a = {}; a.self = a; return a;'],
  ['a BigInt', 'return 10n;'],
])('execute-js sends a reply that JSON can hold when the script returns %s', async (_label, script) => {
  const socket = makeSocket();
  await getHandler(utilityRouter, 'execute-js')({ requestId: 'js-4', script }, socket);

  const msg = socket.last();
  // The socket drops a message that JSON.stringify refuses.
  expect(() => JSON.stringify(msg)).not.toThrow();
  expect(msg).toMatchObject({ success: true, result: null });
  expect(msg.warning).toMatch(/cannot go into JSON/);
});

test('execute-js catches a whisper that fails, and the reply stays a success', async () => {
  settings[SETTINGS.NOTIFY_ON_EXECUTE_JS] = true;
  (global as any).ChatMessage = { create: jest.fn(async () => { throw new Error('chat is down'); }) };
  const socket = makeSocket();
  await getHandler(utilityRouter, 'execute-js')({ requestId: 'js-6', script: 'return 1;' }, socket);

  expect(socket.send).toHaveBeenCalledTimes(1);
  expect(socket.last().success).toBe(true);
  expect(ModuleLogger.warn).toHaveBeenCalledWith('Failed to post execute-js notification:', expect.any(Error));
});

test('execute-js adds no warning to a result that JSON can hold', async () => {
  const socket = makeSocket();
  await getHandler(utilityRouter, 'execute-js')({ requestId: 'js-5', script: 'return { a: 1 };' }, socket);

  expect(socket.last()).toEqual({ type: 'execute-js-result', requestId: 'js-5', success: true, result: { a: 1 } });
});
