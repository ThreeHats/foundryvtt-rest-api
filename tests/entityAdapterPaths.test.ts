/**
 * Pins the entity router's kill / give / remove handlers to the system
 * adapter: a custom adapter with non-dnd5e hp and quantity locations must
 * drive every read and write, and the no-quantity-path guard must keep
 * spells from stacking or part-removing.
 */
import {
  getHandler,
  makeSocket,
  setupFoundryGlobals,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

jest.mock('../src/ts/utils/serialization', () => ({
  deepSerializeEntity: jest.fn((entity: any) => ({ ...entity })),
}));

jest.mock('../src/ts/utils/searchIndex', () => ({
  searchIndex: { isReady: true, build: jest.fn(), search: jest.fn() },
}));

// A stand-in adapter with hp and quantity in custom places, registered under the
// 'dnd5e' key: the custom paths prove the handlers read the adapter, not dnd5e paths.
jest.mock('../src/ts/systems/dnd5e', () => ({
  dnd5e: class CustomPathSystem {
    ACTOR_HP_ATTRIBUTE = 'system.pools.health';
    itemQuantityPath(itemData: any): string | null {
      return itemData?.type === 'gear' ? 'system.stack.count' : null;
    }
  },
}));

setupFoundryGlobals({
  globals: {
    ui: { notifications: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } },
    CONFIG: { statusEffects: [] },
  },
});

// The handlers write nested paths, so the default setProperty stub (a bare
// jest.fn) is not enough here.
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
(global as any).foundry.utils.setProperty = setProp;

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: entityRouter } = require('../src/ts/network/routers/entity');
/* eslint-enable @typescript-eslint/no-var-requires */

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.system = { id: 'dnd5e', version: '4.0.0' };
});

/** All property paths written across every call of an update mock. */
function updatedPaths(updateMock: jest.Mock): string[] {
  return updateMock.mock.calls.flatMap((call: any[]) => Object.keys(call[0] ?? {}));
}

function makeItem(overrides: Record<string, any> = {}) {
  const item: any = {
    documentName: 'Item',
    id: 'i1',
    uuid: 'Actor.src.Item.i1',
    name: 'Rope',
    type: 'gear',
    system: { stack: { count: 5 } },
    update: jest.fn(async (patch: Record<string, any>) => {
      for (const [k, v] of Object.entries(patch)) setProp(item, k, v);
    }),
    delete: jest.fn(async () => {}),
    ...overrides,
  };
  item.toObject = () =>
    JSON.parse(JSON.stringify({ _id: item.id, name: item.name, type: item.type, system: item.system }));
  return item;
}

function makeActor(overrides: Record<string, any> = {}) {
  const items: any[] = [];
  (items as any).get = (id: string) => items.find(i => i.id === id);
  return {
    documentName: 'Actor',
    id: 'a1',
    uuid: 'Actor.a1',
    name: 'Hero',
    system: {},
    items,
    update: jest.fn(async () => {}),
    createEmbeddedDocuments: jest.fn(async (_type: string, arr: any[]) =>
      arr.map((d: any, idx: number) => ({ id: `new-${idx}`, ...d }))),
    ...overrides,
  };
}

function mockUuids(map: Record<string, any>) {
  (global as any).fromUuid = jest.fn(async (uuid: string) => map[uuid] ?? null);
}

describe('kill uses the adapter hp path', () => {
  const handler = getHandler(entityRouter, 'kill');

  test('writes 0 to the adapter ACTOR_HP_ATTRIBUTE, not system.attributes.hp', async () => {
    const actor = makeActor({ system: { pools: { health: { value: 20, max: 20 } } } });
    mockUuids({ 'Actor.a1': actor });
    const { socketManager, last } = makeSocket();

    await handler({ requestId: 'k1', uuid: 'Actor.a1' }, { socketManager });

    expect(actor.update).toHaveBeenCalledWith({ 'system.pools.health.value': 0 });
    expect(updatedPaths(actor.update)).not.toContain('system.attributes.hp.value');
    expect(last().results[0].success).toBe(true);
  });

  test('falls back to system.attributes.hp when no adapter is registered', async () => {
    (global as any).game.system = { id: 'no-adapter-system', version: '1.0.0' };
    const actor = makeActor({ system: { attributes: { hp: { value: 10 } } } });
    mockUuids({ 'Actor.a1': actor });
    const { socketManager, last } = makeSocket();

    await handler({ requestId: 'k2', uuid: 'Actor.a1' }, { socketManager });

    expect(actor.update).toHaveBeenCalledWith({ 'system.attributes.hp.value': 0 });
    expect(last().results[0].success).toBe(true);
  });
});

