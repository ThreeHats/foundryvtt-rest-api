/** Unified system-aware document filtering: filter-documents. */
import {
  gmUser,
  getHandler,
  makeSocket,
  permFor,
  setupFoundryGlobals,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: filterRouter } = require('../src/ts/network/routers/filter');
/* eslint-enable @typescript-eslint/no-var-requires */

function makeDndActor(overrides: Record<string, any> = {}) {
  return {
    id: 'npc-1',
    uuid: 'Actor.npc-1',
    name: 'Skeleton',
    type: 'npc',
    img: 'icons/skeleton.png',
    prototypeToken: { disposition: -1 },
    system: {
      details: { cr: 0.25, type: { value: 'undead' } },
      traits: { size: 'med' },
      attributes: { hp: { value: 13, max: 13 }, ac: { value: 13 } },
      abilities: { str: { value: 10 }, dex: { value: 14 }, con: { value: 15 } },
    },
    testUserPermission: permFor({ 'gm-id': 3 }),
    ...overrides,
  };
}

function makeDndItem(overrides: Record<string, any> = {}) {
  return {
    id: 'item-1',
    uuid: 'Item.item-1',
    name: 'Longsword',
    type: 'weapon',
    img: 'icons/sword.png',
    system: {
      rarity: 'common',
      price: { value: 15, denomination: 'gp' },
      weight: { value: 3 },
      attunement: '',
    },
    testUserPermission: permFor({ 'gm-id': 3 }),
    ...overrides,
  };
}

function setWorldActors(actors: any[]) {
  (global as any).game.actors = {
    get: jest.fn((id: string) => actors.find(a => a.id === id)),
    find: jest.fn((fn: (a: any) => boolean) => actors.find(fn)),
    filter: jest.fn((fn: (a: any) => boolean) => actors.filter(fn)),
    contents: actors,
  };
}

function setWorldItems(items: any[]) {
  (global as any).game.items = {
    get: jest.fn((id: string) => items.find(i => i.id === id)),
    contents: items,
  };
}

/** Install a stored compendium index root ({ types: {...} }) behind game.settings. */
function setStoredIndex(types: Record<string, any> | null) {
  (global as any).game.settings = {
    get: jest.fn((_scope: string, key: string) =>
      key === 'compendiumIndex' && types ? { types } : undefined
    ),
    set: jest.fn(),
  };
}

const handler = () => getHandler(filterRouter, 'filter-documents');

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.user = { ...gmUser };
  (global as any).game.system = { id: 'dnd5e', version: '4.0.0' };
  (global as any).game.packs = { contents: [] };
  setWorldActors([]);
  setWorldItems([]);
  setStoredIndex(null);
});

