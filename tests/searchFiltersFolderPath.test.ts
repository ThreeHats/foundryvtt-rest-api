/**
 * The player filters of the search action and the `path` parameter of the
 * create-folder action. The pure functions get plain data. The handler tests
 * use the Foundry doubles.
 */
import {
  getHandler,
  makeSocket,
  permFor,
  docCollection,
  setupFoundryGlobals,
  loggerMock,
  gmUser,
  playerUser,
} from './helpers/foundry';
import {
  readPlayerFilters,
  hasPlayerFilter,
  passesPlayerFilters,
  type PlayerFilters,
  type PlayerFilterUser,
} from '../src/ts/utils/search';

jest.mock('../src/ts/utils/logger', () => loggerMock());

jest.mock('../src/ts/utils/searchIndex', () => ({
  searchIndex: { isReady: true, build: jest.fn(), search: jest.fn() },
}));

const game = setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: searchRouter } = require('../src/ts/network/routers/search');
const { searchIndex } = require('../src/ts/utils/searchIndex');
const {
  router: structureRouter,
  parseFolderPath,
  buildFolderPlan,
} = require('../src/ts/network/routers/structure');
/* eslint-enable @typescript-eslint/no-var-requires */

const OFF: PlayerFilters = { hasPlayerOwner: false, ownerActive: false, assignedCharacter: false };

const users: PlayerFilterUser[] = [
  { id: 'gm', isGM: true, active: true, characterId: 'gm-pet' },
  { id: 'ann', isGM: false, active: true, characterId: 'hero' },
  { id: 'bob', isGM: false, active: false, characterId: 'rogue' },
];

function actor(id: string, ownerIds: string[]) {
  return { documentType: 'Actor', id, isCompendium: false, ownerIds };
}

describe('readPlayerFilters', () => {
  test('only true and the string "true" turn a filter on', () => {
    expect(readPlayerFilters({ hasPlayerOwner: true, ownerActive: 'true', assignedCharacter: 'yes' }))
      .toEqual({ hasPlayerOwner: true, ownerActive: true, assignedCharacter: false });
    expect(readPlayerFilters({ hasPlayerOwner: 1, ownerActive: 'false' })).toEqual(OFF);
    expect(readPlayerFilters(undefined)).toEqual(OFF);
  });

  test('hasPlayerFilter is false only when each filter is off', () => {
    expect(hasPlayerFilter(OFF)).toBe(false);
    expect(hasPlayerFilter({ ...OFF, ownerActive: true })).toBe(true);
  });
});

