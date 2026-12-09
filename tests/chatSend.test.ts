/** chat-send speaker/alias impersonation gating for claimed non-GM users. */
import {
  getHandler,
  makeSocket,
  permFor,
  setCollection,
  setupFoundryGlobals,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals({
  globals: {
    ui: { notifications: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } },
    ChatMessage: {
      create: jest.fn(),
      getSpeaker: jest.fn((opts: any) => ({ actor: opts?.actor?.id ?? null, alias: opts?.actor?.name })),
    },
    CONFIG: { statusEffects: [] },
  },
});

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: chatRouter } = require('../src/ts/network/routers/chat');
/* eslint-enable @typescript-eslint/no-var-requires */

function makeActor(overrides: any = {}) {
  return {
    uuid: 'Actor.abc',
    name: 'Hero',
    img: 'hero.png',
    documentName: 'Actor',
    system: {
      resources: { primary: { value: 3, max: 3 } },
      currency: { gp: 10 },
      spells: {},
    },
    items: {
      filter: (fn: any) => [].filter(fn),
      find: (fn: any) => [].find(fn),
    },
    effects: { find: () => undefined },
    statuses: [],
    update: jest.fn().mockResolvedValue({}),
    // The GM owns everything. The player owns nothing by default.
    testUserPermission: permFor({ 'gm-id': 3 }),
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});


beforeEach(() => {
  jest.clearAllMocks();
});

