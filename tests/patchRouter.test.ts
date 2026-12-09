/** The apply-patch router: RFC 6902 JSON Patch document updates. */
import {
  gmUser,
  mockUsers,
  makeSocket,
  permFor,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());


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
  settings: { get: jest.fn().mockReturnValue(true), set: jest.fn() },
};
(global as any).fromUuid = jest.fn();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: patchRouter } = require('../src/ts/network/routers/patch');
/* eslint-enable @typescript-eslint/no-var-requires */

const handler = patchRouter.routes.find((r: any) => r.actionType === 'apply-patch')!.handler;



function makeEntity(source: Record<string, any>, overrides: Record<string, any> = {}) {
  return {
    uuid: source.uuid ?? 'Actor.a1',
    name: source.name,
    documentName: 'Actor',
    toObject: jest.fn(() => JSON.parse(JSON.stringify(source))),
    update: jest.fn().mockResolvedValue(undefined),
    testUserPermission: permFor({ 'gm-id': 3 }),
    ...overrides,
  };
}

const baseSource = () => ({
  _id: 'a1',
  name: 'Hero',
  system: { attributes: { hp: { value: 10, max: 30 } }, bonuses: { melee: '1d4' } },
  flags: { world: { note: 'x' } },
  ownership: { default: 0, 'player-id': 3 },
});

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.settings.get = jest.fn().mockReturnValue(true);
});