describe('filter router', () => {
  test('registers only the unified filter-documents route', () => {
    const registered = filterRouter.routes.map((r: any) => r.actionType);
    expect(registered).toContain('filter-documents');
    expect(registered).not.toContain('filter-actors');
    expect(registered).not.toContain('filter-items');
  });

  describe('request validation', () => {
    test('requires documentType', async () => {
      const socket = makeSocket();
      await handler()({ requestId: 'r1' }, socket);
      expect(socket.last().error).toMatch(/'documentType' is required.*Actor, Item/);
    });

    test('rejects an unknown documentType with the supported list', async () => {
      const socket = makeSocket();
      await handler()({ requestId: 'r1', documentType: 'Widget' }, socket);
      expect(socket.last().error).toMatch(/Unsupported documentType 'Widget'.*Actor, Item/);
    });

    test('accepts a lowercase documentType', async () => {
      setWorldActors([makeDndActor()]);
      const socket = makeSocket();
      await handler()({ requestId: 'r1', documentType: 'actor' }, socket);
      const msg = socket.last();
      expect(msg.error).toBeUndefined();
      expect(msg.documentType).toBe('Actor');
      expect(msg.total).toBe(1);
    });

    test("rejects the 'actors' scope for Actor documents", async () => {
      const socket = makeSocket();
      await handler()({ requestId: 'r1', documentType: 'Actor', scope: 'actors' }, socket);
      expect(socket.last().error).toMatch(/Invalid scope 'actors' for documentType Actor/);
    });

    test('rejects an invalid scope', async () => {
      const socket = makeSocket();
      await handler()({ requestId: 'r1', documentType: 'Item', scope: 'everywhere' }, socket);
      expect(socket.last().error).toMatch(/Invalid scope 'everywhere'/);
    });

    test('rejects an unknown criteria key with the supported set', async () => {
      const socket = makeSocket();
      await handler()(
        { requestId: 'r1', documentType: 'Actor', criteria: { bogusField: 42 } },
        socket
      );
      expect(socket.last().error).toMatch(/Unknown actor criteria key 'bogusField'.*Supported: name, actorType, crMin/);
    });

    test('rejects a non-object criteria value', async () => {
      const socket = makeSocket();
      await handler()({ requestId: 'r1', documentType: 'Actor', criteria: 'crMin' }, socket);
      expect(socket.last().error).toMatch(/'criteria' must be an object/);
    });

    test('ignores relay-injected protocol keys at the top level', async () => {
      setWorldActors([makeDndActor()]);
      const socket = makeSocket();
      await handler()(
        { requestId: 'r1', documentType: 'Actor', clientId: 'client-1', _scopes: ['entity:read'], data: {} },
        socket
      );
      const msg = socket.last();
      expect(msg.error).toBeUndefined();
      expect(msg.total).toBe(1);
    });
  });

  describe('Actor world scope', () => {
    test('filters by CR range', async () => {
      const weak = makeDndActor();
      const strong = makeDndActor({
        id: 'npc-2', uuid: 'Actor.npc-2', name: 'Dragon',
        system: {
          ...makeDndActor().system,
          details: { cr: 17, type: { value: 'dragon' } },
        },
      });
      setWorldActors([weak, strong]);
      const socket = makeSocket();

      await handler()({ requestId: 'r1', documentType: 'Actor', criteria: { crMin: 10 } }, socket);

      const msg = socket.last();
      expect(msg.type).toBe('filter-documents-result');
      expect(msg.documentType).toBe('Actor');
      expect(msg.scope).toBe('world');
      expect(msg.total).toBe(1);
      expect(msg.results[0]).toMatchObject({ id: 'npc-2', name: 'Dragon', cr: 17 });
    });

    test('filters by creatureType, size, and disposition name', async () => {
      const skeleton = makeDndActor();
      const knight = makeDndActor({
        id: 'npc-2', name: 'Knight', prototypeToken: { disposition: 1 },
        system: {
          ...makeDndActor().system,
          details: { cr: 3, type: { value: 'humanoid' } },
        },
      });
      setWorldActors([skeleton, knight]);
      const socket = makeSocket();

      await handler()({ requestId: 'r1', documentType: 'Actor', criteria: { creatureType: 'Undead' } }, socket);
      expect(socket.last().results.map((r: any) => r.id)).toEqual(['npc-1']);

      await handler()({ requestId: 'r2', documentType: 'Actor', criteria: { size: 'med' } }, socket);
      expect(socket.last().total).toBe(2);

      await handler()({ requestId: 'r3', documentType: 'Actor', criteria: { disposition: 'friendly' } }, socket);
      expect(socket.last().results.map((r: any) => r.id)).toEqual(['npc-2']);
    });

    test('filters by hp/ac ranges and ability comparisons', async () => {
      const skeleton = makeDndActor();
      const brute = makeDndActor({
        id: 'npc-2', name: 'Brute',
        system: {
          details: { cr: 2, type: { value: 'humanoid' } },
          traits: { size: 'lg' },
          attributes: { hp: { value: 45, max: 45 }, ac: { value: 16 } },
          abilities: { str: { value: 18 }, dex: { value: 8 }, con: { value: 16 } },
        },
      });
      setWorldActors([skeleton, brute]);
      const socket = makeSocket();

      await handler()({ requestId: 'r1', documentType: 'Actor', criteria: { hpMin: 20, acMin: 14 } }, socket);
      expect(socket.last().results.map((r: any) => r.id)).toEqual(['npc-2']);

      await handler()(
        { requestId: 'r2', documentType: 'Actor', criteria: { abilities: [{ ability: 'str', operator: '>=', value: 16 }] } },
        socket
      );
      expect(socket.last().results.map((r: any) => r.id)).toEqual(['npc-2']);

      await handler()(
        { requestId: 'r3', documentType: 'Actor', criteria: { abilities: [{ ability: 'dex', op: 'lte', value: 10 }] } },
        socket
      );
      expect(socket.last().results.map((r: any) => r.id)).toEqual(['npc-2']);
    });

    test('generic name/actorType criteria work alongside system criteria', async () => {
      const skeleton = makeDndActor();
      const pc = makeDndActor({ id: 'pc-1', name: 'Skelly Fan', type: 'character' });
      setWorldActors([skeleton, pc]);
      const socket = makeSocket();

      await handler()(
        { requestId: 'r1', documentType: 'Actor', criteria: { name: 'skel', actorType: 'npc' } },
        socket
      );
      expect(socket.last().results.map((r: any) => r.id)).toEqual(['npc-1']);
    });

    test('respects the limit param and reports total', async () => {
      const actors = Array.from({ length: 5 }, (_, i) =>
        makeDndActor({ id: `npc-${i}`, uuid: `Actor.npc-${i}`, name: `Skeleton ${i}` })
      );
      setWorldActors(actors);
      const socket = makeSocket();

      await handler()({ requestId: 'r1', documentType: 'Actor', limit: 2 }, socket);
      const msg = socket.last();
      expect(msg.total).toBe(5);
      expect(msg.returned).toBe(2);
      expect(msg.offset).toBe(0);
      expect(msg.truncated).toBe(true);
      expect(msg.results).toHaveLength(2);
    });

    test('pages world results with offset', async () => {
      const actors = Array.from({ length: 5 }, (_, i) =>
        makeDndActor({ id: `npc-${i}`, uuid: `Actor.npc-${i}`, name: `Skeleton ${i}` })
      );
      setWorldActors(actors);
      const socket = makeSocket();

      await handler()({ requestId: 'r1', documentType: 'Actor', limit: 2, offset: 2 }, socket);
      expect(socket.last()).toMatchObject({ total: 5, offset: 2, limit: 2, returned: 2, truncated: true });
      expect(socket.last().results.map((r: any) => r.id)).toEqual(['npc-2', 'npc-3']);

      await handler()({ requestId: 'r2', documentType: 'Actor', limit: 2, offset: 4 }, socket);
      expect(socket.last()).toMatchObject({ total: 5, offset: 4, returned: 1, truncated: false });
      expect(socket.last().results.map((r: any) => r.id)).toEqual(['npc-4']);
    });

    test.each([-1, 2.5, 'two'])('refuses offset %p', async (offset) => {
      setWorldActors([makeDndActor()]);
      const socket = makeSocket();

      await handler()({ requestId: 'r1', documentType: 'Actor', offset }, socket);
      expect(socket.last().error).toMatch(/'offset' must be a non-negative integer/);
    });

    test('caps an oversized limit at 1000 (shared resolveLimit)', async () => {
      setWorldActors([makeDndActor()]);
      const socket = makeSocket();

      await handler()({ requestId: 'r1', documentType: 'Actor', limit: 5000 }, socket);
      const msg = socket.last();
      expect(msg.error).toBeUndefined();
      expect(msg.limit).toBe(1000);
    });

    test('claimed user only sees actors they can observe', async () => {
      const visible = makeDndActor({ testUserPermission: permFor({ 'player-id': 2 }) });
      const hidden = makeDndActor({ id: 'npc-2', name: 'Hidden', testUserPermission: permFor({}) });
      setWorldActors([visible, hidden]);
      const socket = makeSocket();

      await handler()({ requestId: 'r1', documentType: 'Actor', userId: 'player-id' }, socket);
      expect(socket.last().results.map((r: any) => r.id)).toEqual(['npc-1']);
    });

    test('errors on unsupported system when system criteria are used', async () => {
      (global as any).game.system = { id: 'pf2e', version: '6.0.0' };
      setWorldActors([makeDndActor()]);
      const socket = makeSocket();

      await handler()({ requestId: 'r1', documentType: 'Actor', criteria: { crMin: 1 } }, socket);
      expect(socket.last().error).toMatch(/not supported for system 'pf2e'/);

      // Generic criteria still work without an adapter
      await handler()({ requestId: 'r2', documentType: 'Actor', criteria: { name: 'skel' } }, socket);
      expect(socket.last().error).toBeUndefined();
      expect(socket.last().total).toBe(1);
    });
  });

  describe('Item world scopes', () => {
    test('filters by itemType, rarity, and price/weight caps', async () => {
      const sword = makeDndItem();
      const relic = makeDndItem({
        id: 'item-2', name: 'Holy Avenger', type: 'weapon',
        system: {
          rarity: 'legendary',
          price: { value: 165000, denomination: 'gp' },
          weight: { value: 6 },
          attunement: 'required',
        },
      });
      const scroll = makeDndItem({
        id: 'item-3', name: 'Scroll of Fireball', type: 'consumable',
        system: { rarity: 'uncommon', price: { value: 150 }, weight: { value: 0 }, attunement: '' },
      });
      setWorldItems([sword, relic, scroll]);
      const socket = makeSocket();

      await handler()({ requestId: 'r1', documentType: 'Item', criteria: { itemType: 'weapon' } }, socket);
      expect(socket.last().results.map((r: any) => r.id)).toEqual(['item-1', 'item-2']);

      await handler()({ requestId: 'r2', documentType: 'Item', criteria: { rarity: 'Legendary' } }, socket);
      expect(socket.last().results.map((r: any) => r.id)).toEqual(['item-2']);

      await handler()({ requestId: 'r3', documentType: 'Item', criteria: { priceMax: 200 } }, socket);
      expect(socket.last().results.map((r: any) => r.id)).toEqual(['item-1', 'item-3']);

      await handler()({ requestId: 'r4', documentType: 'Item', criteria: { weightMax: 1 } }, socket);
      expect(socket.last().results.map((r: any) => r.id)).toEqual(['item-3']);
    });

    test('filters by requiresAttunement (string and legacy numeric forms)', async () => {
      const plain = makeDndItem();
      const attuneStr = makeDndItem({ id: 'item-2', name: 'Ring', system: { attunement: 'required' } });
      const attuneNum = makeDndItem({ id: 'item-3', name: 'Old Amulet', system: { attunement: 1 } });
      setWorldItems([plain, attuneStr, attuneNum]);
      const socket = makeSocket();

      await handler()({ requestId: 'r1', documentType: 'Item', criteria: { requiresAttunement: true } }, socket);
      expect(socket.last().results.map((r: any) => r.id)).toEqual(['item-2', 'item-3']);

      await handler()({ requestId: 'r2', documentType: 'Item', criteria: { requiresAttunement: false } }, socket);
      expect(socket.last().results.map((r: any) => r.id)).toEqual(['item-1']);
    });

    test('filters spells by spellLevel', async () => {
      const fireball = makeDndItem({ id: 'spell-1', name: 'Fireball', type: 'spell', system: { level: 3 } });
      const wish = makeDndItem({ id: 'spell-2', name: 'Wish', type: 'spell', system: { level: 9 } });
      const sword = makeDndItem();
      setWorldItems([fireball, wish, sword]);
      const socket = makeSocket();

      await handler()({ requestId: 'r1', documentType: 'Item', criteria: { spellLevel: 3 } }, socket);
      expect(socket.last().results.map((r: any) => r.id)).toEqual(['spell-1']);
    });

    test("scope narrows to world, actors, or all", async () => {
      const worldItem = makeDndItem({ id: 'w1', uuid: 'Item.w1', name: 'Shop Longsword' });
      const hero: any = {
        id: 'a1', uuid: 'Actor.a1', name: 'Hero', documentName: 'Actor',
        testUserPermission: permFor({ 'gm-id': 3, 'player-id': 3 }),
      };
      const carried = makeDndItem({ id: 'c1', uuid: 'Actor.a1.Item.c1', name: 'Carried Longsword' });
      (carried as any).parent = hero;
      hero.items = { contents: [carried] };

      setWorldItems([worldItem]);
      setWorldActors([hero]);

      // Default is the world directory only.
      const s1 = makeSocket();
      await handler()({ requestId: 'r1', documentType: 'Item', criteria: { itemType: 'weapon' } }, s1);
      expect(s1.last().scope).toBe('world');
      expect(s1.last().results.map((r: any) => r.name)).toEqual(['Shop Longsword']);

      // Actor-owned items report where they live.
      const s2 = makeSocket();
      await handler()({ requestId: 'r2', documentType: 'Item', scope: 'actors', criteria: { itemType: 'weapon' } }, s2);
      expect(s2.last().results.map((r: any) => r.name)).toEqual(['Carried Longsword']);
      expect(s2.last().results[0]).toMatchObject({ actorUuid: 'Actor.a1', actorName: 'Hero' });

      // "all" searches the world directory plus every actor's inventory.
      const s3 = makeSocket();
      await handler()({ requestId: 'r3', documentType: 'Item', scope: 'all', criteria: { itemType: 'weapon' } }, s3);
      expect(s3.last().results).toHaveLength(2);
    });

    test('errors on unsupported system when system criteria are used', async () => {
      (global as any).game.system = { id: 'pf2e', version: '6.0.0' };
      setWorldItems([makeDndItem()]);
      const socket = makeSocket();

      await handler()({ requestId: 'r1', documentType: 'Item', criteria: { rarity: 'common' } }, socket);
      expect(socket.last().error).toMatch(/not supported for system 'pf2e'/);
    });
  });

  describe('compendium scope', () => {
    const actorEntries = [
      { uuid: 'Compendium.world.monsters.Actor.gob1', id: 'gob1', name: 'Goblin', type: 'npc', img: null, pack: 'world.monsters', cr: 0.25, creatureType: 'humanoid', size: 'sm', legendary: false, spellcasting: false },
      { uuid: 'Compendium.world.monsters.Actor.drg1', id: 'drg1', name: 'Adult Red Dragon', type: 'npc', img: null, pack: 'world.monsters', cr: 17, creatureType: 'dragon', size: 'huge', legendary: true, spellcasting: false },
      { uuid: 'Compendium.world.undead.Actor.lch1', id: 'lch1', name: 'Lich', type: 'npc', img: null, pack: 'world.undead', cr: 21, creatureType: 'undead', size: 'med', legendary: true, spellcasting: true },
    ];
    const itemEntries = [
      { uuid: 'Compendium.world.items.Item.swd1', id: 'swd1', name: 'Longsword', type: 'weapon', img: null, pack: 'world.items', rarity: 'common', spellLevel: null, attunement: '', price: 15, weight: 3 },
      { uuid: 'Compendium.world.items.Item.hav1', id: 'hav1', name: 'Holy Avenger', type: 'weapon', img: null, pack: 'world.items', rarity: 'legendary', spellLevel: null, attunement: 'required', price: 165000, weight: 6 },
    ];
    const actorIndex = { builtAt: 1700000000000, systemId: 'dnd5e', systemAware: true, packs: [], entries: actorEntries };
    const itemIndex = { builtAt: 1700000000001, systemId: 'dnd5e', systemAware: true, packs: [], entries: itemEntries };

    test('errors when no index exists for the document type', async () => {
      const socket = makeSocket();
      await handler()({ requestId: 'r1', documentType: 'Actor', scope: 'compendium' }, socket);
      expect(socket.last().error).toMatch(/No Actor compendium index.*documentType 'Actor'/);
    });

    test('filters indexed actors with the same criteria names as world scope', async () => {
      setStoredIndex({ Actor: actorIndex });
      const socket = makeSocket();

      await handler()(
        { requestId: 'r1', documentType: 'Actor', scope: 'compendium', criteria: { crMin: 15, creatureType: 'dragon' } },
        socket
      );
      const msg = socket.last();
      expect(msg.error).toBeUndefined();
      expect(msg.scope).toBe('compendium');
      expect(msg.builtAt).toBe(actorIndex.builtAt);
      expect(msg.results.map((e: any) => e.name)).toEqual(['Adult Red Dragon']);
      expect(msg.results[0].pack).toBe('world.monsters');
    });

    test('filters indexed items, including requiresAttunement', async () => {
      setStoredIndex({ Actor: actorIndex, Item: itemIndex });
      const socket = makeSocket();

      await handler()(
        { requestId: 'r1', documentType: 'Item', scope: 'compendium', criteria: { rarity: 'legendary', requiresAttunement: true } },
        socket
      );
      expect(socket.last().results.map((e: any) => e.name)).toEqual(['Holy Avenger']);
    });

    test('pages indexed entries with offset', async () => {
      setStoredIndex({ Actor: actorIndex });
      const socket = makeSocket();

      await handler()({ requestId: 'r1', documentType: 'Actor', scope: 'compendium', limit: 2 }, socket);
      expect(socket.last()).toMatchObject({ total: 3, offset: 0, limit: 2, returned: 2, truncated: true });

      await handler()({ requestId: 'r2', documentType: 'Actor', scope: 'compendium', limit: 2, offset: 2 }, socket);
      expect(socket.last()).toMatchObject({ total: 3, offset: 2, returned: 1, truncated: false });
      expect(socket.last().results.map((e: any) => e.name)).toEqual(['Lich']);

      await handler()({ requestId: 'r3', documentType: 'Actor', scope: 'compendium', offset: -2 }, socket);
      expect(socket.last().error).toMatch(/'offset' must be a non-negative integer/);
    });

    test('rejects live-world criteria the index does not store', async () => {
      setStoredIndex({ Actor: actorIndex });
      const socket = makeSocket();

      await handler()(
        { requestId: 'r1', documentType: 'Actor', scope: 'compendium', criteria: { hpMin: 10 } },
        socket
      );
      expect(socket.last().error).toMatch(/Unknown actor criteria key 'hpMin' in the compendium scope.*Supported: name, actorType, crMin, crMax, creatureType, size/);
    });

    test('claimed users only see entries from packs they can observe', async () => {
      setStoredIndex({ Actor: actorIndex });
      (global as any).game.packs = {
        contents: [
          { collection: 'world.monsters', getUserLevel: jest.fn((u: any) => (u.id === 'player-id' ? 2 : 3)) },
          { collection: 'world.undead', getUserLevel: jest.fn((u: any) => (u.id === 'player-id' ? 0 : 3)) },
        ],
      };
      const socket = makeSocket();

      await handler()(
        { requestId: 'r1', documentType: 'Actor', scope: 'compendium', userId: 'player-id' },
        socket
      );
      expect(socket.last().results.map((e: any) => e.name).sort()).toEqual(['Adult Red Dragon', 'Goblin']);
    });
  });
});

