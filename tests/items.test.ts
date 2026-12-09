/**
 * The system-aware item and resource router (add-item, add-resource) with the
 * item-stacking and resource rules of the dnd5e adapter.
 */
import {
  gmUser,
  playerUser,
  makeSocket,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

const mockSearch = jest.fn();
jest.mock('../src/ts/utils/searchIndex', () => ({
  searchIndex: {
    isReady: true,
    build: jest.fn(),
    // As the real index does, `exclude` drops an entry.
    search: async (query: string, options: any) =>
      ((await mockSearch(query, options)) ?? []).filter((r: any) => !options?.exclude?.(r.entry)),
  },
}));

function getProp(obj: any, path: string): any {
  return path.split('.').reduce((n: any, k: string) => (n == null ? undefined : n[k]), obj);
}
function setProp(obj: any, path: string, value: any): boolean {
  const keys = path.split('.');
  const last = keys.pop() as string;
  let node = obj;
  for (const k of keys) {
    if (node[k] == null) node[k] = {};
    node = node[k];
  }
  node[last] = value;
  return true;
}
function hasProp(obj: any, path: string): boolean {
  return getProp(obj, path) !== undefined;
}


function setupGlobals() {
  (global as any).Hooks = { once: jest.fn(), on: jest.fn(), callAll: jest.fn() };
  (global as any).foundry = { utils: { getProperty: getProp, setProperty: setProp, hasProperty: hasProp } };
  (global as any).game = {
    system: { id: 'dnd5e', version: '4.0.0' },
    user: { ...gmUser },
    users: { get: jest.fn(), find: jest.fn(), filter: jest.fn(() => []) },
    actors: { find: jest.fn() },
    settings: { get: jest.fn(), set: jest.fn() },
  };
  (global as any).fromUuid = jest.fn();
}
setupGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router } = require('../src/ts/network/routers/items');
/* eslint-enable @typescript-eslint/no-var-requires */

function getHandler(actionType: string) {
  const route = router.routes.find((r: any) => r.actionType === actionType);
  if (!route) throw new Error(`Route not registered: ${actionType}`);
  return route.handler;
}


function makeActor(overrides: Record<string, any> = {}) {
  const items: any[] = [];
  (items as any).get = (id: string) => items.find(i => i.id === id);
  return {
    documentName: 'Actor',
    uuid: 'Actor.actor-1',
    name: 'Hero',
    system: { resources: {} },
    items,
    createEmbeddedDocuments: jest.fn(async (_type: string, arr: any[]) => {
      const created = arr.map((d: any, idx: number) => ({
        id: `new-${idx}`,
        uuid: `Actor.actor-1.Item.new-${idx}`,
        name: d.name,
        type: d.type,
        system: d.system,
      }));
      items.push(...created);
      return created;
    }),
    update: jest.fn(async () => {}),
    ...overrides,
  };
}

const PHYSICAL = ['weapon', 'equipment', 'consumable', 'tool', 'loot', 'container', 'backpack'];
function makeSourceItem(type = 'weapon', name = 'Longsword', quantity = 1) {
  // Only physical items carry system.quantity: spells/features never do.
  const system = PHYSICAL.includes(type) ? { quantity } : {};
  return {
    documentName: 'Item',
    uuid: 'Item.src',
    name,
    type,
    toObject: () => ({ _id: 'src', name, type, system }),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.system = { id: 'dnd5e', version: '4.0.0' };
  (global as any).game.user = { ...gmUser };
});