describe('chat-send gating', () => {
  const handler = getHandler(chatRouter, 'chat-send');

  beforeEach(() => {
    (global as any).ChatMessage.create.mockResolvedValue({
      id: 'm1',
      uuid: 'ChatMessage.m1',
      content: 'hi',
      speaker: {},
      timestamp: 1,
      whisper: [],
      type: 0,
      author: { id: 'player-id', name: 'PlayerOne' },
    });
  });

  test('a non-GM user cannot speak as an actor they do not own', async () => {
    const speaker = makeActor();
    (global as any).fromUuid = jest.fn().mockResolvedValue(speaker);
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'r1', userId: 'player-id', content: 'hi', speaker: 'Actor.abc' },
      { socketManager }
    );

    expect(last().success).toBe(false);
    expect(last().error).toContain('does not have permission');
    expect((global as any).ChatMessage.create).not.toHaveBeenCalled();
  });

  // Foundry tests only the author of a player message, not `speaker.alias`.
  test('a non-GM user can set an alias, and stays the author', async () => {
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'r2', userId: 'player-id', content: 'hi', alias: 'The King' },
      { socketManager }
    );

    expect(last().success).toBe(true);
    expect((global as any).ChatMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({ author: 'player-id', speaker: { alias: 'The King' } })
    );
  });

  test('an alias does not remove the OWNER test on the speaker', async () => {
    (global as any).fromUuid = jest.fn().mockResolvedValue(makeActor());
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'r2', userId: 'player-id', content: 'hi', speaker: 'Actor.abc', alias: 'The King' },
      { socketManager }
    );

    expect(last().success).toBe(false);
    expect(last().error).toContain('does not have permission');
    expect((global as any).ChatMessage.create).not.toHaveBeenCalled();
  });

  test('a non-GM user can speak as an actor they own, and the author is stamped', async () => {
    const speaker = makeActor({ testUserPermission: permFor({ 'gm-id': 3, 'player-id': 3 }) });
    (global as any).fromUuid = jest.fn().mockResolvedValue(speaker);
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'r3', userId: 'player-id', content: 'hi', speaker: 'Actor.abc' },
      { socketManager }
    );

    expect(last().success).toBe(true);
    expect((global as any).ChatMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({ author: 'player-id' })
    );
  });

  test('a non-GM user cannot speak as a document that is no Actor and no Token', async () => {
    // The player owns the journal entry, thus the owner check passes.
    const journal = { uuid: 'JournalEntry.j1', name: 'The King', documentName: 'JournalEntry',
      testUserPermission: permFor({ 'player-id': 3 }) };
    (global as any).fromUuid = jest.fn().mockResolvedValue(journal);
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'r6', userId: 'player-id', content: 'hi', speaker: 'JournalEntry.j1' },
      { socketManager }
    );

    expect(last().success).toBe(false);
    expect(last().error).toBe('Speaker must be an Actor or a Token: JournalEntry.j1');
    expect((global as any).ChatMessage.create).not.toHaveBeenCalled();
  });

  test.each([['a GM user', { userId: 'gm-id' }], ['no user', {}]])(
    'a request with %s cannot speak as a document that is no Actor and no Token',
    async (_label, extra) => {
      const item = { uuid: 'Actor.a1.Item.i1', name: 'Sword', documentName: 'Item' };
      (global as any).fromUuid = jest.fn().mockResolvedValue(item);
      const { socketManager, last } = makeSocket();

      await handler(
        { requestId: 'r6', ...extra, content: 'hi', speaker: 'Actor.a1.Item.i1' },
        { socketManager }
      );

      expect(last().success).toBe(false);
      expect(last().error).toBe('Speaker must be an Actor or a Token: Actor.a1.Item.i1');
      expect((global as any).ChatMessage.getSpeaker).not.toHaveBeenCalled();
      expect((global as any).ChatMessage.create).not.toHaveBeenCalled();
    }
  );

  test('a Token speaker goes to getSpeaker as the token', async () => {
    const token = { uuid: 'Scene.s1.Token.t1', id: 't1', name: 'Hero token', documentName: 'Token',
      testUserPermission: permFor({ 'player-id': 3 }) };
    (global as any).fromUuid = jest.fn().mockResolvedValue(token);
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'r7', userId: 'player-id', content: 'hi', speaker: 'Scene.s1.Token.t1' },
      { socketManager }
    );

    expect(last().success).toBe(true);
    expect((global as any).ChatMessage.getSpeaker).toHaveBeenCalledWith({ token });
  });

  test('a GM user may use an alias', async () => {
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'r4', userId: 'gm-id', content: 'hi', alias: 'Narrator' },
      { socketManager }
    );

    expect(last().success).toBe(true);
    expect((global as any).ChatMessage.create).toHaveBeenCalled();
  });

  test('a request with no userId sets no user field', async () => {
    const { socketManager, last } = makeSocket();

    await handler({ requestId: 'r5', content: 'hi', alias: 'System' }, { socketManager });

    expect(last().success).toBe(true);
    expect((global as any).ChatMessage.create).toHaveBeenCalledWith(
      expect.not.objectContaining({ user: expect.anything() })
    );
  });
});

describe('chat-send style vs type', () => {
  const handler = getHandler(chatRouter, 'chat-send');

  beforeEach(() => {
    (global as any).ChatMessage.create.mockResolvedValue({ id: 'm2', whisper: [], rolls: [] });
  });

  test('a numeric chatType is written to style (v12+ enum), not type', async () => {
    const { socketManager, last } = makeSocket();
    await handler({ requestId: 'r6', content: 'hi', chatType: 2 }, { socketManager });

    expect(last().success).toBe(true);
    const created = (global as any).ChatMessage.create.mock.calls[0][0];
    expect(created.style).toBe(2);
    expect(created.type).toBeUndefined();
  });

  test('a string chatType stays in type (the document subtype)', async () => {
    const { socketManager } = makeSocket();
    await handler({ requestId: 'r7', content: 'hi', chatType: 'base' }, { socketManager });

    const created = (global as any).ChatMessage.create.mock.calls[0][0];
    expect(created.type).toBe('base');
    expect(created.style).toBeUndefined();
  });
});