describe('passesPlayerFilters', () => {
  test('with each filter off, each document passes', () => {
    expect(passesPlayerFilters(actor('npc', []), users, OFF)).toBe(true);
    expect(passesPlayerFilters({ ...actor('x', []), isCompendium: true }, users, OFF)).toBe(true);
  });

  test('hasPlayerOwner needs an owner who is not a GM', () => {
    const filters = { ...OFF, hasPlayerOwner: true };
    expect(passesPlayerFilters(actor('hero', ['ann']), users, filters)).toBe(true);
    expect(passesPlayerFilters(actor('rogue', ['bob']), users, filters)).toBe(true);
    expect(passesPlayerFilters(actor('npc', ['gm']), users, filters)).toBe(false);
    expect(passesPlayerFilters(actor('npc', []), users, filters)).toBe(false);
  });

  test('hasPlayerOwner applies to a document that is not an actor', () => {
    const item = { documentType: 'Item', id: 'sword', isCompendium: false, ownerIds: ['ann'] };
    expect(passesPlayerFilters(item, users, { ...OFF, hasPlayerOwner: true })).toBe(true);
  });

  test('ownerActive needs an owner who is not a GM and who is connected', () => {
    const filters = { ...OFF, ownerActive: true };
    expect(passesPlayerFilters(actor('hero', ['ann']), users, filters)).toBe(true);
    expect(passesPlayerFilters(actor('rogue', ['bob']), users, filters)).toBe(false);
    expect(passesPlayerFilters(actor('shared', ['ann', 'bob']), users, filters)).toBe(true);
    // The GM is connected, but a GM is not a player owner.
    expect(passesPlayerFilters(actor('npc', ['gm']), users, filters)).toBe(false);
  });

  test('assignedCharacter needs the character of a user who is not a GM', () => {
    const filters = { ...OFF, assignedCharacter: true };
    expect(passesPlayerFilters(actor('hero', []), users, filters)).toBe(true);
    expect(passesPlayerFilters(actor('rogue', []), users, filters)).toBe(true);
    expect(passesPlayerFilters(actor('gm-pet', ['gm']), users, filters)).toBe(false);
    expect(passesPlayerFilters(actor('loot', ['ann', 'bob']), users, filters)).toBe(false);
  });

  test('assignedCharacter refuses a document that is not an actor', () => {
    const item = { documentType: 'Item', id: 'hero', isCompendium: false, ownerIds: ['ann'] };
    expect(passesPlayerFilters(item, users, { ...OFF, assignedCharacter: true })).toBe(false);
  });

  test('the filters combine with AND', () => {
    const all = { hasPlayerOwner: true, ownerActive: true, assignedCharacter: true };
    expect(passesPlayerFilters(actor('hero', ['ann']), users, all)).toBe(true);
    // Bob owns his character, but Bob is not connected.
    expect(passesPlayerFilters(actor('rogue', ['bob']), users, all)).toBe(false);
    // Ann owns the loot actor, but it is the character of no user.
    expect(passesPlayerFilters(actor('loot', ['ann']), users, all)).toBe(false);
  });

  test('a compendium entry never passes a filter that is on', () => {
    const entry = { ...actor('hero', ['ann']), isCompendium: true };
    expect(passesPlayerFilters(entry, users, { ...OFF, hasPlayerOwner: true })).toBe(false);
    expect(passesPlayerFilters(entry, users, { ...OFF, assignedCharacter: true })).toBe(false);
  });

  test('a filter never passes a document that fails with fewer filters', () => {
    const targets = [actor('hero', ['ann']), actor('rogue', ['bob']), actor('npc', ['gm']), actor('loot', ['ann', 'bob'])];
    const flags = [false, true];
    for (const target of targets) {
      for (const a of flags) for (const b of flags) for (const c of flags) {
        const base = { hasPlayerOwner: a, ownerActive: b, assignedCharacter: c };
        if (passesPlayerFilters(target, users, base)) continue;
        expect(passesPlayerFilters(target, users, { ...base, hasPlayerOwner: true })).toBe(false);
        expect(passesPlayerFilters(target, users, { ...base, ownerActive: true })).toBe(false);
        expect(passesPlayerFilters(target, users, { ...base, assignedCharacter: true })).toBe(false);
      }
    }
  });
});