describe('add-item', () => {
  test('creates a new embedded item with the requested quantity (stripped _id)', async () => {
    const actor = makeActor();
    (global as any).game.actors.find = jest.fn(() => actor);
    (global as any).fromUuid = jest.fn(async (uuid: string) =>
      uuid.startsWith('Actor') ? actor : makeSourceItem('weapon', 'Longsword', 1));

    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorName: 'Hero', itemUuid: 'Item.src', quantity: 3 }, sock);

    expect(actor.createEmbeddedDocuments).toHaveBeenCalledTimes(1);
    const arr = actor.createEmbeddedDocuments.mock.calls[0][1];
    expect(arr[0]._id).toBeUndefined();
    expect(arr[0].system.quantity).toBe(3);
    const res = sock.last();
    expect(res.success).toBe(true);
    expect(res.created).toBe(true);
    expect(res.quantity).toBe(3);
  });

  test('stacks onto an identical existing item instead of creating a new one', async () => {
    const actor = makeActor();
    const existing = { id: 'e1', uuid: 'Actor.actor-1.Item.e1', name: 'Longsword', type: 'weapon', system: { quantity: 2 }, update: jest.fn(async () => {}) };
    actor.items.push(existing);
    (global as any).game.actors.find = jest.fn(() => actor);
    (global as any).fromUuid = jest.fn(async (uuid: string) =>
      uuid.startsWith('Actor') ? actor : makeSourceItem('weapon', 'Longsword', 1));

    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorUuid: 'Actor.actor-1', itemUuid: 'Item.src', quantity: 3 }, sock);

    expect(existing.update).toHaveBeenCalledWith({ 'system.quantity': 5 });
    expect(actor.createEmbeddedDocuments).not.toHaveBeenCalled();
    expect(sock.last().created).toBe(false);
    expect(sock.last().quantity).toBe(5);
  });

  test('never stacks a spell (unique type) and does not set a quantity', async () => {
    const actor = makeActor();
    actor.items.push({ id: 's1', name: 'Fireball', type: 'spell', system: {}, update: jest.fn() });
    (global as any).game.actors.find = jest.fn(() => actor);
    (global as any).fromUuid = jest.fn(async (uuid: string) =>
      uuid.startsWith('Actor') ? actor : makeSourceItem('spell', 'Fireball', 1));

    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorUuid: 'Actor.actor-1', itemUuid: 'Item.src' }, sock);

    expect(actor.createEmbeddedDocuments).toHaveBeenCalledTimes(1);
    const arr = actor.createEmbeddedDocuments.mock.calls[0][1];
    expect(arr[0].system.quantity).toBeUndefined();
    expect(sock.last().quantity).toBe(1);
  });

  test('resolves the source item by exact name via the search index', async () => {
    const actor = makeActor();
    (global as any).game.actors.find = jest.fn(() => actor);
    mockSearch.mockResolvedValue([{ entry: { uuid: 'Item.found', name: 'Gold Coin' } }]);
    (global as any).fromUuid = jest.fn(async (uuid: string) => {
      if (uuid.startsWith('Actor')) return actor;
      if (uuid === 'Item.found') return makeSourceItem('loot', 'Gold Coin', 1);
      return null;
    });

    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorUuid: 'Actor.actor-1', itemName: 'Gold Coin', quantity: 10 }, sock);

    expect(mockSearch).toHaveBeenCalledWith(
      'Gold Coin', expect.objectContaining({ limit: 20, filters: { documentType: 'Item' } }));
    expect(actor.createEmbeddedDocuments).toHaveBeenCalled();
    expect(sock.last().success).toBe(true);
  });

  test('a fuzzy near-match is never added silently', async () => {
    const actor = makeActor();
    (global as any).game.actors.find = jest.fn(() => actor);
    // The fuzzy index also surfaces the Greater variant. Adding the wrong item
    // silently is worse than failing: an inexact name errors with near misses.
    mockSearch.mockResolvedValue([
      { entry: { uuid: 'Item.greater', name: 'Potion of Greater Healing' } },
      { entry: { uuid: 'Item.superior', name: 'Potion of Superior Healing' } },
    ]);
    (global as any).fromUuid = jest.fn(async () => actor);

    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorUuid: 'Actor.actor-1', itemName: 'Potion of Healing' }, sock);

    expect(actor.createEmbeddedDocuments).not.toHaveBeenCalled();
    expect(sock.last().error).toMatch(/No item named exactly 'Potion of Healing'/);
    expect(sock.last().error).toMatch(/Potion of Greater Healing/);
  });

  test('an ambiguous exact name is reported rather than guessed', async () => {
    const actor = makeActor();
    (global as any).game.actors.find = jest.fn(() => actor);
    mockSearch.mockResolvedValue([
      { entry: { uuid: 'Item.a', name: 'Dagger' } },
      { entry: { uuid: 'Item.b', name: 'Dagger' } },
    ]);
    (global as any).fromUuid = jest.fn(async () => actor);

    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorUuid: 'Actor.actor-1', itemName: 'Dagger' }, sock);

    expect(actor.createEmbeddedDocuments).not.toHaveBeenCalled();
    expect(sock.last().error).toMatch(/ambiguous/);
    expect(sock.last().error).toMatch(/Item\.a/);
  });

  test('exact matching is case-insensitive', async () => {
    const actor = makeActor();
    (global as any).game.actors.find = jest.fn(() => actor);
    mockSearch.mockResolvedValue([{ entry: { uuid: 'Item.found', name: 'Gold Coin' } }]);
    (global as any).fromUuid = jest.fn(async (uuid: string) => {
      if (uuid.startsWith('Actor')) return actor;
      if (uuid === 'Item.found') return makeSourceItem('loot', 'Gold Coin', 1);
      return null;
    });

    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorUuid: 'Actor.actor-1', itemName: 'gold coin' }, sock);

    expect(sock.last().success).toBe(true);
  });

  test('falls back to system.quantity for a system without an adapter override', async () => {
    (global as any).game.system = { id: 'a5e', version: '1.0.0' };
    const actor = makeActor();
    (global as any).game.actors.find = jest.fn(() => actor);
    (global as any).fromUuid = jest.fn(async (uuid: string) =>
      uuid.startsWith('Actor') ? actor : makeSourceItem('loot', 'Rock', 1));

    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorUuid: 'Actor.actor-1', itemUuid: 'Item.src', quantity: 2 }, sock);

    const arr = actor.createEmbeddedDocuments.mock.calls[0][1];
    expect(arr[0].system.quantity).toBe(2);
  });

  test.each(['ten', true, '', Infinity, 0.5, 0, -2])('refuses the quantity %p', async quantity => {
    const actor = makeActor();
    (global as any).fromUuid = jest.fn(async (uuid: string) =>
      uuid.startsWith('Actor') ? actor : makeSourceItem('loot', 'Rock', 1));

    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorUuid: 'Actor.actor-1', itemUuid: 'Item.src', quantity }, sock);

    expect(sock.last().error).toBe('quantity must be a positive whole number');
    expect(actor.createEmbeddedDocuments).not.toHaveBeenCalled();
  });

  test.each([[undefined, 1], [null, 1], ['3', 3]])('the quantity %p adds %p', async (quantity, expected) => {
    const actor = makeActor();
    (global as any).fromUuid = jest.fn(async (uuid: string) =>
      uuid.startsWith('Actor') ? actor : makeSourceItem('loot', 'Rock', 1));

    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorUuid: 'Actor.actor-1', itemUuid: 'Item.src', quantity }, sock);

    expect(sock.last().quantity).toBe(expected);
  });

  test('refuses the uuid of an item on an actor as the target', async () => {
    const actor = makeActor();
    (global as any).fromUuid = jest.fn(async () => ({ documentName: 'Item', actor }));

    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorUuid: 'Actor.actor-1.Item.e1', itemUuid: 'Item.src' }, sock);

    expect(sock.last().error).toBe('Target must be an Actor, got Item');
    expect(actor.createEmbeddedDocuments).not.toHaveBeenCalled();
  });

  test('a token uuid resolves to the actor of the token', async () => {
    const actor = makeActor();
    (global as any).fromUuid = jest.fn(async (uuid: string) =>
      uuid.includes('Token') ? { documentName: 'Token', actor } : makeSourceItem('loot', 'Rock', 1));

    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorUuid: 'Scene.s.Token.t', itemUuid: 'Item.src' }, sock);

    expect(sock.last().actorUuid).toBe('Actor.actor-1');
  });

  test('errors when neither item identifier is provided', async () => {
    const actor = makeActor();
    (global as any).game.actors.find = jest.fn(() => actor);
    (global as any).fromUuid = jest.fn(async () => actor);

    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorUuid: 'Actor.actor-1' }, sock);

    expect(sock.last().success).toBeUndefined();
    expect(sock.last().error).toMatch(/itemUuid or itemName/);
  });

  test('an actor-owned copy does not make the source name ambiguous', async () => {
    const actor = makeActor();
    (global as any).game.actors.find = jest.fn(() => actor);
    // Adding by uuid first leaves the actor holding a copy under the same name.
    // The search index sees both, but only the world item is a valid source.
    mockSearch.mockResolvedValue([
      { entry: { uuid: 'Item.world-copy', name: 'Abacus' } },
      { entry: { uuid: 'Actor.actor-1.Item.embedded-copy', name: 'Abacus' } },
    ]);
    (global as any).fromUuid = jest.fn(async (uuid: string) => {
      if (uuid.startsWith('Actor.actor-1') && !uuid.includes('.Item.')) return actor;
      if (uuid === 'Item.world-copy') return makeSourceItem('loot', 'Abacus', 1);
      return null;
    });

    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorUuid: 'Actor.actor-1', itemName: 'Abacus' }, sock);

    expect(sock.last().error).toBeUndefined();
    expect(sock.last().success).toBe(true);
  });

  test('two world items sharing a name are still ambiguous', async () => {
    const actor = makeActor();
    (global as any).game.actors.find = jest.fn(() => actor);
    mockSearch.mockResolvedValue([
      { entry: { uuid: 'Item.a', name: 'Dagger' } },
      { entry: { uuid: 'Compendium.dnd5e.items.Item.b', name: 'Dagger' } },
    ]);
    (global as any).fromUuid = jest.fn(async () => actor);

    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorUuid: 'Actor.actor-1', itemName: 'Dagger' }, sock);

    expect(sock.last().error).toMatch(/ambiguous/);
  });
});