describe('chat-send speaker resolution errors', () => {
  const handler = getHandler(chatRouter, 'chat-send');

  test('a fromUuid failure surfaces instead of skipping the owner check', async () => {
    (global as any).fromUuid = jest.fn().mockRejectedValue(new Error('boom'));
    const { socketManager, last } = makeSocket();

    await handler({ requestId: 'r8', userId: 'player-id', content: 'hi', speaker: 'Actor.abc' }, { socketManager });

    expect(last().success).toBe(false);
    expect(last().error).toMatch(/Could not resolve speaker/);
    expect((global as any).ChatMessage.create).not.toHaveBeenCalled();
  });

  test('an unknown speaker uuid is an error, not a silent drop', async () => {
    (global as any).fromUuid = jest.fn().mockResolvedValue(null);
    const { socketManager, last } = makeSocket();

    await handler({ requestId: 'r9', userId: 'player-id', content: 'hi', speaker: 'Actor.missing' }, { socketManager });

    expect(last().success).toBe(false);
    expect(last().error).toMatch(/Speaker not found/);
    expect((global as any).ChatMessage.create).not.toHaveBeenCalled();
  });

  describe('a bare Actor ID', () => {
    beforeEach(() => {
      (global as any).ChatMessage.create.mockResolvedValue({ id: 'm3', whisper: [], rolls: [] });
      (global as any).fromUuid = jest.fn().mockResolvedValue(null);
    });
    afterEach(() => setCollection('actors', []));

    test('resolves through game.actors', async () => {
      const actor = makeActor({ id: 'abc123' });
      setCollection('actors', [actor]);
      const { socketManager, last } = makeSocket();

      await handler({ requestId: 'r10', content: 'hi', speaker: 'abc123' }, { socketManager });

      expect(last().success).toBe(true);
      expect((global as any).ChatMessage.getSpeaker).toHaveBeenCalledWith({ actor });
      expect((global as any).ChatMessage.create).toHaveBeenCalledWith(
        expect.objectContaining({ speaker: { actor: 'abc123', alias: 'Hero' } })
      );
    });

    test('still needs OWNER for a player', async () => {
      setCollection('actors', [makeActor({ id: 'abc123' })]);
      const { socketManager, last } = makeSocket();

      await handler({ requestId: 'r11', userId: 'player-id', content: 'hi', speaker: 'abc123' }, { socketManager });

      expect(last().success).toBe(false);
      expect(last().error).toContain('does not have permission');
      expect((global as any).ChatMessage.create).not.toHaveBeenCalled();
    });

    test('does not use game.actors for a value with a dot', async () => {
      setCollection('actors', [makeActor({ id: 'Actor.abc' })]);
      const { socketManager, last } = makeSocket();

      await handler({ requestId: 'r12', userId: 'player-id', content: 'hi', speaker: 'Actor.abc' }, { socketManager });

      expect(last().error).toMatch(/Speaker not found/);
    });
  });

  // 3.4.1 ignored such a speaker. The speaker gate applies to a player only.
  test.each([
    ['no user', {}, jest.fn().mockResolvedValue(null)],
    ['a GM user', { userId: 'gm-id' }, jest.fn().mockResolvedValue(null)],
    ['no user and a fromUuid failure', {}, jest.fn().mockRejectedValue(new Error('boom'))],
  ])('a request with %s sends the message with no speaker when the speaker does not resolve',
    async (_label, extra, fromUuidMock) => {
      (global as any).ChatMessage.create.mockResolvedValue({ id: 'm4', whisper: [], rolls: [] });
      (global as any).fromUuid = fromUuidMock;
      const { socketManager, last } = makeSocket();

      await handler({ requestId: 'r13', ...extra, content: 'hi', speaker: 'Actor.missing' }, { socketManager });

      expect(last().success).toBe(true);
      const created = (global as any).ChatMessage.create.mock.calls[0][0];
      expect(created.speaker).toBeUndefined();
      expect(created.content).toBe('hi');
    });
});

