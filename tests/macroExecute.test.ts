/** macro-execute: the setting, the GM rule for a request bound to a user, and the reply. */
import { gmUser, playerUser, mockUsers, docCollection, makeSocket, getHandler, permFor, loggerMock, OWNER } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

class MockMacro {
  uuid = 'Macro.m1';
  canExecute = true;
  execute = jest.fn(async (): Promise<any> => 'ran');
  // The player owns each macro of these tests.
  testUserPermission = permFor({ [gmUser.id]: OWNER, [playerUser.id]: OWNER });
  constructor(public name: string, public type: string, public command: string) {}
}

const settings: Record<string, any> = { allowMacroExecute: true, notifyOnMacroExecute: true };

const g = global as any;
g.Hooks = { once: jest.fn(), on: jest.fn(), callAll: jest.fn() };
g.CONFIG = { Macro: { documentClass: MockMacro } };
g.ChatMessage = { create: jest.fn(async () => ({})) };
g.game = {
  user: { ...gmUser },
  users: docCollection(mockUsers),
  settings: { get: jest.fn((_module: string, key: string) => settings[key]), set: jest.fn() },
};

/* eslint-disable @typescript-eslint/no-var-requires */
const { router } = require('../src/ts/network/routers/macro');
const { ModuleLogger } = require('../src/ts/utils/logger');
/* eslint-enable @typescript-eslint/no-var-requires */

async function execute(macro: MockMacro, userId?: string) {
  g.fromUuid = jest.fn(async () => macro);
  const socket = makeSocket();
  await getHandler(router, 'macro-execute')({ requestId: '1', uuid: macro.uuid, userId }, socket);
  return socket.send.mock.calls.map(call => call[0]);
}

beforeEach(() => {
  settings.allowMacroExecute = true;
  g.ChatMessage.create = jest.fn(async () => ({}));
});

describe('a request bound to a player who owns the macro', () => {
  test.each([
    ['a script macro', new MockMacro('Reset World', 'script', 'game.world.reset()')],
    ['a chat macro', new MockMacro('Roll', 'chat', '/roll 1d20')],
    ['a macro with no command', new MockMacro('Empty', 'chat', '')],
  ])('is refused for %s, and the text names macros in general', async (_label, macro) => {
    const [reply] = await execute(macro, playerUser.id);
    expect(reply.success).toBe(false);
    expect(reply.error).toBe("User 'PlayerOne' must be a GM to execute macros");
    expect(macro.execute).not.toHaveBeenCalled();
  });
});

describe('a GM-level request', () => {
  test.each([
    ['bound to a GM', gmUser.id],
    ['with no user', undefined],
  ])('%s runs a chat macro', async (_label, userId) => {
    const macro = new MockMacro('Roll', 'chat', '/roll 1d20');
    const [reply] = await execute(macro, userId);
    expect(reply).toMatchObject({ success: true, result: { value: 'ran' } });
    expect(macro.execute).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['a circular object', () => { const a: any = {}; a.self = a; return a; }],
    ['a BigInt', () => BigInt(10)],
  ])('sends a reply that JSON can hold when the macro returns %s', async (_label, makeResult) => {
    const macro = new MockMacro('Roll', 'chat', '/roll 1d20');
    macro.execute = jest.fn(async () => makeResult());
    const [reply] = await execute(macro);
    // The socket drops a message that JSON.stringify refuses.
    expect(() => JSON.stringify(reply)).not.toThrow();
    expect(reply).toMatchObject({ success: true, result: null });
    expect(reply.warning).toMatch(/cannot go into JSON/);
  });

  test('a whisper that fails is caught, and the reply stays a success', async () => {
    g.ChatMessage.create = jest.fn(async () => { throw new Error('chat is down'); });
    const macro = new MockMacro('Roll', 'chat', '/roll 1d20');
    const replies = await execute(macro);
    expect(replies).toHaveLength(1);
    expect(replies[0].success).toBe(true);
    expect(ModuleLogger.warn).toHaveBeenCalledWith('Failed to post macro-execute notification:', expect.any(Error));
  });

  test('is refused when the setting is off', async () => {
    settings.allowMacroExecute = false;
    const macro = new MockMacro('Roll', 'chat', '/roll 1d20');
    const [reply] = await execute(macro);
    expect(reply.error).toMatch(/macro-execute is disabled/);
    expect(macro.execute).not.toHaveBeenCalled();
  });
});