describe('add-item for a player-bound request', () => {
  const OBSERVER = 2;
  const OWNER = 3;
  const perm = (level: number) => jest.fn((_user: any, wanted: number) => level >= wanted);

  let actor: any;
  let docs: Record<string, any>;

  function worldItem(uuid: string, name: string, level: number, parent?: any) {
    return { ...makeSourceItem('weapon', name), uuid, parent, testUserPermission: perm(level) };
  }

  beforeEach(() => {
    actor = makeActor({ testUserPermission: perm(OWNER) });
    const hiddenActor = { documentName: 'Actor', uuid: 'Actor.hidden', name: 'Villain', testUserPermission: perm(0) };
    docs = {
      'Actor.actor-1': actor,
      'Item.visible': worldItem('Item.visible', 'Dagger', OBSERVER),
      'Item.hidden': worldItem('Item.hidden', 'Secret Blade', 0),
      // The item ownership grants OBSERVER, but the actor rights decide.
      'Actor.hidden.Item.i1': worldItem('Actor.hidden.Item.i1', 'Villain Sword', OBSERVER, hiddenActor),
      'Compendium.world.secret.Item.c1': { ...worldItem('Compendium.world.secret.Item.c1', 'Secret Blade', OBSERVER), pack: 'world.secret' },
      'Compendium.dnd5e.items.Item.c2': { ...worldItem('Compendium.dnd5e.items.Item.c2', 'Dagger', 0), pack: 'dnd5e.items' },
    };
    (global as any).fromUuid = jest.fn(async (uuid: string) => docs[uuid] ?? null);
    (global as any).game.users.get = jest.fn((id: string) => (id === 'player-id' ? { ...playerUser } : undefined));
    (global as any).game.packs = {
      get: jest.fn((id: string) => ({
        'world.secret': { collection: 'world.secret', getUserLevel: () => 0 },
        'dnd5e.items': { collection: 'dnd5e.items', getUserLevel: () => OBSERVER },
      } as Record<string, any>)[id]),
    };
  });

  afterEach(() => {
    (global as any).game.users.get = jest.fn();
    delete (global as any).game.packs;
  });

  test.each([
    ['a hidden world item', 'Item.hidden'],
    ['an item on a hidden actor', 'Actor.hidden.Item.i1'],
    ['an item in a hidden pack', 'Compendium.world.secret.Item.c1'],
  ])('refuses %s by UUID with the text for an unknown UUID', async (_label, itemUuid) => {
    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorUuid: 'Actor.actor-1', itemUuid, userId: 'player-id' }, sock);

    expect(sock.last().error).toBe(`Item not found: ${itemUuid}`);
    expect(actor.createEmbeddedDocuments).not.toHaveBeenCalled();
  });

  test('refuses a hidden item by name, and the error names no hidden item', async () => {
    mockSearch.mockResolvedValue([
      { entry: { uuid: 'Item.hidden', name: 'Secret Blade' } },
      { entry: { uuid: 'Compendium.world.secret.Item.c1', name: 'Secret Blade', pack: 'world.secret' } },
      { entry: { uuid: 'Actor.hidden.Item.i1', name: 'Villain Sword' } },
      { entry: { uuid: 'Item.visible', name: 'Dagger' } },
    ]);

    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorUuid: 'Actor.actor-1', itemName: 'Secret Blade', userId: 'player-id' }, sock);

    const error = sock.last().error;
    expect(error).toMatch(/No item named exactly 'Secret Blade'\. Closest matches: Dagger\./);
    expect(error).not.toMatch(/Villain|world\.secret|Item\.hidden/);
    expect(actor.createEmbeddedDocuments).not.toHaveBeenCalled();
  });

  test('a hidden copy of a name does not make the name ambiguous', async () => {
    mockSearch.mockResolvedValue([
      { entry: { uuid: 'Item.visible', name: 'Dagger' } },
      { entry: { uuid: 'Compendium.world.secret.Item.c1', name: 'Dagger', pack: 'world.secret' } },
    ]);

    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorUuid: 'Actor.actor-1', itemName: 'Dagger', userId: 'player-id' }, sock);

    expect(sock.last().error).toBeUndefined();
    expect(actor.createEmbeddedDocuments.mock.calls[0][1][0].name).toBe('Dagger');
  });

  test('the ambiguous error lists only visible items', async () => {
    mockSearch.mockResolvedValue([
      { entry: { uuid: 'Item.visible', name: 'Dagger' } },
      { entry: { uuid: 'Compendium.dnd5e.items.Item.c2', name: 'Dagger', pack: 'dnd5e.items' } },
      { entry: { uuid: 'Compendium.world.secret.Item.c1', name: 'Dagger', pack: 'world.secret' } },
    ]);

    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorUuid: 'Actor.actor-1', itemName: 'Dagger', userId: 'player-id' }, sock);

    const error = sock.last().error;
    expect(error).toMatch(/2 items share that name/);
    expect(error).not.toMatch(/world\.secret/);
  });

  test.each([
    ['a visible world item', 'Item.visible'],
    ['an item from a visible pack', 'Compendium.dnd5e.items.Item.c2'],
  ])('copies %s', async (_label, itemUuid) => {
    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorUuid: 'Actor.actor-1', itemUuid, userId: 'player-id' }, sock);

    expect(sock.last().error).toBeUndefined();
    expect(actor.createEmbeddedDocuments).toHaveBeenCalledTimes(1);
  });

  test.each(['add-item', 'add-resource'])('%s: an actor that the player cannot see gives the error of an absent actor', async action => {
    docs['Actor.villain'] = makeActor({ uuid: 'Actor.villain', name: 'Lord Varn', testUserPermission: perm(0) });
    const request = { requestId: '1', itemUuid: 'Item.visible', resourceName: 'Ki', amount: 1, userId: 'player-id' };

    const hidden = makeSocket();
    await getHandler(action)({ ...request, actorUuid: 'Actor.villain' }, hidden);
    const absent = makeSocket();
    await getHandler(action)({ ...request, actorUuid: 'Actor.absent' }, absent);

    expect(hidden.last().error).toBe('Actor not found: Actor.villain');
    expect(absent.last().error).toBe('Actor not found: Actor.absent');
  });

  test('an actor that the player sees but does not own gives the permission error', async () => {
    docs['Actor.npc'] = makeActor({ uuid: 'Actor.npc', name: 'Innkeeper', testUserPermission: perm(1) });

    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorUuid: 'Actor.npc', itemUuid: 'Item.visible', userId: 'player-id' }, sock);

    expect(sock.last().error).toBe("User 'PlayerOne' does not have permission to add items to 'Innkeeper'");
  });

  test('a request with no user may copy a hidden item', async () => {
    const sock = makeSocket();
    await getHandler('add-item')({ requestId: '1', actorUuid: 'Actor.actor-1', itemUuid: 'Item.hidden' }, sock);

    expect(sock.last().error).toBeUndefined();
    expect(actor.createEmbeddedDocuments).toHaveBeenCalledTimes(1);
  });
});