describe('search handler with the player filters', () => {
  const handler = getHandler(searchRouter, 'search');
  const ann = { id: 'ann-id', name: 'Ann', isGM: false, role: 1, active: true, character: { id: 'hero' } };
  const bob = { id: 'bob-id', name: 'Bob', isGM: false, role: 1, active: false, character: null };

  const docs: Record<string, any> = {
    hero: { id: 'hero', uuid: 'Actor.hero', testUserPermission: permFor({ 'gm-id': 3, 'ann-id': 3, 'player-id': 2 }) },
    rogue: { id: 'rogue', uuid: 'Actor.rogue', testUserPermission: permFor({ 'gm-id': 3, 'bob-id': 3, 'player-id': 1 }) },
    secret: { id: 'secret', uuid: 'Actor.secret', testUserPermission: permFor({ 'gm-id': 3, 'ann-id': 3 }) },
    npc: { id: 'npc', uuid: 'Actor.npc', testUserPermission: permFor({ 'gm-id': 3, 'player-id': 2 }) },
  };
  const world = (id: string) => ({
    uuid: `Actor.${id}`, id, name: id, documentType: 'Actor', pack: null, resultType: 'WorldEntity',
  });
  const index = [
    world('hero'), world('rogue'), world('secret'), world('npc'), world('gone'),
    { uuid: 'Compendium.p.Actor.c1', id: 'c1', name: 'c1', documentType: 'Actor', pack: 'p', resultType: 'CompendiumEntity' },
  ];

  beforeEach(() => {
    jest.clearAllMocks();
    game.users = docCollection([gmUser, playerUser, ann, bob]);
    game.collections = { get: jest.fn((type: string) => (type === 'Actor' ? { get: (id: string) => docs[id] } : undefined)) };
    // The double applies `exclude` and then the cut, in the order of the real index.
    (searchIndex.search as jest.Mock).mockImplementation(async (_query: string, options: any) =>
      index
        .filter(entry => !options.exclude?.(entry))
        .slice(0, options.limit)
        .map(entry => ({ entry, formattedMatch: '' })));
    (global as any).fromUuid = jest.fn(async (uuid: string) => docs[uuid.split('.').pop() as string] ?? null);
  });

  async function search(data: Record<string, any>) {
    const socket = makeSocket();
    await handler({ requestId: 's1', query: '', ...data }, socket);
    return socket.last();
  }
  const ids = (reply: any) => reply.results.map((r: any) => r.id);

  test('no filter: the handler gives the index no exclude function', async () => {
    await search({});
    expect((searchIndex.search as jest.Mock).mock.calls[0][1]).not.toHaveProperty('exclude');
  });

  test('hasPlayerOwner keeps the actors of players and drops the compendium entry', async () => {
    expect(ids(await search({ hasPlayerOwner: true }))).toEqual(['hero', 'rogue', 'secret']);
  });

  test('ownerActive keeps only the actors of a connected player', async () => {
    expect(ids(await search({ ownerActive: 'true' }))).toEqual(['hero', 'secret']);
  });

  test('assignedCharacter keeps only the character of a user', async () => {
    expect(ids(await search({ assignedCharacter: true }))).toEqual(['hero']);
  });

  test('a filter result is a subset of the result with no filter', async () => {
    const all = ids(await search({}));
    for (const key of ['hasPlayerOwner', 'ownerActive', 'assignedCharacter']) {
      for (const userId of [undefined, 'player-id']) {
        const filtered = ids(await search({ [key]: true, userId }));
        const base = userId ? ids(await search({ userId })) : all;
        for (const id of filtered) expect(base).toContain(id);
      }
    }
  });

  test('a bound user gets no document that the user cannot see', async () => {
    const reply = await search({ hasPlayerOwner: true, userId: 'player-id' });
    expect(ids(reply)).toEqual(['hero', 'rogue']);
    // LIMITED permission on the rogue gives the short entry only.
    expect(reply.results[1]).toEqual({ uuid: 'Actor.rogue', id: 'rogue', name: 'rogue', img: undefined, documentType: 'Actor' });
  });

  test('a hidden document that passes the filter uses no place in the limit', async () => {
    const hiddenFirst = [world('secret'), world('hero')];
    (searchIndex.search as jest.Mock).mockImplementation(async (_query: string, options: any) =>
      hiddenFirst.filter(e => !options.exclude?.(e)).slice(0, options.limit).map(entry => ({ entry, formattedMatch: '' })));
    expect(ids(await search({ hasPlayerOwner: true, userId: 'player-id', limit: 1 }))).toEqual(['hero']);
  });

  test('no filter: a hidden document uses no place in the limit of a bound user', async () => {
    const hiddenFirst = [world('secret'), world('hero')];
    (searchIndex.search as jest.Mock).mockImplementation(async (_query: string, options: any) =>
      hiddenFirst.filter(e => !options.exclude?.(e)).slice(0, options.limit).map(entry => ({ entry, formattedMatch: '' })));

    expect(ids(await search({ userId: 'player-id', limit: 1 }))).toEqual(['hero']);
    expect(ids(await search({ userId: 'player-id', limit: 2 }))).toEqual(['hero']);
    // A request with no user gets the hidden document, as before.
    expect(ids(await search({ limit: 1 }))).toEqual(['secret']);
  });

  test('no filter: a bound user gets the first N of the list that the user can see', async () => {
    // The order puts a hidden entry before each visible entry.
    const order = [world('secret'), world('hero'), world('gone'), world('rogue'), world('secret'), world('npc')];
    (searchIndex.search as jest.Mock).mockImplementation(async (_query: string, options: any) =>
      order.filter(e => !options.exclude?.(e)).slice(0, options.limit).map(entry => ({ entry, formattedMatch: '' })));

    const visible = ids(await search({ userId: 'player-id', limit: 500 }));
    expect(visible).toEqual(['hero', 'rogue', 'npc']);
    for (let limit = 1; limit <= order.length; limit++) {
      expect(ids(await search({ userId: 'player-id', limit }))).toEqual(visible.slice(0, limit));
    }
  });

  test('no filter: the entries of a pack that the user cannot see use no place in the limit', async () => {
    const pack = (name: string, id: string) =>
      ({ uuid: `Compendium.${name}.Actor.${id}`, id, name: id, documentType: 'Actor', pack: name, resultType: 'CompendiumEntity' });
    const order = [pack('gm-pack', 'lich'), pack('nowhere', 'ghost'), pack('open-pack', 'guard'), world('hero')];
    (searchIndex.search as jest.Mock).mockImplementation(async (_query: string, options: any) =>
      order.filter(e => !options.exclude?.(e)).slice(0, options.limit).map(entry => ({ entry, formattedMatch: '' })));
    const packs: Record<string, any> = {
      'gm-pack': { getUserLevel: jest.fn(() => 0) },
      'open-pack': { getUserLevel: jest.fn(() => 2) },
    };
    game.packs = { get: (name: string) => packs[name] };
    const packDoc = (level: number) => ({ testUserPermission: (user: any, wanted: number) => user.isGM || level >= wanted });
    (global as any).fromUuid = jest.fn(async (uuid: string) => {
      if (uuid.startsWith('Compendium.gm-pack.')) return packDoc(0);
      if (uuid.startsWith('Compendium.open-pack.')) return packDoc(2);
      return docs[uuid.split('.').pop() as string] ?? null;
    });

    expect(ids(await search({ userId: 'player-id', limit: 1 }))).toEqual(['guard']);
    expect(ids(await search({ userId: 'player-id', limit: 2 }))).toEqual(['guard', 'hero']);
    // The pack answers. The request reads no document of the hidden pack.
    expect((global as any).fromUuid).not.toHaveBeenCalledWith('Compendium.gm-pack.Actor.lich');
    // A GM user sees each pack that the world has.
    expect(ids(await search({ userId: 'gm-id', limit: 2 }))).toEqual(['lich', 'guard']);
    delete game.packs;
  });

  test('no filter: an embedded document has the permission of its parent before the limit', async () => {
    const embedded = (actorId: string, id: string) =>
      ({ uuid: `Actor.${actorId}.Item.${id}`, id, name: id, documentType: 'Item', pack: null, resultType: 'WorldEntity' });
    const order = [embedded('secret', 'dagger'), embedded('hero', 'sword')];
    (searchIndex.search as jest.Mock).mockImplementation(async (_query: string, options: any) =>
      order.filter(e => !options.exclude?.(e)).slice(0, options.limit).map(entry => ({ entry, formattedMatch: '' })));
    const items: Record<string, any> = {
      'Actor.secret.Item.dagger': { uuid: 'Actor.secret.Item.dagger', testUserPermission: docs.secret.testUserPermission },
      'Actor.hero.Item.sword': { uuid: 'Actor.hero.Item.sword', testUserPermission: docs.hero.testUserPermission },
    };
    (global as any).fromUuidSync = jest.fn((uuid: string) => items[uuid] ?? null);
    (global as any).fromUuid = jest.fn(async (uuid: string) => items[uuid] ?? null);

    expect(ids(await search({ userId: 'player-id', limit: 1 }))).toEqual(['sword']);

    // With no function for the lookup, the entry is dropped. It is not shown without a check.
    delete (global as any).fromUuidSync;
    expect(ids(await search({ userId: 'player-id', limit: 5 }))).toEqual([]);
  });

  test('a GM user who is bound gets the same list as a request with no user', async () => {
    expect(ids(await search({ userId: 'gm-id' }))).toEqual(['hero', 'rogue', 'secret', 'npc']);
    expect(ids(await search({ userId: 'gm-id', limit: 3 }))).toEqual(ids(await search({ limit: 3 })).filter((id: string) => id !== 'gone'));
  });

  test('the filter runs before the limit', async () => {
    expect(ids(await search({ assignedCharacter: true, limit: 1 }))).toEqual(['hero']);
    expect(ids(await search({ ownerActive: true, limit: 2 }))).toEqual(['hero', 'secret']);
  });

  test('the filter combines with ownedByUserId', async () => {
    expect(ids(await search({ hasPlayerOwner: true, ownedByUserId: 'bob-id' }))).toEqual(['rogue']);
    expect(ids(await search({ ownerActive: true, ownedByUserId: 'bob-id' }))).toEqual([]);
  });

  test('a lookup that throws drops the entry', async () => {
    game.collections = { get: jest.fn(() => { throw new Error('no collection'); }) };
    expect(ids(await search({ hasPlayerOwner: true }))).toEqual([]);
  });
});

