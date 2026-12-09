/** Document ownership endpoints: get/set/clear-ownership. */
import {
  gmUser,
  getHandler,
  makeSocket,
  permFor,
  docCollection,
  setupFoundryGlobals,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: ownershipRouter } = require('../src/ts/network/routers/ownership');
/* eslint-enable @typescript-eslint/no-var-requires */

/**
 * A world document double whose `update` mock mutates `ownership` the way
 * Foundry does: merge by default, honor `-=` deletion keys (unless
 * `honorDeletionKeys: false` simulates v14), and replace the whole object
 * when called with `recursive: false`.
 */
function makeDoc(overrides: Record<string, any> = {}, opts: { honorDeletionKeys?: boolean } = {}) {
  const honorDeletionKeys = opts.honorDeletionKeys !== false;
  const doc: any = {
    id: 'actor-1',
    uuid: 'Actor.actor-1',
    documentName: 'Actor',
    name: 'Hero',
    type: 'character',
    prototypeToken: { disposition: 1 },
    ownership: { default: 0, 'player-id': 3 },
    isEmbedded: false,
    pack: null,
    testUserPermission: permFor({ 'gm-id': 3, 'player-id': 3 }),
    ...overrides,
  };
  doc.update = jest.fn().mockImplementation(async (changes: any, options?: any) => {
    const patch = changes?.ownership ?? {};
    if (options?.recursive === false) {
      doc.ownership = { ...patch };
      return doc;
    }
    for (const [key, value] of Object.entries(patch)) {
      if (key.startsWith('-=')) {
        // v14 ignores '-=' deletion keys for ownership entries
        if (honorDeletionKeys) delete doc.ownership[key.slice(2)];
      } else {
        doc.ownership[key] = value;
      }
    }
    return doc;
  });
  return doc;
}

/** Install docs for fromUuid lookup and expose actors for the selectors. */
function setDocs(docs: any[]) {
  (global as any).game.actors = docCollection(docs.filter(d => d.documentName === 'Actor'));
  (global as any).fromUuid = jest.fn(async (uuid: string) => docs.find(d => d.uuid === uuid) ?? null);
}

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.user = { ...gmUser };
  setDocs([]);
});

