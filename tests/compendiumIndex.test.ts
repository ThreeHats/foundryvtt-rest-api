/**
 * System-aware compendium index: rebuild-compendium-index reads compendium
 * pack indexes of one document type (metadata via the systems adapter) into a
 * world setting keyed per type, and get-compendium-index serves them back
 * with index-side filters and pack-visibility scoping for claimed users.
 */
import {
  gmUser,
  mockUsers,
  makeSocket,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

const settingsStore: Record<string, any> = {};

(global as any).Hooks = {
  once: jest.fn((_event: string, cb: () => void) => cb()),
  on: jest.fn(),
  callAll: jest.fn(),
};
(global as any).game = {
  system: { id: 'dnd5e', version: '4.0.0' },
  version: '12.331',
  user: { ...gmUser },
  users: {
    get: jest.fn((id: string) => mockUsers.find(u => u.id === id)),
    find: jest.fn((fn: (u: any) => boolean) => mockUsers.find(fn)),
    filter: jest.fn((fn: (u: any) => boolean) => mockUsers.filter(fn)),
    contents: mockUsers,
  },
  settings: {
    get: jest.fn((scope: string, key: string) => settingsStore[`${scope}.${key}`]),
    set: jest.fn(async (scope: string, key: string, value: any) => {
      settingsStore[`${scope}.${key}`] = value;
    }),
  },
  packs: { contents: [] as any[] },
};

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: compendiumIndexRouter } = require('../src/ts/network/routers/compendiumIndex');
/* eslint-enable @typescript-eslint/no-var-requires */

function getHandler(actionType: string) {
  const route = compendiumIndexRouter.routes.find((r: any) => r.actionType === actionType);
  if (!route) throw new Error(`Route not registered: ${actionType}`);
  return route.handler;
}

const storedRoot = () => settingsStore['foundry-rest-api.compendiumIndex'];


/** Compendium pack mock whose getIndex returns the given entries. */
function makePack(collection: string, entries: any[], overrides: Record<string, any> = {}) {
  return {
    collection,
    documentName: 'Actor',
    metadata: { label: `Pack ${collection}`, type: 'Actor' },
    getIndex: jest.fn(async () => entries),
    getUserLevel: jest.fn(() => 3),
    ...overrides,
  };
}

function makeItemPack(collection: string, entries: any[]) {
  return makePack(collection, entries, {
    documentName: 'Item',
    metadata: { label: `Pack ${collection}`, type: 'Item' },
  });
}

const goblinEntry = {
  _id: 'gob1',
  name: 'Goblin',
  type: 'npc',
  img: 'goblin.png',
  system: {
    details: { cr: 0.25, type: { value: 'humanoid' } },
    traits: { size: 'sm' },
    resources: { legact: { max: 0 }, legres: { max: 0 } },
    attributes: { spellcasting: '' },
  },
};
const dragonEntry = {
  _id: 'drg1',
  name: 'Adult Red Dragon',
  type: 'npc',
  img: 'dragon.png',
  system: {
    details: { cr: 17, type: { value: 'dragon' } },
    traits: { size: 'huge' },
    resources: { legact: { max: 3 }, legres: { max: 3 } },
    attributes: { spellcasting: '' },
  },
};
const lichEntry = {
  _id: 'lch1',
  name: 'Lich',
  type: 'npc',
  img: 'lich.png',
  system: {
    details: { cr: 21, type: { value: 'undead' } },
    traits: { size: 'med' },
    resources: { legact: { max: 3 }, legres: { max: 4 } },
    attributes: { spellcasting: 'int' },
  },
};

const swordEntry = {
  _id: 'swd1',
  name: 'Longsword',
  type: 'weapon',
  img: 'sword.png',
  system: { rarity: 'common', level: null, attunement: '', price: { value: 15, denomination: 'gp' }, weight: { value: 3 } },
};
const relicEntry = {
  _id: 'hav1',
  name: 'Holy Avenger',
  type: 'weapon',
  img: 'relic.png',
  system: { rarity: 'legendary', level: null, attunement: 'required', price: { value: 165000 }, weight: { value: 6 } },
};
const scrollEntry = {
  _id: 'scr1',
  name: 'Scroll of Fireball',
  type: 'consumable',
  img: 'scroll.png',
  system: { rarity: 'uncommon', level: 3, attunement: '', price: { value: 150 }, weight: { value: 0 } },
};