describe('parseFolderPath', () => {
  test('divides the path at each slash and removes the outer spaces', () => {
    expect(parseFolderPath('a/b/c')).toEqual(['a', 'b', 'c']);
    expect(parseFolderPath('Campaign / NPCs /Town')).toEqual(['Campaign', 'NPCs', 'Town']);
    expect(parseFolderPath('one')).toEqual(['one']);
  });

  test('a backslash is not an escape character', () => {
    expect(parseFolderPath('a\\/b')).toEqual(['a\\', 'b']);
  });

  test.each(['', '   ', '/a', 'a/', 'a//b', 'a/ /b', '/'])('the path %p has an empty folder name', (path) => {
    expect(() => parseFolderPath(path)).toThrow(
      "'path' has an empty folder name. Put one '/' between two names, and none at the start or the end"
    );
  });

  test.each([undefined, null, 5, ['a'], {}])('refuses the value %p', (path) => {
    expect(() => parseFolderPath(path)).toThrow(/must be a string/);
  });

  test('a name of 255 characters passes and a name of 256 characters fails', () => {
    expect(parseFolderPath(`a/${'x'.repeat(255)}`)).toHaveLength(2);
    expect(() => parseFolderPath(`a/${'x'.repeat(256)}`)).toThrow("A folder name in 'path' can hold 255 characters at most");
  });

  test('the limit of a name counts Unicode code points, not UTF-16 units', () => {
    const dragon = '\u{1F409}';
    expect(dragon).toHaveLength(2);

    expect(parseFolderPath(`a/${dragon.repeat(255)}`)).toHaveLength(2);
    expect(() => parseFolderPath(dragon.repeat(256))).toThrow("A folder name in 'path' can hold 255 characters at most");
  });
});