describe('ownership router', () => {
  test('registers the generic ownership routes and drops the actor-only ones', () => {
    const registered = ownershipRouter.routes.map((r: any) => r.actionType);
    for (const actionType of ['get-ownership', 'set-ownership', 'clear-ownership']) {
      expect(registered).toContain(actionType);
    }
    for (const actionType of ['get-actor-ownership', 'set-actor-ownership', 'clear-actor-ownership']) {
      expect(registered).not.toContain(actionType);
    }
  });

  describe('get-ownership', () => {
    test('returns the ownership map with type and resolved user names', async () => {
      const doc = makeDoc();
      setDocs([doc]);
      const socket = makeSocket();

      await getHandler(ownershipRouter, 'get-ownership')(
        { requestId: 'req-1', uuid: 'Actor.actor-1' }, socket
      );

      const msg = socket.last();
      expect(msg.type).toBe('get-ownership-result');
      expect(msg.uuid).toBe('Actor.actor-1');
      expect(msg.id).toBe('actor-1');
      expect(msg.name).toBe('Hero');
      expect(msg.ownership).toEqual({ default: 0, 'player-id': 3 });
      expect(msg.default).toBe(0);
      expect(msg.users).toEqual([
        { userId: 'player-id', name: 'PlayerOne', level: 3, levelName: 'OWNER' },
      ]);
    });

    test('reads a non-Actor document (JournalEntry)', async () => {
      const journal = makeDoc({
        id: 'journal-1',
        uuid: 'JournalEntry.journal-1',
        documentName: 'JournalEntry',
        name: 'Notes',
        type: undefined,
      });
      setDocs([journal]);
      const socket = makeSocket();

      await getHandler(ownershipRouter, 'get-ownership')(
        { requestId: 'req-1', uuid: 'JournalEntry.journal-1' }, socket
      );

      const msg = socket.last();
      expect(msg.uuid).toBe('JournalEntry.journal-1');
      expect(msg.ownership).toEqual({ default: 0, 'player-id': 3 });
    });

    test('errors when the document is not found', async () => {
      const socket = makeSocket();
      await getHandler(ownershipRouter, 'get-ownership')(
        { requestId: 'req-1', uuid: 'Actor.nope' }, socket
      );
      expect(socket.last().error).toMatch(/Document not found: Actor.nope/);
    });

    test('rejects compendium documents', async () => {
      const socket = makeSocket();
      await getHandler(ownershipRouter, 'get-ownership')(
        { requestId: 'req-1', uuid: 'Compendium.dnd5e.monsters.Actor.abc' }, socket
      );
      expect(socket.last().error).toMatch(/Cannot change ownership of compendium documents/);
    });

    test('rejects embedded documents', async () => {
      const item = makeDoc({
        id: 'item-1',
        uuid: 'Actor.actor-1.Item.item-1',
        documentName: 'Item',
        isEmbedded: true,
      });
      setDocs([item]);
      const socket = makeSocket();

      await getHandler(ownershipRouter, 'get-ownership')(
        { requestId: 'req-1', uuid: 'Actor.actor-1.Item.item-1' }, socket
      );
      expect(socket.last().error).toMatch(/embedded documents/);
    });

    test('rejects document types without an ownership field', async () => {
      const combat = makeDoc({
        id: 'combat-1',
        uuid: 'Combat.combat-1',
        documentName: 'Combat',
        ownership: undefined,
      });
      setDocs([combat]);
      const socket = makeSocket();

      await getHandler(ownershipRouter, 'get-ownership')(
        { requestId: 'req-1', uuid: 'Combat.combat-1' }, socket
      );
      expect(socket.last().error).toMatch(/Document type 'Combat' does not support ownership/);
    });

    test('denies a user without OBSERVER permission', async () => {
      const doc = makeDoc({ testUserPermission: permFor({ 'gm-id': 3 }) });
      setDocs([doc]);
      const socket = makeSocket();

      await getHandler(ownershipRouter, 'get-ownership')(
        { requestId: 'req-1', uuid: 'Actor.actor-1', userId: 'player-id' }, socket
      );
      expect(socket.last().error).toMatch(/does not have permission/);
    });
  });

  describe('set-ownership', () => {
    test('updates ownership for a single document by level name', async () => {
      const doc = makeDoc();
      setDocs([doc]);
      const socket = makeSocket();

      await getHandler(ownershipRouter, 'set-ownership')(
        { requestId: 'req-1', uuid: 'Actor.actor-1', targetUserId: 'player-id', level: 'OBSERVER' },
        socket
      );

      expect(doc.update).toHaveBeenCalledWith({ ownership: { 'player-id': 2 } });
      const msg = socket.last();
      expect(msg.level).toBe(2);
      expect(msg.levelName).toBe('OBSERVER');
      expect(msg.updated).toHaveLength(1);
      expect(msg.updated[0].uuid).toBe('Actor.actor-1');
      expect(msg.updated[0].type).toBe('Actor');
      expect(msg.failed).toEqual([]);
    });

    test('updates a non-Actor document (JournalEntry)', async () => {
      const journal = makeDoc({
        id: 'journal-1',
        uuid: 'JournalEntry.journal-1',
        documentName: 'JournalEntry',
        name: 'Notes',
      });
      setDocs([journal]);
      const socket = makeSocket();

      await getHandler(ownershipRouter, 'set-ownership')(
        { requestId: 'req-1', uuid: 'JournalEntry.journal-1', targetUserId: 'player-id', level: 'LIMITED' },
        socket
      );

      expect(journal.update).toHaveBeenCalledWith({ ownership: { 'player-id': 1 } });
      expect(socket.last().updated[0].type).toBe('JournalEntry');
    });

    test('accepts numeric levels and resolves the target user by name', async () => {
      const doc = makeDoc();
      setDocs([doc]);
      const socket = makeSocket();

      await getHandler(ownershipRouter, 'set-ownership')(
        { requestId: 'req-1', uuid: 'Actor.actor-1', targetUserId: 'playerone', level: 3 },
        socket
      );

      expect(doc.update).toHaveBeenCalledWith({ ownership: { 'player-id': 3 } });
      expect(socket.last().targetUserName).toBe('PlayerOne');
    });

    test("targetUserId 'default' updates the default level", async () => {
      const doc = makeDoc();
      setDocs([doc]);
      const socket = makeSocket();

      await getHandler(ownershipRouter, 'set-ownership')(
        { requestId: 'req-1', uuid: 'Actor.actor-1', targetUserId: 'default', level: 'LIMITED' },
        socket
      );

      expect(doc.update).toHaveBeenCalledWith({ ownership: { default: 1 } });
    });

    test('a uuids array reports a missing document as failed', async () => {
      const a1 = makeDoc();
      const a2 = makeDoc({ id: 'actor-2', uuid: 'Actor.actor-2', name: 'Villain', type: 'npc' });
      setDocs([a1, a2]);
      const socket = makeSocket();

      await getHandler(ownershipRouter, 'set-ownership')(
        {
          requestId: 'req-1',
          uuids: ['Actor.actor-1', 'Actor.actor-2', 'Actor.missing'],
          targetUserId: 'player-id',
          level: 'OWNER',
        },
        socket
      );

      const msg = socket.last();
      expect(a1.update).toHaveBeenCalled();
      expect(a2.update).toHaveBeenCalled();
      expect(msg.updated).toHaveLength(2);
      expect(msg.failed).toEqual([
        { identifier: 'Actor.missing', error: 'Document not found: Actor.missing' },
      ]);
    });

    test("expands the 'party' selector to all character actors", async () => {
      const pc1 = makeDoc();
      const pc2 = makeDoc({ id: 'actor-2', uuid: 'Actor.actor-2', name: 'Sidekick' });
      const npc = makeDoc({ id: 'actor-3', uuid: 'Actor.actor-3', name: 'Goblin', type: 'npc' });
      setDocs([pc1, pc2, npc]);
      const socket = makeSocket();

      await getHandler(ownershipRouter, 'set-ownership')(
        { requestId: 'req-1', selector: 'party', targetUserId: 'player-id', level: 'OWNER' },
        socket
      );

      const msg = socket.last();
      expect(msg.updated).toHaveLength(2);
      expect(pc1.update).toHaveBeenCalled();
      expect(pc2.update).toHaveBeenCalled();
      expect(npc.update).not.toHaveBeenCalled();
    });

    test("expands the 'friendly-npcs' selector by prototype token disposition", async () => {
      const pc = makeDoc();
      const friendly = makeDoc({ id: 'actor-2', uuid: 'Actor.actor-2', name: 'Ally', type: 'npc', prototypeToken: { disposition: 1 } });
      const hostile = makeDoc({ id: 'actor-3', uuid: 'Actor.actor-3', name: 'Goblin', type: 'npc', prototypeToken: { disposition: -1 } });
      setDocs([pc, friendly, hostile]);
      const socket = makeSocket();

      await getHandler(ownershipRouter, 'set-ownership')(
        { requestId: 'req-1', selector: 'friendly-npcs', targetUserId: 'player-id', level: 2 },
        socket
      );

      const msg = socket.last();
      expect(msg.updated).toHaveLength(1);
      expect(friendly.update).toHaveBeenCalledWith({ ownership: { 'player-id': 2 } });
      expect(pc.update).not.toHaveBeenCalled();
      expect(hostile.update).not.toHaveBeenCalled();
    });

    test('rejects unknown selectors', async () => {
      const socket = makeSocket();
      await getHandler(ownershipRouter, 'set-ownership')(
        { requestId: 'req-1', selector: 'everyone', targetUserId: 'player-id', level: 3 },
        socket
      );
      expect(socket.last().error).toMatch(/Unknown selector/);
    });

    test('requires exactly one of uuid, uuids, selector', async () => {
      const doc = makeDoc();
      setDocs([doc]);
      const socket = makeSocket();
      const handler = getHandler(ownershipRouter, 'set-ownership');

      await handler(
        { requestId: 'req-1', targetUserId: 'player-id', level: 3 }, socket
      );
      expect(socket.last().error).toBe('Pass exactly one of uuid, uuids, selector');

      await handler(
        { requestId: 'req-2', uuid: 'Actor.actor-1', uuids: ['Actor.actor-1'], targetUserId: 'player-id', level: 3 },
        socket
      );
      expect(socket.last().error).toBe('Pass exactly one of uuid, uuids, selector');
      expect(doc.update).not.toHaveBeenCalled();
    });

    test('rejects invalid levels', async () => {
      const doc = makeDoc();
      setDocs([doc]);
      const socket = makeSocket();

      await getHandler(ownershipRouter, 'set-ownership')(
        { requestId: 'req-1', uuid: 'Actor.actor-1', targetUserId: 'player-id', level: 'SUPERUSER' },
        socket
      );
      expect(socket.last().error).toMatch(/Invalid ownership level/);

      await getHandler(ownershipRouter, 'set-ownership')(
        { requestId: 'req-2', uuid: 'Actor.actor-1', targetUserId: 'player-id', level: 7 },
        socket
      );
      expect(socket.last().error).toMatch(/Invalid ownership level/);
    });

    test('rejects an empty level instead of reading it as NONE', async () => {
      const doc = makeDoc();
      setDocs([doc]);
      const socket = makeSocket();

      for (const level of ['', '   ']) {
        await getHandler(ownershipRouter, 'set-ownership')(
          { requestId: 'req-1', uuid: 'Actor.actor-1', targetUserId: 'player-id', level },
          socket
        );
        expect(socket.last().error).toMatch(/Invalid ownership level/);
      }
      expect(doc.update).not.toHaveBeenCalled();
    });

    test('rejects unknown target user', async () => {
      const doc = makeDoc();
      setDocs([doc]);
      const socket = makeSocket();

      await getHandler(ownershipRouter, 'set-ownership')(
        { requestId: 'req-1', uuid: 'Actor.actor-1', targetUserId: 'ghost', level: 3 },
        socket
      );
      expect(socket.last().error).toMatch(/Target user not found/);
    });

    test('requires GM when a non-GM userId is claimed', async () => {
      const doc = makeDoc();
      setDocs([doc]);
      const socket = makeSocket();

      await getHandler(ownershipRouter, 'set-ownership')(
        { requestId: 'req-1', uuid: 'Actor.actor-1', targetUserId: 'player-id', level: 3, userId: 'player-id' },
        socket
      );
      expect(socket.last().error).toMatch(/must be a GM/);
      expect(doc.update).not.toHaveBeenCalled();
    });
  });

  describe('clear-ownership', () => {
    test("removes a single user entry via '-=' deletion key (v12/v13 path)", async () => {
      const doc = makeDoc();
      setDocs([doc]);
      const socket = makeSocket();

      await getHandler(ownershipRouter, 'clear-ownership')(
        { requestId: 'req-1', uuid: 'Actor.actor-1', targetUserId: 'player-id' },
        socket
      );

      expect(doc.update).toHaveBeenCalledTimes(1);
      expect(doc.update).toHaveBeenCalledWith({ ownership: { '-=player-id': null } });
      expect(doc.ownership).toEqual({ default: 0 });
      const msg = socket.last();
      expect(msg.targetUserId).toBe('player-id');
      expect(msg.updated[0].ownership).toEqual({ default: 0 });
      expect(msg.failed).toEqual([]);
    });

    test("falls back to a replacement update when '-=' is ignored (v14 path)", async () => {
      const doc = makeDoc({}, { honorDeletionKeys: false });
      setDocs([doc]);
      const socket = makeSocket();

      await getHandler(ownershipRouter, 'clear-ownership')(
        { requestId: 'req-1', uuid: 'Actor.actor-1', targetUserId: 'player-id' },
        socket
      );

      expect(doc.update).toHaveBeenCalledTimes(2);
      expect(doc.update).toHaveBeenNthCalledWith(1, { ownership: { '-=player-id': null } });
      expect(doc.update).toHaveBeenNthCalledWith(
        2,
        { ownership: { default: 0 } },
        { recursive: false, diff: false }
      );
      expect(doc.ownership).toEqual({ default: 0 });
      expect(socket.last().updated[0].ownership).toEqual({ default: 0 });
    });

    test('clears all non-default entries when no targetUserId given', async () => {
      const doc = makeDoc({ ownership: { default: 1, 'player-id': 3, 'gm-id': 3 } });
      setDocs([doc]);
      const socket = makeSocket();

      await getHandler(ownershipRouter, 'clear-ownership')(
        { requestId: 'req-1', uuid: 'Actor.actor-1' }, socket
      );

      expect(doc.update).toHaveBeenCalledWith({
        ownership: { '-=player-id': null, '-=gm-id': null },
      });
      expect(doc.ownership).toEqual({ default: 1 });
    });

    test("rejects 'default' as a clear target", async () => {
      const doc = makeDoc();
      setDocs([doc]);
      const socket = makeSocket();

      await getHandler(ownershipRouter, 'clear-ownership')(
        { requestId: 'req-1', uuid: 'Actor.actor-1', targetUserId: 'default' },
        socket
      );
      expect(socket.last().error).toMatch(/not a valid clear target/);
      expect(doc.update).not.toHaveBeenCalled();
    });

    test('requires GM when a non-GM userId is claimed', async () => {
      const doc = makeDoc();
      setDocs([doc]);
      const socket = makeSocket();

      await getHandler(ownershipRouter, 'clear-ownership')(
        { requestId: 'req-1', uuid: 'Actor.actor-1', targetUserId: 'player-id', userId: 'player-id' },
        socket
      );
      expect(socket.last().error).toMatch(/must be a GM/);
      expect(doc.update).not.toHaveBeenCalled();
    });
  });
});