beforeEach(() => {
  jest.clearAllMocks();
  for (const key of Object.keys(settingsStore)) delete settingsStore[key];
  (global as any).game.system = { id: 'dnd5e', version: '4.0.0' };
  (global as any).game.packs = {
    contents: [
      makePack('world.monsters', [goblinEntry, dragonEntry]),
      makePack('world.undead', [lichEntry]),
      makeItemPack('world.items', [swordEntry, relicEntry, scrollEntry]),
    ],
  };
});

async function rebuild(socket: any, extra: Record<string, any> = {}) {
  await getHandler('rebuild-compendium-index')({ requestId: 'rb1', ...extra }, socket);
  return socket.last();
}

describe('rebuild-compendium-index', () => {
  test('indexes all Actor packs by default with dnd5e metadata', async () => {
    const socket = makeSocket();
    const msg = await rebuild(socket);

    expect(msg.type).toBe('rebuild-compendium-index-result');
    expect(msg.error).toBeUndefined();
    expect(msg.documentType).toBe('Actor');
    expect(msg.entryCount).toBe(3);
    expect(msg.systemAware).toBe(true);
    expect(msg.systemId).toBe('dnd5e');
    expect(msg.sizeBytes).toBeGreaterThan(0);
    expect(msg.packsIndexed).toEqual([
      { id: 'world.monsters', label: 'Pack world.monsters', entries: 2 },
      { id: 'world.undead', label: 'Pack world.undead', entries: 1 },
    ]);

    const packs = (global as any).game.packs.contents;
    expect(packs[0].getIndex).toHaveBeenCalledWith({
      fields: expect.arrayContaining(['system.details.cr', 'system.resources.legact.max']),
    });
    // Item pack untouched by an Actor rebuild
    expect(packs[2].getIndex).not.toHaveBeenCalled();

    const stored = storedRoot().types.Actor;
    expect(stored.entries).toHaveLength(3);
    const dragon = stored.entries.find((e: any) => e.name === 'Adult Red Dragon');
    expect(dragon).toMatchObject({
      uuid: 'Compendium.world.monsters.Actor.drg1',
      pack: 'world.monsters',
      cr: 17,
      creatureType: 'dragon',
      size: 'huge',
      legendary: true,
      spellcasting: false,
    });
    const lich = stored.entries.find((e: any) => e.name === 'Lich');
    expect(lich).toMatchObject({ legendary: true, spellcasting: true });
    const goblin = stored.entries.find((e: any) => e.name === 'Goblin');
    expect(goblin).toMatchObject({ cr: 0.25, legendary: false, spellcasting: false });
  });

  test('indexes Item packs with dnd5e item metadata', async () => {
    const socket = makeSocket();
    const msg = await rebuild(socket, { documentType: 'Item' });

    expect(msg.error).toBeUndefined();
    expect(msg.documentType).toBe('Item');
    expect(msg.entryCount).toBe(3);
    expect(msg.systemAware).toBe(true);
    expect(msg.packsIndexed).toEqual([
      { id: 'world.items', label: 'Pack world.items', entries: 3 },
    ]);

    const packs = (global as any).game.packs.contents;
    expect(packs[2].getIndex).toHaveBeenCalledWith({
      fields: expect.arrayContaining(['system.rarity', 'system.price']),
    });
    // Actor packs untouched by an Item rebuild
    expect(packs[0].getIndex).not.toHaveBeenCalled();

    const stored = storedRoot().types.Item;
    const relic = stored.entries.find((e: any) => e.name === 'Holy Avenger');
    expect(relic).toMatchObject({
      uuid: 'Compendium.world.items.Item.hav1',
      pack: 'world.items',
      type: 'weapon',
      rarity: 'legendary',
      attunement: 'required',
      price: 165000,
      weight: 6,
    });
    const scroll = stored.entries.find((e: any) => e.name === 'Scroll of Fireball');
    expect(scroll).toMatchObject({ rarity: 'uncommon', spellLevel: 3, price: 150 });
  });

  test('a per-type rebuild keeps the other stored types', async () => {
    const socket = makeSocket();
    await rebuild(socket);
    await rebuild(socket, { documentType: 'Item' });

    expect(storedRoot().types.Actor.entries).toHaveLength(3);
    expect(storedRoot().types.Item.entries).toHaveLength(3);

    // Rebuilding actors again must not drop the Item index.
    await rebuild(socket);
    expect(storedRoot().types.Item.entries).toHaveLength(3);
  });

  test('two rebuilds at the same time keep both document types', async () => {
    // The stored root holds every type, so an unserialized pair of rebuilds drops
    // the first type. A real settings write lands one macrotask later.
    const store = (global as any).game.settings.set;
    (global as any).game.settings.set = jest.fn(async (scope: string, key: string, value: any) => {
      await new Promise(resolve => setTimeout(resolve, 5));
      settingsStore[`${scope}.${key}`] = value;
    });

    try {
      const socket = makeSocket();
      const handler = getHandler('rebuild-compendium-index');
      await Promise.all([
        handler({ requestId: 'c1' }, socket),
        handler({ requestId: 'c2', documentType: 'Item' }, socket),
      ]);

      expect(storedRoot().types.Actor.entries).toHaveLength(3);
      expect(storedRoot().types.Item.entries).toHaveLength(3);
    } finally {
      (global as any).game.settings.set = store;
    }
  });

  test('the size label reports the merged total, not only the new type', async () => {
    const socket = makeSocket();
    await rebuild(socket);
    await rebuild(socket, { documentType: 'Item' });

    // Both stored types count toward the 2 MB ceiling, so the label that a
    // rejection quotes must name the merged totals.
    const huge = Array.from({ length: 40000 }, (_unused, i) => ({ _id: `x${i}`, name: `Filler ${i}` }));
    (global as any).game.packs = { contents: [makePack('world.huge', huge)] };
    const msg = await rebuild(socket);

    expect(msg.error).toMatch(/entries in total: 40000 Actor, 3 Item/);
  });

  test('rejects an unknown documentType', async () => {
    const socket = makeSocket();
    const msg = await rebuild(socket, { documentType: 'Widget' });
    expect(msg.error).toMatch(/Unsupported documentType 'Widget'.*Actor, Item/);
  });

  test('limits to requested packs and errors on unknown packs', async () => {
    const socket = makeSocket();
    const msg = await rebuild(socket, { packs: ['world.undead'] });
    expect(msg.entryCount).toBe(1);
    expect(msg.packsIndexed).toHaveLength(1);

    const err = await rebuild(socket, { packs: ['world.nope'] });
    expect(err.error).toMatch(/Actor compendium pack\(s\) not found: world.nope/);
  });

  test('generic fallback (unknown system) indexes name/type only', async () => {
    (global as any).game.system = { id: 'mystery-system', version: '1.0.0' };
    const socket = makeSocket();
    const msg = await rebuild(socket);

    expect(msg.systemAware).toBe(false);
    expect(msg.entryCount).toBe(3);
    const stored = storedRoot().types.Actor;
    const dragon = stored.entries.find((e: any) => e.name === 'Adult Red Dragon');
    expect(dragon.cr).toBeUndefined();
    expect(dragon.legendary).toBeUndefined();
    expect(dragon).toMatchObject({ name: 'Adult Red Dragon', type: 'npc' });
    // getIndex called without a system field list
    expect((global as any).game.packs.contents[0].getIndex).toHaveBeenCalledWith();
  });

  test('a claimed non-GM user is rejected', async () => {
    const socket = makeSocket();
    const msg = await rebuild(socket, { userId: 'player-id' });
    expect(msg.error).toMatch(/must be a GM/);
    expect((global as any).game.settings.set).not.toHaveBeenCalled();
  });
});

