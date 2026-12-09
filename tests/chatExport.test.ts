/** Chat log export: export-chat (date range + json|text formats). */
import {
  gmUser,
  getHandler,
  makeSocket,
  setupFoundryGlobals,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: chatRouter } = require('../src/ts/network/routers/chat');
/* eslint-enable @typescript-eslint/no-var-requires */

function makeMessage(overrides: Record<string, any> = {}) {
  return {
    id: 'msg-1',
    uuid: 'ChatMessage.msg-1',
    content: '<p>Hello &amp; welcome</p>',
    speaker: { alias: 'Gandalf' },
    timestamp: 1000,
    whisper: [],
    type: 1,
    author: { id: 'gm-id', name: 'GameMaster' },
    flavor: '',
    isRoll: false,
    rolls: [],
    flags: {},
    ...overrides,
  };
}

function setMessages(messages: any[]) {
  (global as any).game.messages = messages;
}

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.user = { ...gmUser };
});

describe('chat router export-chat', () => {
  const exportHandler = () => getHandler(chatRouter, 'export-chat');

  test('exports all messages as json, chronologically', async () => {
    setMessages([
      makeMessage({ id: 'm2', timestamp: 2000, content: 'second' }),
      makeMessage({ id: 'm1', timestamp: 1000, content: 'first' }),
    ]);
    const socket = makeSocket();

    await exportHandler()({ requestId: 'r1' }, socket);

    const msg = socket.last();
    expect(msg.type).toBe('export-chat-result');
    expect(msg.success).toBe(true);
    expect(msg.data.format).toBe('json');
    expect(msg.data.count).toBe(2);
    expect(msg.data.messages.map((m: any) => m.id)).toEqual(['m1', 'm2']);
  });

  test('a json message has blind, and only the critical flags of the roll class', async () => {
    const dice = [{ faces: 20, results: [{ result: 20, active: true }] }];
    setMessages([
      makeMessage({
        id: 'm1', whisper: ['gm-id'], blind: true, isRoll: true,
        rolls: [{ total: 20, formula: '1d20', dice }, { total: 20, formula: '1d20', dice, isCritical: true }],
      }),
      makeMessage({ id: 'm2', timestamp: 2000 }),
    ]);
    const socket = makeSocket();

    await exportHandler()({ requestId: 'r1' }, socket);

    const [blindRoll, plain] = socket.last().data.messages;
    expect(blindRoll.blind).toBe(true);
    expect(blindRoll.rolls[0]).toMatchObject({ isCritical: false, isFumble: false });
    expect(blindRoll.rolls[1]).toMatchObject({ isCritical: true, isFumble: false });
    expect(plain.blind).toBe(false);
  });

  test('chat-messages gives a core roll with a kept 20 no critical flag', async () => {
    setMessages([makeMessage({
      isRoll: true,
      rolls: [{ total: 20, formula: '1d20', dice: [{ faces: 20, results: [{ result: 20, active: true }] }] }],
    })]);
    const socket = makeSocket();

    await getHandler(chatRouter, 'chat-messages')({ requestId: 'r1' }, socket);

    expect(socket.last().data.messages[0].rolls[0]).toMatchObject({ isCritical: false, isFumble: false });
  });

  test('refuses a boolean as a date', async () => {
    setMessages([makeMessage()]);
    const socket = makeSocket();

    await exportHandler()({ requestId: 'r1', from: true }, socket);

    expect(socket.last().error).toContain("Invalid 'from' date");
  });

  test('applies from/to date range (epoch ms and ISO strings)', async () => {
    setMessages([
      makeMessage({ id: 'm1', timestamp: 1000 }),
      makeMessage({ id: 'm2', timestamp: 5000 }),
      makeMessage({ id: 'm3', timestamp: 9000 }),
    ]);
    const socket = makeSocket();
    const handler = exportHandler();

    await handler({ requestId: 'r1', from: 2000, to: 8000 }, socket);
    expect(socket.last().data.messages.map((m: any) => m.id)).toEqual(['m2']);

    await handler(
      { requestId: 'r2', from: new Date(4000).toISOString() }, socket
    );
    expect(socket.last().data.messages.map((m: any) => m.id)).toEqual(['m2', 'm3']);
  });

  test('text format strips HTML and includes roll summaries', async () => {
    setMessages([
      makeMessage(),
      makeMessage({
        id: 'm2', timestamp: 2000, content: '', speaker: { alias: 'Aragorn' },
        rolls: [{ total: 18, formula: '1d20+4' }],
      }),
    ]);
    const socket = makeSocket();

    await exportHandler()({ requestId: 'r1', format: 'text' }, socket);

    const msg = socket.last();
    expect(msg.data.format).toBe('text');
    expect(msg.data.messages).toBeUndefined();
    const lines = msg.data.content.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('Gandalf: Hello & welcome');
    expect(lines[1]).toContain('Aragorn');
    expect(lines[1]).toContain('(rolled 18 on 1d20+4)');
  });

  test('claimed non-GM users only export messages they can see', async () => {
    setMessages([
      makeMessage({ id: 'public' }),
      makeMessage({ id: 'gm-whisper', whisper: ['gm-id'], author: { id: 'gm-id' } }),
      makeMessage({ id: 'to-player', whisper: ['player-id'], author: { id: 'gm-id' } }),
      makeMessage({ id: 'own-private', whisper: ['gm-id'], author: { id: 'player-id' } }),
      makeMessage({ id: 'own-blind', whisper: ['gm-id'], blind: true, author: { id: 'player-id' } }),
    ]);
    const socket = makeSocket();
    const handler = exportHandler();

    await handler({ requestId: 'r1', userId: 'player-id' }, socket);
    expect(socket.last().data.messages.map((m: any) => m.id).sort())
      .toEqual(['own-private', 'public', 'to-player']);

    // A request with no userId exports everything.
    await handler({ requestId: 'r2' }, socket);
    expect(socket.last().data.count).toBe(5);
  });

  test('errors on invalid format or date', async () => {
    setMessages([makeMessage()]);
    const socket = makeSocket();
    const handler = exportHandler();

    await handler({ requestId: 'r1', format: 'csv' }, socket);
    expect(socket.last().error).toMatch(/Invalid format/);

    await handler({ requestId: 'r2', from: 'not-a-date' }, socket);
    expect(socket.last().error).toMatch(/Invalid 'from' date/);
  });
});