describe('apply-patch', () => {
  test('updates only the touched top-level keys, with recursive:false and diff:false', async () => {
    const entity = makeEntity(baseSource());
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'p1',
      uuid: 'Actor.a1',
      operations: [
        { op: 'replace', path: '/system/attributes/hp/value', value: 5 },
        { op: 'remove', path: '/system/bonuses/melee' },
      ],
    }, socket);

    const msg = socket.last();
    expect(msg.error).toBeUndefined();
    expect(msg.type).toBe('apply-patch-result');
    expect(msg.uuid).toBe('Actor.a1');
    expect(msg.applied).toBe(2);
    expect(msg.entity).toBeDefined();

    expect(entity.update).toHaveBeenCalledTimes(1);
    const [payload, options] = entity.update.mock.calls[0];
    // Only the touched "system" key goes to update, with the patch applied:
    // hp.value replaced and bonuses.melee gone, thus recursive:false.
    expect(Object.keys(payload)).toEqual(['system']);
    expect(payload.system).toEqual({ attributes: { hp: { value: 5, max: 30 } }, bonuses: {} });
    expect(options).toEqual({ recursive: false, diff: false });
  });

  test('a failing test op returns an error and never calls update', async () => {
    const entity = makeEntity(baseSource());
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'p2',
      uuid: 'Actor.a1',
      operations: [
        { op: 'test', path: '/name', value: 'NotTheHero' },
        { op: 'replace', path: '/name', value: 'Villain' },
      ],
    }, socket);

    expect(socket.last().error).toMatch(/"test" failed/);
    expect(entity.update).not.toHaveBeenCalled();
  });

  test('a claimed non-GM cannot patch /ownership even with OWNER permission', async () => {
    const entity = makeEntity(baseSource(), { testUserPermission: permFor({ 'gm-id': 3, 'player-id': 3 }) });
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'p3',
      uuid: 'Actor.a1',
      userId: 'player-id',
      operations: [{ op: 'replace', path: '/ownership/default', value: 3 }],
    }, socket);

    expect(socket.last().error).toMatch(/GM privileges/);
    expect(entity.update).not.toHaveBeenCalled();
  });

  test('a claimed non-GM cannot use a pointer that holds an _id token', async () => {
    const entity = makeEntity(baseSource(), { testUserPermission: permFor({ 'gm-id': 3, 'player-id': 3 }) });
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'p4',
      uuid: 'Actor.a1',
      userId: 'player-id',
      operations: [{ op: 'replace', path: '/items/0/_id', value: 'zzz' }],
    }, socket);
    expect(socket.last().error).toMatch(/GM privileges/);

    await handler({
      requestId: 'p5',
      uuid: 'Actor.a1',
      userId: 'player-id',
      operations: [{ op: 'copy', from: '/_id', path: '/flags/world/note' }],
    }, socket);
    expect(socket.last().error).toMatch(/GM privileges/);
    expect(entity.update).not.toHaveBeenCalled();
  });

  test('a claimed non-GM cannot patch /_stats', async () => {
    const entity = makeEntity(baseSource(), { testUserPermission: permFor({ 'gm-id': 3, 'player-id': 3 }) });
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'p5b',
      uuid: 'Actor.a1',
      userId: 'player-id',
      operations: [{ op: 'add', path: '/_stats/compendiumSource', value: 'Compendium.x.y' }],
    }, socket);
    expect(socket.last().error).toMatch(/GM privileges/);

    await handler({
      requestId: 'p5c',
      uuid: 'Actor.a1',
      userId: 'player-id',
      operations: [{ op: 'add', path: '/-=ownership', value: null }],
    }, socket);
    expect(socket.last().error).toMatch(/GM privileges/);
    expect(entity.update).not.toHaveBeenCalled();
  });

  test('a claimed non-GM cannot patch the author of a ChatMessage', async () => {
    const source = { _id: 'm1', author: 'player-id', content: 'hello' };
    const overrides = { documentName: 'ChatMessage', testUserPermission: permFor({ 'gm-id': 3, 'player-id': 3 }) };
    const entity = makeEntity(source, overrides);
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const operations = [{ op: 'replace', path: '/author', value: 'gm-id' }];

    const player = makeSocket();
    await handler({ requestId: 'p5a', uuid: 'ChatMessage.m1', userId: 'player-id', operations }, player);
    expect(player.last().error).toMatch(/a key of a ChatMessage that requires GM privileges/);
    expect(entity.update).not.toHaveBeenCalled();

    const gm = makeSocket();
    await handler({ requestId: 'p5b', uuid: 'ChatMessage.m1', userId: 'gm-id', operations }, gm);
    expect(gm.last().error).toBeUndefined();

    // The same pointer on a different class is an ordinary key.
    const other = makeEntity(source, { ...overrides, documentName: 'JournalEntry' });
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(other);
    const journal = makeSocket();
    await handler({ requestId: 'p5c', uuid: 'JournalEntry.j1', userId: 'player-id', operations }, journal);
    expect(journal.last().error).toBeUndefined();
  });

  test('a claimed non-GM cannot write the document root', async () => {
    const entity = makeEntity(baseSource(), { testUserPermission: permFor({ 'gm-id': 3, 'player-id': 3 }) });
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'p5e',
      uuid: 'Actor.a1',
      userId: 'player-id',
      operations: [{ op: 'replace', path: '', value: { ownership: { default: 3 } } }],
    }, socket);
    expect(socket.last().error).toMatch(/whole document/);

    await handler({
      requestId: 'p5f',
      uuid: 'Actor.a1',
      userId: 'player-id',
      operations: [{ op: 'add', path: '', value: { name: 'x', '_stats.compendiumSource': 'y' } }],
    }, socket);
    expect(socket.last().error).toMatch(/whole document/);
    expect(entity.update).not.toHaveBeenCalled();
  });

  test('a claimed non-GM may add a value that holds an embedded _id, as update allows', async () => {
    const entity = makeEntity(baseSource(), { testUserPermission: permFor({ 'gm-id': 3, 'player-id': 3 }) });
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'p5d',
      uuid: 'Actor.a1',
      userId: 'player-id',
      operations: [{ op: 'add', path: '/system', value: { a: { _id: 'x' } } }],
    }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(entity.update).toHaveBeenCalledWith(
      { system: { a: { _id: 'x' } } },
      { recursive: false, diff: false }
    );
  });

  test('a request with no userId may touch ownership', async () => {
    const entity = makeEntity(baseSource());
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'p6',
      uuid: 'Actor.a1',
      operations: [{ op: 'replace', path: '/ownership/default', value: 2 }],
    }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(entity.update).toHaveBeenCalledWith(
      { ownership: { default: 2, 'player-id': 3 } },
      { recursive: false, diff: false }
    );
  });

  test('a non-GM with OWNER permission can patch an ordinary path', async () => {
    const entity = makeEntity(baseSource(), { testUserPermission: permFor({ 'gm-id': 3, 'player-id': 3 }) });
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'p7',
      uuid: 'Actor.a1',
      userId: 'player-id',
      operations: [{ op: 'replace', path: '/name', value: 'Heroine' }],
    }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(entity.update).toHaveBeenCalledWith({ name: 'Heroine' }, { recursive: false, diff: false });
  });

  test('a player-bound patch needs the Foundry rule canUserModify, with the changes', async () => {
    // The v13 Actor rule for the wildcard image of the prototype token.
    const canUserModify = jest.fn(
      (_user: any, _action: string, changes: any) => changes?.prototypeToken?.randomImg !== true);
    const source = { ...baseSource(), prototypeToken: { name: 'Hero', randomImg: false } };
    const entity = makeEntity(source, {
      testUserPermission: permFor({ 'gm-id': 3, 'player-id': 3 }),
      canUserModify,
    });
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const patch = (operations: any[]) => {
      const socket = makeSocket();
      return handler({ requestId: 'p7b', uuid: 'Actor.a1', userId: 'player-id', operations }, socket)
        .then(() => socket.last());
    };

    const refused = await patch([{ op: 'replace', path: '/prototypeToken/randomImg', value: true }]);
    expect(refused.error).toMatch(/does not have permission to patch/);
    expect(entity.update).not.toHaveBeenCalled();
    expect(canUserModify).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'player-id' }), 'update',
      { prototypeToken: { name: 'Hero', randomImg: true } });

    const allowed = await patch([{ op: 'replace', path: '/prototypeToken/name', value: 'Heroine' }]);
    expect(allowed.error).toBeUndefined();
    expect(entity.update).toHaveBeenCalledTimes(1);
  });

  test('a player with no update right cannot read the document with a test operation', async () => {
    const entity = makeEntity(baseSource(), {
      testUserPermission: permFor({ 'gm-id': 3, 'player-id': 3 }),
      canUserModify: jest.fn(() => false),
    });
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'p7c',
      uuid: 'Actor.a1',
      userId: 'player-id',
      operations: [{ op: 'test', path: '/name', value: 'NotTheHero' }],
    }, socket);

    expect(socket.last().error).toMatch(/does not have permission to patch/);
    expect(entity.toObject).not.toHaveBeenCalled();
  });

  test('a non-GM without OWNER permission is rejected', async () => {
    const entity = makeEntity(baseSource()); // only gm-id has OWNER
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'p8',
      uuid: 'Actor.a1',
      userId: 'player-id',
      operations: [{ op: 'replace', path: '/name', value: 'Heroine' }],
    }, socket);

    expect(socket.last().error).toMatch(/does not have permission to patch/);
    expect(entity.update).not.toHaveBeenCalled();
  });

  test('missing uuid or missing/empty operations is an error', async () => {
    const socket = makeSocket();

    await handler({ requestId: 'p9', operations: [{ op: 'add', path: '/a', value: 1 }] }, socket);
    expect(socket.last().error).toMatch(/uuid is required/);

    await handler({ requestId: 'p10', uuid: 'Actor.a1' }, socket);
    expect(socket.last().error).toMatch(/non-empty array/);

    await handler({ requestId: 'p11', uuid: 'Actor.a1', operations: [] }, socket);
    expect(socket.last().error).toMatch(/non-empty array/);
  });

  test('an unknown uuid reports Entity not found', async () => {
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(null);
    const socket = makeSocket();

    await handler({
      requestId: 'p12',
      uuid: 'Actor.nope',
      operations: [{ op: 'add', path: '/a', value: 1 }],
    }, socket);

    expect(socket.last().error).toBe('Entity not found: Actor.nope');
  });

  test('whole-document operations are rejected', async () => {
    const entity = makeEntity(baseSource());
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'p13',
      uuid: 'Actor.a1',
      operations: [{ op: 'replace', path: '', value: {} }],
    }, socket);

    expect(socket.last().error).toMatch(/whole document/);
    expect(entity.update).not.toHaveBeenCalled();
  });

  test('removing a top-level document key is rejected', async () => {
    const entity = makeEntity(baseSource());
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'p14',
      uuid: 'Actor.a1',
      operations: [{ op: 'remove', path: '/flags' }],
    }, socket);

    expect(socket.last().error).toMatch(/top-level document key "flags"/);
    expect(entity.update).not.toHaveBeenCalled();
  });

  test('a disabled macro setting blocks a macro patch', async () => {
    (global as any).game.settings.get = jest.fn().mockReturnValue(false);
    const entity = makeEntity({ _id: 'm1', name: 'Boom', command: 'x' }, { documentName: 'Macro' });
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'p15',
      uuid: 'Macro.m1',
      operations: [{ op: 'replace', path: '/command', value: 'y' }],
    }, socket);

    expect(socket.last().error).toMatch(/Macro editing is disabled/);
    expect(entity.update).not.toHaveBeenCalled();
  });

  test('a missing macro:write scope blocks a macro patch', async () => {
    const entity = makeEntity({ _id: 'm1', name: 'Boom', command: 'x' }, { documentName: 'Macro' });
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'p16',
      uuid: 'Macro.m1',
      _scopes: ['entity:write'],
      operations: [{ op: 'replace', path: '/command', value: 'y' }],
    }, socket);

    expect(socket.last().error).toMatch(/macro:write scope is required/);
    expect(entity.update).not.toHaveBeenCalled();
  });

  test('rejects pointers into an embedded document collection', async () => {
    // Patching /items would rebuild the whole embedded array and push it
    // through update({recursive:false}), not how embedded docs are written.
    const entity = makeEntity({ name: 'Hero', items: [{ _id: 'i1', name: 'Sword' }] });
    (global as any).fromUuid = jest.fn().mockResolvedValue(entity);
    const socket = makeSocket();

    for (const pointer of ['/items/0/name', '/effects/0', '/pages/1/text/content']) {
      await handler(
        { requestId: 'r', uuid: 'Actor.a1', operations: [{ op: 'replace', path: pointer, value: 'x' }] },
        socket
      );
      expect(socket.last().error).toMatch(/embedded collection/);
    }
    expect(entity.update).not.toHaveBeenCalled();
  });
});

