/** Two requests for one actor at the same time: the second request reads what the first request wrote. */
import { gmUser, mockUsers, docCollection, makeSocket, getHandler, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());
jest.mock('../src/ts/utils/searchIndex', () => ({
  searchIndex: { isReady: true, build: jest.fn(), search: jest.fn(async () => []) },
}));

function getProp(obj: any, path: string): any {
  return path.split('.').reduce((n: any, k: string) => (n == null ? undefined : n[k]), obj);
}
function setProp(obj: any, path: string, value: any): boolean {
  const keys = path.split('.');
  const last = keys.pop() as string;
  let node = obj;
  for (const k of keys) node = node[k] ??= {};
  node[last] = value;
  return true;
}

const g = global as any;
g.Hooks = { once: jest.fn(), on: jest.fn(), callAll: jest.fn() };
g.foundry = { utils: { getProperty: getProp, setProperty: setProp, hasProperty: (o: any, p: string) => getProp(o, p) !== undefined } };
g.game = {
  system: { id: 'dnd5e', version: '4.0.0' },
  user: { ...gmUser },
  users: docCollection(mockUsers),
  actors: docCollection([]),
  settings: { get: jest.fn(), set: jest.fn() },
};

/* eslint-disable @typescript-eslint/no-var-requires */
const { queueActorWrite } = require('../src/ts/utils/actors');
const { router: hpRouter } = require('../src/ts/network/routers/hp');
const { router: itemsRouter } = require('../src/ts/network/routers/items');
/* eslint-enable @typescript-eslint/no-var-requires */

/** The Foundry server answers after a round trip. The local document changes only then. */
const roundTrip = () => new Promise(resolve => setTimeout(resolve, 5));

describe('queueActorWrite', () => {
  test('runs the tasks of one actor in sequence', async () => {
    const actor = { uuid: 'Actor.q1' };
    const log: string[] = [];
    const task = (name: string) => async () => {
      log.push(`${name} start`);
      await roundTrip();
      log.push(`${name} end`);
      return name;
    };
    const results = await Promise.all([queueActorWrite(actor, task('a')), queueActorWrite(actor, task('b'))]);
    expect(results).toEqual(['a', 'b']);
    expect(log).toEqual(['a start', 'a end', 'b start', 'b end']);
  });

  test('a task that fails does not stop the next task', async () => {
    const actor = { uuid: 'Actor.q2' };
    const first = queueActorWrite(actor, async () => { throw new Error('refused'); });
    const second = queueActorWrite(actor, async () => 'done');
    await expect(first).rejects.toThrow('refused');
    await expect(second).resolves.toBe('done');
  });

  test('a different actor does not wait', async () => {
    const log: string[] = [];
    const slow = queueActorWrite({ uuid: 'Actor.q3' }, async () => { await roundTrip(); log.push('slow'); });
    const fast = queueActorWrite({ uuid: 'Actor.q4' }, async () => { log.push('fast'); });
    await Promise.all([slow, fast]);
    expect(log).toEqual(['fast', 'slow']);
  });
});

describe('modify-hp', () => {
  test('two requests at the same time apply the two deltas', async () => {
    const hp = { value: 20, max: 30, temp: 0 };
    const actor: any = { documentName: 'Actor', uuid: 'Actor.a1', system: { attributes: { hp } } };
    actor.update = jest.fn(async (changes: any) => {
      await roundTrip();
      for (const [key, val] of Object.entries(changes)) setProp(actor, key, val);
    });
    g.fromUuid = jest.fn(async () => actor);

    const a = makeSocket();
    const b = makeSocket();
    const handler = getHandler(hpRouter, 'modify-hp');
    await Promise.all([
      handler({ requestId: 'a', uuid: 'Actor.a1', delta: -5 }, a),
      handler({ requestId: 'b', uuid: 'Actor.a1', delta: -5 }, b),
    ]);

    expect(hp.value).toBe(10);
    expect(a.last().hp.value).toBe(15);
    expect(b.last().hp.value).toBe(10);
  });
});

describe('add-item', () => {
  function makeActor(items: any[]) {
    const actor: any = { documentName: 'Actor', uuid: 'Actor.a2', name: 'Hero', items };
    actor.createEmbeddedDocuments = jest.fn(async (_type: string, arr: any[]) => {
      await roundTrip();
      const created = arr.map((d: any) => {
        const item: any = { id: `n${items.length}`, uuid: `Actor.a2.Item.n${items.length}`, name: d.name, type: d.type, system: d.system };
        item.update = makeItemUpdate(item);
        return item;
      });
      items.push(...created);
      return created;
    });
    return actor;
  }
  function makeItemUpdate(item: any) {
    return jest.fn(async (changes: any) => {
      await roundTrip();
      for (const [key, val] of Object.entries(changes)) setProp(item, key, val);
    });
  }
  const source = {
    documentName: 'Item', uuid: 'Item.src', name: 'Arrows', type: 'consumable',
    toObject: () => ({ _id: 'src', name: 'Arrows', type: 'consumable', system: { quantity: 1 } }),
  };
  const request = (requestId: string) => ({ requestId, actorUuid: 'Actor.a2', itemUuid: 'Item.src', quantity: 5 });

  test('two requests for an item that the actor does not have make one stack', async () => {
    const actor = makeActor([]);
    g.fromUuid = jest.fn(async (uuid: string) => (uuid.startsWith('Actor') ? actor : source));

    const a = makeSocket();
    const b = makeSocket();
    const handler = getHandler(itemsRouter, 'add-item');
    await Promise.all([handler(request('a'), a), handler(request('b'), b)]);

    expect(actor.items).toHaveLength(1);
    expect(actor.items[0].system.quantity).toBe(10);
    expect(a.last()).toMatchObject({ created: true, quantity: 5 });
    expect(b.last()).toMatchObject({ created: false, quantity: 10 });
  });

  test('two requests for an item that the actor has add the two quantities', async () => {
    const existing: any = { id: 'e1', uuid: 'Actor.a2.Item.e1', name: 'Arrows', type: 'consumable', system: { quantity: 2 } };
    existing.update = makeItemUpdate(existing);
    const actor = makeActor([existing]);
    g.fromUuid = jest.fn(async (uuid: string) => (uuid.startsWith('Actor') ? actor : source));

    const handler = getHandler(itemsRouter, 'add-item');
    await Promise.all([handler(request('a'), makeSocket()), handler(request('b'), makeSocket())]);

    expect(existing.system.quantity).toBe(12);
  });
});