describe('buildFolderPlan', () => {
  const folders = [
    { id: 'f-a', name: 'a', type: 'Actor', parentId: null },
    { id: 'f-b', name: 'b', type: 'Actor', parentId: 'f-a' },
    { id: 'f-item-a', name: 'a', type: 'Item', parentId: null },
    { id: 'f-c-root', name: 'c', type: 'Actor', parentId: null },
    { id: 'f-b-root', name: 'b', type: 'Actor', parentId: null },
  ];
  const plan = (path: string, type = 'Actor', parentId: string | null = null, parentDepth = 0) =>
    buildFolderPlan(parseFolderPath(path), folders, type, parentId, parentDepth, 4);

  test('uses the folders that exist and makes the others', () => {
    expect(plan('a/b/c')).toEqual([
      { name: 'a', existingId: 'f-a' },
      { name: 'b', existingId: 'f-b' },
      { name: 'c', existingId: null },
    ]);
  });

  test('a path that exists makes nothing', () => {
    expect(plan('a/b').every((step: any) => step.existingId)).toBe(true);
  });

  test('below a new folder each folder is new, also when the name exists in a different place', () => {
    expect(plan('new/b/c')).toEqual([
      { name: 'new', existingId: null },
      { name: 'b', existingId: null },
      { name: 'c', existingId: null },
    ]);
  });

  test('a folder of a different type is not a match', () => {
    expect(plan('a/b', 'Item')).toEqual([
      { name: 'a', existingId: 'f-item-a' },
      { name: 'b', existingId: null },
    ]);
  });

  test('the case of the name counts', () => {
    expect(plan('A')).toEqual([{ name: 'A', existingId: null }]);
  });

  test('the path starts at the given parent', () => {
    expect(plan('b', 'Actor', 'f-a', 1)).toEqual([{ name: 'b', existingId: 'f-b' }]);
    expect(plan('c', 'Actor', 'f-a', 1)).toEqual([{ name: 'c', existingId: null }]);
  });

  test('refuses a path that goes below the maximum depth', () => {
    expect(plan('1/2/3/4')).toHaveLength(4);
    expect(() => plan('1/2/3/4/5')).toThrow(/depth 5. The maximum folder depth is 4/);
    expect(() => plan('1/2/3', 'Actor', 'f-b', 2)).toThrow(/depth 5/);
    // The depth check counts a folder that exists also.
    expect(() => plan('a/b/1/2/3')).toThrow(/depth 5/);
  });
});