describe('a top-level key that Foundry reads in a special way', () => {
  test.each([
    ['/system.attributes.hp.value'],
    ['/-=system'],
    ['/==system'],
  ])('refuses an add at %s and writes nothing', async (path) => {
    const entity = makeEntity(baseSource());
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'd1',
      uuid: 'Actor.a1',
      operations: [{ op: 'add', path, value: 5 }],
    }, socket);

    expect(socket.last().error).toMatch(/is not a document key/);
    expect(entity.update).not.toHaveBeenCalled();
  });

  test('a dot in a key below the top level is not refused', async () => {
    const entity = makeEntity(baseSource());
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'd2',
      uuid: 'Actor.a1',
      operations: [{ op: 'add', path: '/flags/world/a.b', value: 1 }],
    }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(entity.update).toHaveBeenCalledTimes(1);
  });
});

describe('two patches of one document at the same time', () => {
  /** An entity whose update lands after a delay, as a server reply does. */
  function slowEntity() {
    let stored: any = { _id: 'a1', name: 'Hero', system: { hp: 10, gold: 1 } };
    const entity = {
      uuid: 'Actor.a1',
      name: 'Hero',
      documentName: 'Actor',
      toObject: () => JSON.parse(JSON.stringify(stored)),
      update: jest.fn(async (payload: any) => {
        await new Promise(resolve => setTimeout(resolve, 5));
        if (payload.name === 'fail') throw new Error('update failed');
        stored = { ...stored, ...JSON.parse(JSON.stringify(payload)) };
      }),
    };
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    return { entity, read: () => stored };
  }

  const patch = (operations: any[]) => {
    const socket = makeSocket();
    return handler({ requestId: 'q', uuid: 'Actor.a1', operations }, socket).then(() => socket.last());
  };

  test('the second patch keeps the change of the first to the same key', async () => {
    const { read } = slowEntity();

    await Promise.all([
      patch([{ op: 'replace', path: '/system/hp', value: 5 }]),
      patch([{ op: 'replace', path: '/system/gold', value: 99 }]),
    ]);

    expect(read().system).toEqual({ hp: 5, gold: 99 });
  });

  test('a patch that fails does not stop the next patch', async () => {
    const { read } = slowEntity();

    const [first, second] = await Promise.all([
      patch([{ op: 'replace', path: '/name', value: 'fail' }]),
      patch([{ op: 'replace', path: '/system/gold', value: 99 }]),
    ]);

    expect(first.error).toBe('update failed');
    expect(second.error).toBeUndefined();
    expect(read().system.gold).toBe(99);
  });
});