describe('add-resource', () => {
  test('increments a matching dnd5e resource pool (clamped to max)', async () => {
    const actor = makeActor({ system: { resources: { primary: { label: 'Ki', value: 2, max: 5 }, secondary: {}, tertiary: {} } } });
    (global as any).game.actors.find = jest.fn(() => actor);
    (global as any).fromUuid = jest.fn(async () => actor);

    const sock = makeSocket();
    await getHandler('add-resource')({ requestId: '1', actorUuid: 'Actor.actor-1', resourceName: 'ki', amount: 2 }, sock);

    expect(actor.update).toHaveBeenCalledWith({ 'system.resources.primary.value': 4 });
    expect(sock.last().resource).toEqual({ key: 'primary', label: 'Ki', value: 4, max: 5 });
  });

  test('claims a free slot for a new named resource', async () => {
    const actor = makeActor({ system: { resources: { primary: { label: 'Ki', value: 2, max: 5 }, secondary: { label: '' }, tertiary: {} } } });
    (global as any).game.actors.find = jest.fn(() => actor);
    (global as any).fromUuid = jest.fn(async () => actor);

    const sock = makeSocket();
    await getHandler('add-resource')({ requestId: '1', actorUuid: 'Actor.actor-1', resourceName: 'Rage', amount: 3 }, sock);

    expect(actor.update).toHaveBeenCalledWith({
      'system.resources.secondary.label': 'Rage',
      'system.resources.secondary.value': 3,
      'system.resources.secondary.max': 3,
    });
    expect(sock.last().resource.key).toBe('secondary');
  });

  test('reports unsupported for a system whose adapter has no resource support', async () => {
    (global as any).game.system = { id: 'a5e', version: '1.0.0' };
    const actor = makeActor();
    (global as any).game.actors.find = jest.fn(() => actor);
    (global as any).fromUuid = jest.fn(async () => actor);

    const sock = makeSocket();
    await getHandler('add-resource')({ requestId: '1', actorUuid: 'Actor.actor-1', resourceName: 'Foo', amount: 1 }, sock);

    expect(sock.last().success).toBeUndefined();
    expect(sock.last().error).toMatch(/does not support named resources/);
  });
});
