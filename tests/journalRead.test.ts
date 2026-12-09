/** The `entity` read and `structure` give a player only the journal pages that Foundry shows that player. */
import { getHandler, makeSocket, permFor, setupFoundryGlobals, loggerMock, docCollection, LIMITED, OBSERVER, OWNER } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());
jest.mock('../src/ts/utils/searchIndex', () => ({
  searchIndex: { isReady: true, build: jest.fn(), search: jest.fn() },
}));

const game = setupFoundryGlobals({
  game: { collections: { get: jest.fn() } },
  globals: { CONFIG: { statusEffects: [] }, getDocumentClass: jest.fn() },
});

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: entityRouter } = require('../src/ts/network/routers/entity');
const { router: structureRouter } = require('../src/ts/network/routers/structure');
/* eslint-enable @typescript-eslint/no-var-requires */

const ENTRY_LEVELS = { 'gm-id': OWNER, 'player-id': OBSERVER };

/** A page with the level INHERIT has the level of its entry. `levels` is an explicit page ownership. */
function page(id: string, levels: Record<string, number> = ENTRY_LEVELS) {
  return { id, name: id, testUserPermission: permFor(levels) };
}

const pages = [
  page('inherits'),
  page('gm-secret', { 'gm-id': OWNER }),
  page('title-only', { 'gm-id': OWNER, 'player-id': LIMITED }),
];

const entry: any = {
  documentName: 'JournalEntry',
  id: 'j1',
  uuid: 'JournalEntry.j1',
  name: 'Lore',
  folder: null,
  testUserPermission: permFor(ENTRY_LEVELS),
  pages: docCollection(pages),
  toObject: () => ({
    _id: 'j1',
    name: 'Lore',
    pages: pages.map(p => ({ _id: p.id, text: { content: `text of ${p.id}` } })),
  }),
};

beforeEach(() => {
  (global as any).fromUuid = jest.fn(async (uuid: string) => (uuid === entry.uuid ? entry : null));
  game.journal = docCollection([entry]);
  game.folders = { contents: [], get: jest.fn() };
  game.packs = { contents: [], get: jest.fn() };
});

const ids = (data: any) => data.pages.map((p: any) => p._id);
const ALL = ['inherits', 'gm-secret', 'title-only'];

describe('the entity read of a JournalEntry', () => {
  const read = async (who: Record<string, any>) => {
    const socket = makeSocket();
    await getHandler(entityRouter, 'entity')({ requestId: 'r', uuid: entry.uuid, ...who }, socket);
    return socket.last();
  };

  test('a player gets only the pages that the player can observe', async () => {
    const reply = await read({ userId: 'player-id' });

    expect(reply.error).toBeUndefined();
    expect(reply.data.name).toBe('Lore');
    expect(ids(reply.data)).toEqual(['inherits']);
    expect(JSON.stringify(reply.data)).not.toContain('text of gm-secret');
  });

  test.each([['a GM user', { userId: 'gm-id' }], ['a request with no user', {}]])('%s gets each page', async (_label, who) => {
    expect(ids((await read(who)).data)).toEqual(ALL);
  });
});

describe('structure with includeEntityData', () => {
  const structure = async (who: Record<string, any>) => {
    const socket = makeSocket();
    await getHandler(structureRouter, 'structure')(
      { requestId: 'r', types: ['JournalEntry'], includeEntityData: true, ...who }, socket);
    return socket.last().data.entities.journalentrys[0];
  };

  test('a player gets only the pages that the player can observe', async () => {
    const data = await structure({ userId: 'player-id' });

    expect(data.name).toBe('Lore');
    expect(ids(data)).toEqual(['inherits']);
  });

  test.each([['a GM user', { userId: 'gm-id' }], ['a request with no user', {}]])('%s gets each page', async (_label, who) => {
    expect(ids(await structure(who))).toEqual(ALL);
  });
});

describe('create with override of a JournalEntry', () => {
  const override = async (who: Record<string, any>) => {
    const owned = {
      ...entry,
      testUserPermission: permFor({ 'gm-id': OWNER, 'player-id': OWNER }),
      canUserModify: () => true,
      update: jest.fn().mockResolvedValue({}),
    };
    game.collections.get = jest.fn(() => ({ get: () => owned }));
    (global as any).getDocumentClass = jest.fn(() => ({}));
    game.users = docCollection([
      { id: 'gm-id', name: 'GameMaster', isGM: true, role: 4, can: () => true },
      { id: 'player-id', name: 'PlayerOne', isGM: false, role: 1, can: () => true },
    ]);
    const socket = makeSocket();
    await getHandler(entityRouter, 'create')({
      requestId: 'r', entityType: 'JournalEntry', override: true, data: { _id: 'j1', name: 'Lore' },
      _scopes: ['entity:write'], ...who,
    }, socket);
    return socket.last();
  };

  test('a player who owns the entry gets only the pages that the player can observe', async () => {
    const reply = await override({ userId: 'player-id' });

    expect(reply.error).toBeUndefined();
    expect(ids(reply.entity)).toEqual(['inherits']);
    expect(JSON.stringify(reply.entity)).not.toContain('text of gm-secret');
  });

  test.each([['a GM user', { userId: 'gm-id' }], ['a request with no user', {}]])('%s gets each page', async (_label, who) => {
    expect(ids((await override(who)).entity)).toEqual(ALL);
  });
});