describe('the shape and the effect of the operations', () => {
  const patch = async (operations: any[], source: Record<string, any> = baseSource()) => {
    const entity = makeEntity(source);
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();
    await handler({ requestId: 's', uuid: 'Actor.a1', operations }, socket);
    return { msg: socket.last(), entity };
  };

  test('an operation that is not an object gets the validation text with its index', async () => {
    const { msg } = await patch([{ op: 'test', path: '/name', value: 'Hero' }, null]);

    expect(msg.error).toBe('Operation 1: must be an object');
  });

  test('a pointer with bad syntax gets the index of its operation', async () => {
    const { msg } = await patch([{ op: 'replace', path: 'name', value: 'x' }]);

    expect(msg.error).toMatch(/^Operation 0: Invalid JSON Pointer "name"/);
  });

  test('a patch with only test operations writes nothing', async () => {
    const { msg, entity } = await patch([{ op: 'test', path: '/name', value: 'Hero' }]);

    expect(msg.error).toBeUndefined();
    expect(msg.applied).toBe(1);
    expect(entity.update).not.toHaveBeenCalled();
  });

  test('a test operation does not add its key to the write', async () => {
    const { entity } = await patch([
      { op: 'test', path: '/name', value: 'Hero' },
      { op: 'replace', path: '/flags/world/note', value: 'y' },
    ]);

    expect(Object.keys(entity.update.mock.calls[0][0])).toEqual(['flags']);
  });

  test('a patch that changes _id is refused, not skipped', async () => {
    const { msg, entity } = await patch([{ op: 'replace', path: '/_id', value: 'other' }]);

    expect(msg.error).toBe('A patch cannot change "_id"');
    expect(entity.update).not.toHaveBeenCalled();
  });

  test('a copy from _id does not change it', async () => {
    const { msg, entity } = await patch([{ op: 'copy', from: '/_id', path: '/flags/world/origin' }]);

    expect(msg.error).toBeUndefined();
    expect(entity.update.mock.calls[0][0].flags.world.origin).toBe('a1');
  });

  test('the "from" of an add is not a pointer of the patch', async () => {
    const { msg, entity } = await patch([{ op: 'add', path: '/flags/world/n', value: 1, from: '/items/0' }]);

    expect(msg.error).toBeUndefined();
    expect(entity.update).toHaveBeenCalledTimes(1);
  });
});