describe('get-ownership refusal text', () => {
  const get = getHandler(ownershipRouter, 'get-ownership');

  test.each([
    ['no permission gets the uuid', 0, "'Actor.actor-1'"],
    ['LIMITED permission gets the name', 1, "'Hero'"],
  ])('a player with %s', async (_label, level, shown) => {
    setDocs([makeDoc({ name: 'Hero', testUserPermission: permFor({ 'player-id': level }) })]);
    const socket = makeSocket();

    await get({ requestId: 'o1', uuid: 'Actor.actor-1', userId: 'player-id' }, socket);

    expect(socket.last().error).toBe(`User 'PlayerOne' does not have permission to view ownership of ${shown}`);
  });
});

describe('a request where each document failed', () => {
  test.each(['set-ownership', 'clear-ownership'])('%s sends an error, not an empty success', async (action) => {
    setDocs([]);
    const socket = makeSocket();

    await getHandler(ownershipRouter, action)({
      requestId: 'f1', uuids: ['Actor.gone', 'Actor.gone-too'], targetUserId: 'player-id', level: 'OWNER',
    }, socket);

    expect(socket.last().error).toBe(
      'No document was updated. Actor.gone: Document not found: Actor.gone (and 1 more)');
    expect(socket.last().updated).toBeUndefined();
  });

  test('a failed update of the only document is an error', async () => {
    const doc = makeDoc();
    doc.update = jest.fn().mockRejectedValue(new Error('locked'));
    setDocs([doc]);
    const socket = makeSocket();

    await getHandler(ownershipRouter, 'set-ownership')({
      requestId: 'f2', uuids: ['Actor.actor-1'], targetUserId: 'player-id', level: 'OWNER',
    }, socket);

    expect(socket.last().error).toBe('No document was updated. Actor.actor-1: locked');
  });

  test('a request where one document passed keeps the failed list', async () => {
    setDocs([makeDoc()]);
    const socket = makeSocket();

    await getHandler(ownershipRouter, 'set-ownership')({
      requestId: 'f3', uuids: ['Actor.actor-1', 'Actor.gone'], targetUserId: 'player-id', level: 'OWNER',
    }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(socket.last().updated).toHaveLength(1);
    expect(socket.last().failed).toHaveLength(1);
  });
});

describe('the level of set-ownership', () => {
  const setLevel = async (level: any) => {
    setDocs([makeDoc()]);
    const socket = makeSocket();
    await getHandler(ownershipRouter, 'set-ownership')(
      { requestId: 'l1', uuid: 'Actor.actor-1', targetUserId: 'player-id', level }, socket);
    return socket.last();
  };

  test.each([[' owner ', 3], ['Observer', 2], [' 1 ', 1], ['0', 0], [3, 3]])(
    'accepts %p', async (level, expected) => {
      const msg = await setLevel(level);

      expect(msg.error).toBeUndefined();
      expect(msg.level).toBe(expected);
    });

  test.each(['0x3', '3e0', '1.0', '4', '-1', 'OWNERS'])('refuses %p', async (level) => {
    const msg = await setLevel(level);

    expect(msg.error).toMatch(/Invalid ownership level/);
  });
});