describe('chat-messages chatType filtering', () => {
  const handler = getHandler(chatRouter, 'chat-messages');

  beforeEach(() => {
    (global as any).game.messages = [
      { id: 'a', style: 0, type: 'base', timestamp: 1, whisper: [], rolls: [] },
      { id: 'b', style: 2, type: 'base', timestamp: 2, whisper: [], rolls: [] },
    ];
  });

  test('a numeric chatType filters on style, not on the subtype', async () => {
    const { socketManager, last } = makeSocket();
    await handler({ requestId: 'r10', chatType: 2 }, { socketManager });

    expect(last().success).toBe(true);
    expect(last().data.messages.map((m: any) => m.id)).toEqual(['b']);
  });

  test('a string chatType filters on the type subtype', async () => {
    const { socketManager, last } = makeSocket();
    await handler({ requestId: 'r11', chatType: 'base' }, { socketManager });

    expect(last().data.messages).toHaveLength(2);
  });

  test('limit and offset as numeric strings give the same page as numbers', async () => {
    const { socketManager, last } = makeSocket();
    await handler({ requestId: 'r12', offset: '1', limit: '1' }, { socketManager });

    // Newest first: b, a. "1" + "1" as text is "11", which gives no page.
    expect(last().data).toMatchObject({ offset: 1, limit: 1, total: 2 });
    expect(last().data.messages.map((m: any) => m.id)).toEqual(['a']);
  });

  test.each([[true], [-1], [1.5], ['abc'], [{}]])('a limit of %p falls back to the default', async (limit) => {
    const { socketManager, last } = makeSocket();
    await handler({ requestId: 'r13', limit, offset: limit }, { socketManager });

    expect(last().data).toMatchObject({ offset: 0, limit: 50 });
    expect(last().data.messages).toHaveLength(2);
  });
});

/**
 * chat-send content sink.
 *
 * `content` is a Foundry HTMLField, and the Foundry server sanitizes every
 * HTMLField against an allowlist before it stores or broadcasts the document.
 * v12 `dist/database/backend/server-backend.mjs` `_createDocuments` calls
 * `preprocessData` -> `sanitizeUserInput` -> `sanitizeHTMLField` -> `cleanHTML`,
 * and v13 and v14 keep the same chain. Script tags and `on*` handlers therefore
 * never reach a client. Chat legitimately carries HTML (rolls, enrichers, system
 * cards), so the module passes content through rather than escaping it, and it
 * must never render that content itself.
 */
describe('chat-send content boundary', () => {
  const handler = getHandler(chatRouter, 'chat-send');
  const PAYLOAD = '<img src=x onerror="alert(1)"><script>alert(2)</script>';

  beforeEach(() => {
    (global as any).ChatMessage.create.mockResolvedValue({
      id: 'm9', uuid: 'ChatMessage.m9', content: PAYLOAD, speaker: {}, timestamp: 1, whisper: [],
    });
  });

  test('content goes to the ChatMessage HTMLField, and to no sink in the module', async () => {
    const socket = makeSocket();
    await handler({ requestId: 'r1', content: PAYLOAD }, socket);

    expect((global as any).ChatMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({ content: PAYLOAD })
    );
    // No toast, no dialog: the module renders no caller-supplied chat content.
    expect((global as any).ui.notifications.info).not.toHaveBeenCalled();
    expect((global as any).ui.notifications.warn).not.toHaveBeenCalled();
    expect((global as any).ui.notifications.error).not.toHaveBeenCalled();
  });
});

describe('export-chat text output', () => {
  const handler = getHandler(chatRouter, 'export-chat');

  test('markup in a message is stripped, never carried into the export', async () => {
    (global as any).game.messages = [{
      id: 'm1',
      content: '<img src=x onerror="alert(1)">hello',
      flavor: '<script>alert(2)</script>flavor',
      timestamp: 1,
      speaker: { alias: 'Hero' },
      whisper: [],
    }];

    const socket = makeSocket();
    await handler({ requestId: 'r2', format: 'text' }, socket);

    const exported = socket.last().data.content;
    expect(exported).not.toContain('<img');
    expect(exported).not.toContain('<script');
    expect(exported).toContain('hello');
  });
});