describe('the embedded collection keys come from the class of the document', () => {
  /** An entity of a class with Foundry metadata. */
  function entityOfClass(embedded: Record<string, string>, source: Record<string, any>) {
    class Doc {
      static metadata = { embedded };
    }
    return Object.assign(new Doc(), makeEntity(source));
  }

  const patch = async (entity: any, path: string, op = 'replace') => {
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();
    await handler({ requestId: 'm', uuid: 'X.x1', operations: [{ op, path, value: 'x' }] }, socket);
    return socket.last();
  };

  test.each([
    ['the behaviors of a Region', { RegionBehavior: 'behaviors' }, '/behaviors/0'],
    ['the delta of a Token', { ActorDelta: 'delta' }, '/delta/name'],
    ['the levels of a v14 Scene', { Token: 'tokens', Level: 'levels' }, '/levels/0'],
  ])('refuses %s', async (_label, embedded, path) => {
    const entity = entityOfClass(embedded, { name: 'n', behaviors: [{}], delta: { name: 'd' }, levels: [{}] });

    const msg = await patch(entity, path);

    expect(msg.error).toMatch(/embedded collection/);
    expect(entity.update).not.toHaveBeenCalled();
  });

  test('accepts the changes of an ActiveEffect, which are plain data', async () => {
    const entity = entityOfClass({}, { name: 'Bless', changes: [{ key: 'system.bonus', value: '1' }] });

    const msg = await patch(entity, '/changes/0/value');

    expect(msg.error).toBeUndefined();
    expect(entity.update).toHaveBeenCalledWith(
      { changes: [{ key: 'system.bonus', value: 'x' }] }, { recursive: false, diff: false });
  });

  test('a key that is embedded only in a different class is plain data', async () => {
    const entity = entityOfClass({ Item: 'items' }, { name: 'n', pages: ['a'] });

    const msg = await patch(entity, '/pages/0');

    expect(msg.error).toBeUndefined();
  });
});

/**
 * A User document holds the role and the password, and a Setting document holds
 * world configuration. Foundry gives a player OWNER on their own User document,
 * and the module runs in a GM browser, so Foundry applies no player restriction
 * to the write: ownership alone must not open this path.
 */