describe('create-folder handler with path', () => {
  const handler = getHandler(structureRouter, 'create-folder');
  let store: any[];
  let nextId: number;

  function addFolder(id: string, name: string, type: string, parent: any = null) {
    const folder = { id, uuid: `Folder.${id}`, name, type, folder: parent };
    store.push(folder);
    return folder;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    store = [];
    nextId = 1;
    game.users = docCollection([gmUser, playerUser]);
    game.folders = { get: (id: string) => store.find(f => f.id === id), get contents() { return store; } };
    (global as any).CONST.FOLDER_MAX_DEPTH = 4;
    (global as any).Folder = {
      create: jest.fn(async (data: any) => addFolder(`new-${nextId++}`, data.name, data.type, data.folder ? game.folders.get(data.folder) : null)),
    };
  });

  async function create(data: Record<string, any>) {
    const socket = makeSocket();
    await handler({ requestId: 'c1', folderType: 'Actor', ...data }, socket);
    return socket.last();
  }

  test('makes each folder of a new path and returns the last one', async () => {
    const reply = await create({ path: 'a/b/c' });
    expect(reply.error).toBeUndefined();
    expect(reply.data).toEqual({
      id: 'new-3', uuid: 'Folder.new-3', name: 'c', type: 'Actor', parentFolder: 'new-2',
      path: 'a/b/c', created: ['new-1', 'new-2', 'new-3'],
    });
    expect((global as any).Folder.create.mock.calls.map((c: any[]) => c[0])).toEqual([
      { name: 'a', type: 'Actor' },
      { name: 'b', type: 'Actor', folder: 'new-1' },
      { name: 'c', type: 'Actor', folder: 'new-2' },
    ]);
  });

  test('the same path a second time makes nothing', async () => {
    await create({ path: 'a/b/c' });
    const reply = await create({ path: 'a/b/c' });
    expect(reply.data.id).toBe('new-3');
    expect(reply.data.created).toEqual([]);
    expect((global as any).Folder.create).toHaveBeenCalledTimes(3);
  });

  test('uses the part that exists and makes the remainder', async () => {
    const a = addFolder('f-a', 'a', 'Actor');
    addFolder('f-b', 'b', 'Actor', a);
    const reply = await create({ path: 'a/b/c' });
    expect(reply.data).toMatchObject({ name: 'c', parentFolder: 'f-b', created: ['new-1'] });
  });

  test('the path is relative to parentFolderId', async () => {
    addFolder('f-a', 'a', 'Actor');
    const reply = await create({ path: 'b/c', parentFolderId: 'f-a' });
    expect(reply.data.created).toEqual(['new-1', 'new-2']);
    expect(game.folders.get('new-1').folder.id).toBe('f-a');
  });

  test('a path of 5 names gives an error and no folder', async () => {
    const reply = await create({ path: '1/2/3/4/5' });
    expect(reply.error).toMatch(/maximum folder depth is 4/);
    expect(reply.data).toBeNull();
    expect((global as any).Folder.create).not.toHaveBeenCalled();
  });

  test('the depth of the parent counts', async () => {
    const a = addFolder('f-a', 'a', 'Actor');
    const b = addFolder('f-b', 'b', 'Actor', a);
    expect((await create({ path: '1/2', parentFolderId: b.id })).data.created).toHaveLength(2);
    expect((await create({ path: 'x/y/z', parentFolderId: b.id })).error).toMatch(/depth 5/);
  });

  test.each([
    [{ path: 'a/b', name: 'c' }, /Give 'name' or 'path', not the two/],
    [{ path: 'a//b' }, /^'path' has an empty folder name\. Put one '\/' between two names, and none at the start or the end$/],
    [{ path: 'a/ /b' }, /^'path' has an empty folder name/],
    [{ path: '' }, /^'path' has an empty folder name/],
    [{ path: 5 }, /'path' must be a string/],
    [{ path: `a/${'x'.repeat(256)}` }, /^A folder name in 'path' can hold 255 characters at most$/],
    [{ path: 'a', folderId: 'abc' }, /'folderId' does not apply/],
    [{ path: 'a', folderType: undefined }, /'folderType' is required/],
    [{ path: 'a', parentFolderId: 'missing' }, /Parent folder not found: missing/],
  ])('refuses %p before the first write', async (data, error) => {
    const reply = await create(data);
    expect(reply.error).toMatch(error);
    expect((global as any).Folder.create).not.toHaveBeenCalled();
  });

  test('refuses a parent folder of a different type', async () => {
    addFolder('f-item', 'items', 'Item');
    const reply = await create({ path: 'a', parentFolderId: 'f-item' });
    expect(reply.error).toMatch(/has the type 'Item', not 'Actor'/);
    expect((global as any).Folder.create).not.toHaveBeenCalled();
  });

  test('a user who is not a GM makes no folder', async () => {
    const reply = await create({ path: 'a/b', userId: 'player-id' });
    expect(reply.error).toMatch(/must be a GM to create folders/);
    expect((global as any).Folder.create).not.toHaveBeenCalled();
  });

  test('a failure in the middle keeps the folders and names them', async () => {
    (global as any).Folder.create
      .mockImplementationOnce(async (data: any) => addFolder('new-1', data.name, data.type))
      .mockImplementationOnce(async () => { throw new Error('Foundry refused'); });
    const reply = await create({ path: 'a/b/c' });
    expect(reply.error).toBe(
      "Could not make the folder 'b': Foundry refused. This request made these folders before the failure, and they stay: new-1"
    );
    expect(reply.data).toBeNull();
    expect(store.map(f => f.id)).toEqual(['new-1']);
  });

  test('a folder of the plan that is gone gives an error and no folder', async () => {
    const a = addFolder('f-a', 'a', 'Actor');
    addFolder('f-b', 'b', 'Actor', a);
    // The folder `b` is in the list for the plan, but the lookup by ID finds nothing.
    game.folders = { get: (id: string) => (id === 'f-b' ? undefined : store.find(f => f.id === id)), get contents() { return store; } };

    const middle = await create({ path: 'a/b/c' });
    const last = await create({ path: 'a/b' });

    expect(middle.error).toBe("The folder 'b' is no longer in the world. Send the request again. This request made no folder");
    expect(middle.data).toBeNull();
    expect(last.error).toBe(middle.error);
    expect((global as any).Folder.create).not.toHaveBeenCalled();
  });

  test('a folder that is deleted while the request waits stops the request', async () => {
    (global as any).Folder.create
      .mockImplementationOnce(async (data: any) => addFolder('new-1', data.name, data.type))
      .mockImplementationOnce(async (data: any) => {
        const made = addFolder('new-2', data.name, data.type, game.folders.get(data.folder));
        // A different request deletes the folder before this request continues.
        store.splice(store.indexOf(made), 1);
        return made;
      });

    const reply = await create({ path: 'a/b/c' });

    expect(reply.error).toBe(
      "The folder 'b' is no longer in the world. Send the request again. This request made these folders before the failure, and they stay: new-1"
    );
    expect(reply.data).toBeNull();
    expect((global as any).Folder.create).toHaveBeenCalledTimes(2);
    expect(store.map(f => f.id)).toEqual(['new-1']);
  });

  test.each([
    [{}],
    [{ name: undefined }],
    [{ name: null }],
    [{ name: '' }],
    [{ name: '', path: null }],
    [{ folderId: 'not-in-world' }],
  ])('a request %p with no name and no path gets the error and makes no folder', async (data) => {
    const reply = await create(data);

    expect(reply.error).toBe("'name' or 'path' is required");
    expect(reply.data).toBeNull();
    expect((global as any).Folder.create).not.toHaveBeenCalled();
  });

  test('a request with the folderId of a folder that exists needs no name', async () => {
    addFolder('f-a', 'a', 'Actor');

    const reply = await create({ folderId: 'f-a' });

    expect(reply.error).toBeUndefined();
    expect(reply.data).toMatchObject({ id: 'f-a', name: 'a' });
    expect((global as any).Folder.create).not.toHaveBeenCalled();
  });

  test('a request with name and folderId makes the folder with that ID as before', async () => {
    const reply = await create({ name: 'solo', folderId: 'wanted-id' });

    expect(reply.error).toBeUndefined();
    expect((global as any).Folder.create).toHaveBeenCalledWith({ name: 'solo', type: 'Actor', _id: 'wanted-id' }, { keepId: true });
  });

  test('a request with name and no path makes one folder as before', async () => {
    const reply = await create({ name: 'solo' });
    expect(reply.data).toEqual({ id: 'new-1', uuid: 'Folder.new-1', name: 'solo', type: 'Actor', parentFolder: null });
    expect((global as any).Folder.create).toHaveBeenCalledWith({ name: 'solo', type: 'Actor' }, {});
  });
});