describe('filter-documents criteria faults', () => {
  const run = async (data: any, system = 'dnd5e') => {
    (global as any).game.system = { id: system, version: '4.0.0' };
    (global as any).game.user = { ...gmUser };
    setWorldActors([makeDndActor(), makeDndActor({ id: 'npc-2', uuid: 'Actor.npc-2', name: 'Lich' })]);
    setWorldItems([makeDndItem()]);
    const socket = makeSocket();
    await getHandler(filterRouter, 'filter-documents')({ requestId: 'r1', ...data }, socket);
    return socket.last();
  };

  test('the text for a system with no adapter names limit as a top-level parameter, not as a criterion', async () => {
    const msg = await run({ documentType: 'Actor', criteria: { crMin: 1 } }, 'pf2e');

    expect(msg.error).toBe(
      "Advanced actor filtering is not supported for system 'pf2e'. " +
      "Only the generic 'name' and 'actorType' criteria and the top-level 'limit' parameter are available. " +
      '(Unsupported criteria: crMin)'
    );
  });

  test.each(['crMin', 'crMax', 'hpMin', 'hpMax', 'acMin', 'acMax'])(
    'an actor criterion %s that is not a number is refused, not ignored', async (key) => {
      const msg = await run({ documentType: 'Actor', criteria: { [key]: 'five' } });

      expect(msg.error).toBe(`Criteria '${key}' must be a number, got 'five'`);
      expect(msg.results).toBeUndefined();
    });

  test.each(['priceMax', 'weightMax', 'spellLevel'])(
    'an item criterion %s that is not a number is refused, not ignored', async (key) => {
      const msg = await run({ documentType: 'Item', criteria: { [key]: true } });

      expect(msg.error).toBe(`Criteria '${key}' must be a number, got 'true'`);
    });

  test('a numeric string is still a number', async () => {
    const msg = await run({ documentType: 'Actor', criteria: { crMax: '1', hpMin: '10' } });

    expect(msg.error).toBeUndefined();
    expect(msg.total).toBe(2);
  });
});