describe('get-compendium-index', () => {
  test('errors when no index has been built for the document type', async () => {
    const socket = makeSocket();
    await getHandler('get-compendium-index')({ requestId: 'g0' }, socket);
    expect(socket.last().error).toMatch(/No Actor compendium index.*documentType 'Actor'/);

    // An Actor rebuild does not create the Item index.
    await rebuild(socket);
    await getHandler('get-compendium-index')({ requestId: 'g0b', documentType: 'Item' }, socket);
    expect(socket.last().error).toMatch(/No Item compendium index/);
  });

  test('returns the stored Actor index by default with metadata', async () => {
    const socket = makeSocket();
    await rebuild(socket);

    await getHandler('get-compendium-index')({ requestId: 'g1' }, socket);
    const msg = socket.last();
    expect(msg.type).toBe('get-compendium-index-result');
    expect(msg.documentType).toBe('Actor');
    expect(msg.total).toBe(3);
    expect(msg.returned).toBe(3);
    expect(msg.offset).toBe(0);
    expect(msg.truncated).toBe(false);
    expect(msg.systemId).toBe('dnd5e');
    expect(msg.builtAt).toBeGreaterThan(0);
  });

  test('applies cr/type/legendary/spellcasting/name/pack/limit filters', async () => {
    const socket = makeSocket();
    await rebuild(socket);
    const get = getHandler('get-compendium-index');

    await get({ requestId: 'g2', crMin: 15 }, socket);
    expect(socket.last().entries.map((e: any) => e.name).sort()).toEqual(['Adult Red Dragon', 'Lich']);

    await get({ requestId: 'g3', legendary: true, spellcasting: true }, socket);
    expect(socket.last().entries.map((e: any) => e.name)).toEqual(['Lich']);

    await get({ requestId: 'g4', creatureType: 'Humanoid' }, socket);
    expect(socket.last().entries.map((e: any) => e.name)).toEqual(['Goblin']);

    await get({ requestId: 'g5', name: 'dragon' }, socket);
    expect(socket.last().entries.map((e: any) => e.name)).toEqual(['Adult Red Dragon']);

    await get({ requestId: 'g6', pack: 'world.undead' }, socket);
    expect(socket.last().entries.map((e: any) => e.name)).toEqual(['Lich']);

    await get({ requestId: 'g7', crMin: 0, limit: 2 }, socket);
    expect(socket.last().total).toBe(3);
    expect(socket.last().returned).toBe(2);
  });

  test('pages with offset and sets truncated only when entries follow', async () => {
    const socket = makeSocket();
    await rebuild(socket);
    const get = getHandler('get-compendium-index');

    await get({ requestId: 'p1', limit: 2 }, socket);
    const page1 = socket.last();
    expect(page1).toMatchObject({ total: 3, offset: 0, limit: 2, returned: 2, truncated: true });

    await get({ requestId: 'p2', limit: 2, offset: 2 }, socket);
    const page2 = socket.last();
    expect(page2).toMatchObject({ total: 3, offset: 2, limit: 2, returned: 1, truncated: false });
    expect(page2.entries.map((e: any) => e.uuid)).not.toContain(page1.entries[0].uuid);
    expect(page2.entries.map((e: any) => e.uuid)).not.toContain(page1.entries[1].uuid);

    await get({ requestId: 'p3', limit: 1, offset: '1' }, socket);
    expect(socket.last()).toMatchObject({ offset: 1, returned: 1, truncated: true });
    expect(socket.last().entries[0].uuid).toBe(page1.entries[1].uuid);

    await get({ requestId: 'p4', offset: 10 }, socket);
    expect(socket.last()).toMatchObject({ total: 3, offset: 10, returned: 0, truncated: false });
  });

  test.each([-1, 1.5, 'abc', true])('refuses offset %p', async (offset) => {
    const socket = makeSocket();
    await rebuild(socket);
    await getHandler('get-compendium-index')({ requestId: 'p5', offset }, socket);
    expect(socket.last().error).toMatch(/'offset' must be a non-negative integer/);
  });

  test('applies item filters to the Item index', async () => {
    const socket = makeSocket();
    await rebuild(socket, { documentType: 'Item' });
    const get = getHandler('get-compendium-index');

    await get({ requestId: 'g8', documentType: 'Item' }, socket);
    expect(socket.last().documentType).toBe('Item');
    expect(socket.last().total).toBe(3);

    await get({ requestId: 'g9', documentType: 'Item', itemType: 'weapon' }, socket);
    expect(socket.last().entries.map((e: any) => e.name).sort()).toEqual(['Holy Avenger', 'Longsword']);

    await get({ requestId: 'g10', documentType: 'Item', rarity: 'Legendary' }, socket);
    expect(socket.last().entries.map((e: any) => e.name)).toEqual(['Holy Avenger']);

    await get({ requestId: 'g11', documentType: 'Item', spellLevel: 3 }, socket);
    expect(socket.last().entries.map((e: any) => e.name)).toEqual(['Scroll of Fireball']);

    await get({ requestId: 'g12', documentType: 'Item', requiresAttunement: true }, socket);
    expect(socket.last().entries.map((e: any) => e.name)).toEqual(['Holy Avenger']);

    await get({ requestId: 'g13', documentType: 'Item', priceMax: 200 }, socket);
    expect(socket.last().entries.map((e: any) => e.name).sort()).toEqual(['Longsword', 'Scroll of Fireball']);

    await get({ requestId: 'g14', documentType: 'Item', weightMax: 1 }, socket);
    expect(socket.last().entries.map((e: any) => e.name)).toEqual(['Scroll of Fireball']);
  });

  test('claimed users only see entries from packs they can observe', async () => {
    const socket = makeSocket();
    await rebuild(socket);

    // Player can observe world.monsters but not world.undead
    const packs = (global as any).game.packs.contents;
    packs[0].getUserLevel = jest.fn((u: any) => (u.id === 'player-id' ? 2 : 3));
    packs[1].getUserLevel = jest.fn((u: any) => (u.id === 'player-id' ? 0 : 3));

    await getHandler('get-compendium-index')({ requestId: 'g15', userId: 'player-id' }, socket);
    const msg = socket.last();
    expect(msg.entries.map((e: any) => e.name).sort()).toEqual(['Adult Red Dragon', 'Goblin']);

    await getHandler('get-compendium-index')({ requestId: 'g16', userId: 'gm-id' }, socket);
    expect(socket.last().entries).toHaveLength(3);
  });
});

describe('a pack whose index cannot be read', () => {
  test('the rebuild reply names the pack and the error, and indexes the other packs', async () => {
    const good = makePack('dnd5e.monsters', [goblinEntry]);
    const bad = makePack('broken.pack', [], { getIndex: jest.fn(async () => { throw new Error('database is closed'); }) });
    (global as any).game.packs = { contents: [bad, good] };
    const socket = makeSocket();

    await getHandler('rebuild-compendium-index')({ requestId: 'r1', documentType: 'Actor' }, socket);

    const msg = socket.last();
    expect(msg.error).toBeUndefined();
    expect(msg.failedPacks).toEqual([{ id: 'broken.pack', error: 'database is closed' }]);
    expect(msg.packsIndexed.map((p: any) => p.id)).toEqual(['dnd5e.monsters']);
    expect(msg.entryCount).toBe(1);
  });

  test('a rebuild with no failure gives an empty list', async () => {
    (global as any).game.packs = { contents: [makePack('dnd5e.monsters', [goblinEntry])] };
    const socket = makeSocket();

    await getHandler('rebuild-compendium-index')({ requestId: 'r1', documentType: 'Actor' }, socket);

    expect(socket.last().failedPacks).toEqual([]);
  });
});