describe('give uses the adapter quantity path', () => {
  const handler = getHandler(entityRouter, 'give');

  test('stacks through the adapter path on both source and target', async () => {
    const fromActor = makeActor({ id: 'src', uuid: 'Actor.src' });
    const toActor = makeActor({ id: 'dst', uuid: 'Actor.dst' });
    const sourceItem = makeItem({ parent: fromActor });
    const existing = makeItem({
      id: 'i2',
      uuid: 'Actor.dst.Item.i2',
      parent: toActor,
      system: { stack: { count: 1 } },
    });
    toActor.items.push(existing);
    mockUuids({ 'Actor.src': fromActor, 'Actor.dst': toActor, 'Actor.src.Item.i1': sourceItem });
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'g1', fromUuid: 'Actor.src', toUuid: 'Actor.dst', itemUuid: 'Actor.src.Item.i1', quantity: 2 },
      { socketManager }
    );

    // Source stack 5 - 2 = 3, target stack 1 + 2 = 3, all at the custom path.
    expect(sourceItem.update).toHaveBeenCalledWith({ 'system.stack.count': 3 });
    expect(existing.update).toHaveBeenCalledWith({ 'system.stack.count': 3 });
    expect(sourceItem.delete).not.toHaveBeenCalled();
    for (const mock of [sourceItem.update, existing.update]) {
      expect(updatedPaths(mock)).not.toContain('system.quantity');
    }
    expect(last().success).toBe(true);
    expect(last().quantity).toBe(3);
  });

  test('an item type with no quantity path never stacks (spell guard)', async () => {
    const fromActor = makeActor({ id: 'src', uuid: 'Actor.src' });
    const toActor = makeActor({ id: 'dst', uuid: 'Actor.dst' });
    const sourceSpell = makeItem({ name: 'Fireball', type: 'spell', system: {}, parent: fromActor });
    const existingSpell = makeItem({
      id: 'i2',
      uuid: 'Actor.dst.Item.i2',
      name: 'Fireball',
      type: 'spell',
      system: {},
      parent: toActor,
    });
    toActor.items.push(existingSpell);
    mockUuids({ 'Actor.src': fromActor, 'Actor.dst': toActor, 'Actor.src.Item.i1': sourceSpell });
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'g2', fromUuid: 'Actor.src', toUuid: 'Actor.dst', itemUuid: 'Actor.src.Item.i1', quantity: 3 },
      { socketManager }
    );

    // The source moves whole. The copy is fresh, with no forced quantity.
    expect(sourceSpell.delete).toHaveBeenCalled();
    expect(existingSpell.update).not.toHaveBeenCalled();
    expect(toActor.createEmbeddedDocuments).toHaveBeenCalledTimes(1);
    const createdData = toActor.createEmbeddedDocuments.mock.calls[0][1][0];
    expect(createdData.system.quantity).toBeUndefined();
    expect(last().success).toBe(true);
    expect(last().quantity).toBe(1);
  });
});

describe('remove uses the adapter quantity path', () => {
  const handler = getHandler(entityRouter, 'remove');

  test('part-removes through the adapter path', async () => {
    const actor = makeActor({ id: 'dst', uuid: 'Actor.dst' });
    const item = makeItem({ uuid: 'Actor.dst.Item.i1', parent: actor });
    actor.items.push(item);
    mockUuids({ 'Actor.dst': actor });
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'rm1', actorUuid: 'Actor.dst', itemUuid: 'Actor.dst.Item.i1', quantity: 2 },
      { socketManager }
    );

    expect(item.update).toHaveBeenCalledWith({ 'system.stack.count': 3 });
    expect(item.delete).not.toHaveBeenCalled();
    expect(updatedPaths(item.update)).not.toContain('system.quantity');
    expect(last().success).toBe(true);
    expect(last().quantity).toBe(3);
  });

  test('an item type with no quantity path is deleted whole', async () => {
    const actor = makeActor({ id: 'dst', uuid: 'Actor.dst' });
    // A raw system.quantity is present, but the adapter says spells never
    // stack: the whole item must go, not one charge of it.
    const spell = makeItem({
      uuid: 'Actor.dst.Item.i1',
      name: 'Fireball',
      type: 'spell',
      system: { quantity: 5 },
      parent: actor,
    });
    actor.items.push(spell);
    mockUuids({ 'Actor.dst': actor });
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'rm2', actorUuid: 'Actor.dst', itemUuid: 'Actor.dst.Item.i1', quantity: 2 },
      { socketManager }
    );

    expect(spell.delete).toHaveBeenCalled();
    expect(spell.update).not.toHaveBeenCalled();
    expect(last().success).toBe(true);
  });
});