describe('privileged documents', () => {
  function makeUser() {
    return makeEntity(
      { _id: 'player-id', name: 'PlayerOne', role: 1 },
      {
        uuid: 'User.player-id',
        documentName: 'User',
        testUserPermission: permFor({ 'player-id': 3, 'gm-id': 3 }),
      }
    );
  }

  test('a player-claimed key cannot patch its own role to GM', async () => {
    const entity = makeUser();
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'pu1',
      uuid: 'User.player-id',
      userId: 'player-id',
      operations: [{ op: 'replace', path: '/role', value: 4 }],
      // The scope is held, so only the GM rule stands between the key and role 4.
      _scopes: ['entity:write', 'user:write'],
    }, socket);

    expect(socket.last().error).toMatch(/must be a GM/);
    expect(entity.update).not.toHaveBeenCalled();
  });

  test('a player-claimed key cannot patch a password or a permission', async () => {
    const entity = makeUser();
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'pu2',
      uuid: 'User.player-id',
      userId: 'player-id',
      operations: [{ op: 'replace', path: '/permissions/MACRO_SCRIPT', value: true }],
      _scopes: ['entity:write', 'user:write'],
    }, socket);

    expect(socket.last().error).toMatch(/must be a GM/);
    expect(entity.update).not.toHaveBeenCalled();
  });

  // A Setting document holds the safety controls of this module, so an
  // entity:write key must not be able to turn one off.
  function makeSetting() {
    return makeEntity(
      { _id: 's1', key: 'foundry-rest-api.allowExecuteJs', value: 'false' },
      {
        uuid: 'Setting.s1',
        documentName: 'Setting',
        testUserPermission: permFor({ 'player-id': 3, 'gm-id': 3 }),
      }
    );
  }

  test('a player-claimed key cannot patch a Setting, whatever it holds', async () => {
    const entity = makeSetting();
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'pu3',
      uuid: 'Setting.s1',
      userId: 'player-id',
      operations: [{ op: 'replace', path: '/value', value: 'true' }],
      _scopes: ['entity:write', 'world:control'],
    }, socket);

    expect(socket.last().error).toMatch(/must be a GM/);
    expect(entity.update).not.toHaveBeenCalled();
  });

  test('an entity:write key cannot patch a Setting', async () => {
    const entity = makeSetting();
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'pu3b',
      uuid: 'Setting.s1',
      operations: [{ op: 'replace', path: '/value', value: 'true' }],
      _scopes: ['entity:write'],
    }, socket);

    expect(socket.last().error).toMatch(/world:control scope is required/);
    expect(entity.update).not.toHaveBeenCalled();
  });

  test('an unclaimed key with world:control patches a Setting', async () => {
    const entity = makeSetting();
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'pu3c',
      uuid: 'Setting.s1',
      operations: [{ op: 'replace', path: '/value', value: 'true' }],
      _scopes: ['entity:write', 'world:control'],
    }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(entity.update).toHaveBeenCalled();
  });

  test('a request with no scope list cannot patch a Setting', async () => {
    const entity = makeSetting();
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'pu3d',
      uuid: 'Setting.s1',
      operations: [{ op: 'replace', path: '/value', value: 'true' }],
    }, socket);

    expect(socket.last().error).toMatch(/world:control scope is required/);
    expect(entity.update).not.toHaveBeenCalled();
  });

  test('a GM-claimed key still patches a User document', async () => {
    const entity = makeUser();
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'pu4',
      uuid: 'User.player-id',
      userId: 'gm-id',
      operations: [{ op: 'replace', path: '/role', value: 2 }],
      _scopes: ['entity:write', 'user:write'],
    }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(entity.update).toHaveBeenCalledWith({ role: 2 }, { recursive: false, diff: false });
  });

  test('an unclaimed key needs user:write, not only entity:write', async () => {
    const entity = makeUser();
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'pu5',
      uuid: 'User.player-id',
      operations: [{ op: 'replace', path: '/role', value: 4 }],
      _scopes: ['entity:write'],
    }, socket);

    expect(socket.last().error).toMatch(/user:write scope is required/);
    expect(entity.update).not.toHaveBeenCalled();
  });

  test('an unclaimed key with user:write patches a User document', async () => {
    const entity = makeUser();
    ((global as any).fromUuid as jest.Mock).mockResolvedValue(entity);
    const socket = makeSocket();

    await handler({
      requestId: 'pu6',
      uuid: 'User.player-id',
      operations: [{ op: 'replace', path: '/role', value: 2 }],
      _scopes: ['entity:write', 'user:write'],
    }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(entity.update).toHaveBeenCalled();
  });
});
