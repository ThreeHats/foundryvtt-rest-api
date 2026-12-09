/**
 * entity router: create with an explicit _id, and the batched embedded-write
 * path used by update-in-place (override).
 */
import {
  getHandler,
  makeSocket,
  permFor,
  setupFoundryGlobals,
  loggerMock,
  OBSERVER,
  OWNER,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

jest.mock('../src/ts/utils/serialization', () => ({
  deepSerializeEntity: jest.fn((entity: any) => ({ ...entity, _serialized: true })),
}));

jest.mock('../src/ts/utils/searchIndex', () => ({
  searchIndex: {
    isReady: true,
    build: jest.fn(),
    search: jest.fn(),
  },
}));

setupFoundryGlobals({
  game: {
    settings: { get: jest.fn().mockReturnValue(30), set: jest.fn() },
    collections: { get: jest.fn() },
    scenes: { active: null },
  },
  globals: {
    ui: { notifications: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } },
    CONFIG: { statusEffects: [] },
    TokenDocument: class TokenDocument {},
    Actor: class Actor {},
    getDocumentClass: jest.fn(),
  },
});

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: entityRouter } = require('../src/ts/network/routers/entity');
/* eslint-enable @typescript-eslint/no-var-requires */

beforeEach(() => {
  jest.clearAllMocks();
});

describe('entity override batches embedded writes', () => {
  const handler = getHandler(entityRouter, 'create');

  function makeExisting(update: any) {
    class Doc {
      static metadata = { embedded: { Item: 'items' } };
      uuid = 'Actor.abc123';
      update = update;
      toObject = () => ({ _id: 'abc123' });
    }
    return new Doc();
  }

  function setupWorld(existing: any) {
    (global as any).getDocumentClass = jest.fn().mockReturnValue({ create: jest.fn() });
    (global as any).game.collections.get = jest.fn().mockReturnValue({ get: () => existing });
  }

  test('core and embedded fields go in one combined update', async () => {
    const update = jest.fn().mockResolvedValue({});
    const existing = makeExisting(update);
    setupWorld(existing);
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'r1', entityType: 'Actor', override: true, data: { _id: 'abc123', name: 'New', items: [{ _id: 'i1' }] } },
      { socketManager }
    );

    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(
      { name: 'New', items: [{ _id: 'i1' }] },
      {}
    );
    expect(last().error).toBeUndefined();
    expect(last().uuid).toBe('Actor.abc123');
  });

  test('falls back to per-collection writes when the combined update fails', async () => {
    const update = jest.fn()
      .mockRejectedValueOnce(new Error('validation failed')) // combined attempt
      .mockResolvedValueOnce({}) // core fields
      .mockRejectedValueOnce(new Error('bad item')); // items collection
    const existing = makeExisting(update);
    setupWorld(existing);
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'r2', entityType: 'Actor', override: true, data: { _id: 'abc123', name: 'New', items: [{ _id: 'i1' }] } },
      { socketManager }
    );

    expect(update).toHaveBeenCalledTimes(3);
    expect(update).toHaveBeenNthCalledWith(2, { name: 'New' }, {});
    expect(update).toHaveBeenNthCalledWith(3, { items: [{ _id: 'i1' }] }, {});
    // A failing embedded array must not fail the whole override
    expect(last().error).toBeUndefined();
    expect(last().uuid).toBe('Actor.abc123');
  });

  test('a payload with no embedded data does one core update', async () => {
    const update = jest.fn().mockResolvedValue({});
    const existing = makeExisting(update);
    setupWorld(existing);
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'r3', entityType: 'Actor', override: true, data: { _id: 'abc123', name: 'New' } },
      { socketManager }
    );

    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({ name: 'New' }, {});
    expect(last().uuid).toBe('Actor.abc123');
  });
});

describe('entity create with explicit _id', () => {
  const handler = getHandler(entityRouter, 'create');

  test('non-world-collection entityType gets a clear error instead of a keepId throw', async () => {
    const DocumentClass = { create: jest.fn() };
    (global as any).getDocumentClass = jest.fn().mockReturnValue(DocumentClass);
    (global as any).game.collections.get = jest.fn().mockReturnValue(undefined);
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'r1', entityType: 'ActiveEffect', keepId: true, data: { _id: 'abc123' } },
      { socketManager }
    );

    expect(last().error).toContain('not a world collection');
    expect(DocumentClass.create).not.toHaveBeenCalled();
  });

  test('a duplicate _id without override is rejected', async () => {
    const DocumentClass = { create: jest.fn() };
    (global as any).getDocumentClass = jest.fn().mockReturnValue(DocumentClass);
    const existing = { uuid: 'Actor.abc123', update: jest.fn(), toObject: () => ({}) };
    (global as any).game.collections.get = jest.fn().mockReturnValue({ get: () => existing });
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'r2', entityType: 'Actor', data: { _id: 'abc123' } },
      { socketManager }
    );

    expect(last().error).toContain('already exists');
    expect(DocumentClass.create).not.toHaveBeenCalled();
  });

  test('a fresh _id creates the document', async () => {
    const created = { uuid: 'Actor.new1', toObject: () => ({ _id: 'new1' }) };
    const DocumentClass = { create: jest.fn().mockResolvedValue(created) };
    (global as any).getDocumentClass = jest.fn().mockReturnValue(DocumentClass);
    (global as any).game.collections.get = jest.fn().mockReturnValue({ get: () => undefined });
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'r3', entityType: 'Actor', keepId: true, data: { _id: 'new1', name: 'Hero' } },
      { socketManager }
    );

    expect(last().error).toBeUndefined();
    expect(last().uuid).toBe('Actor.new1');
    expect(DocumentClass.create).toHaveBeenCalledWith(
      expect.objectContaining({ _id: 'new1' }),
      expect.objectContaining({ keepId: true })
    );
  });
});

/**
 * A User document holds the role and the password, and Foundry gives a player
 * OWNER on their own User document. The module also runs in a GM browser, so
 * Foundry applies no player restriction to the write. Ownership alone must
 * therefore not open this path.
 */
describe('privileged documents on the update and delete paths', () => {
  const update = getHandler(entityRouter, 'update');
  const remove = getHandler(entityRouter, 'delete');
  let userDoc: any;

  beforeEach(() => {
    userDoc = {
      documentName: 'User',
      uuid: 'User.player-id',
      name: 'PlayerOne',
      role: 1,
      update: jest.fn().mockResolvedValue({}),
      delete: jest.fn().mockResolvedValue({}),
      toObject: () => ({ _id: 'player-id', role: 1 }),
      testUserPermission: permFor({ 'player-id': OWNER, 'gm-id': OWNER }),
    };
    (global as any).fromUuid = jest.fn().mockResolvedValue(userDoc);
  });

  test('a player-claimed key cannot raise its own role', async () => {
    const socket = makeSocket();

    await update({
      requestId: 'u1',
      uuid: 'User.player-id',
      userId: 'player-id',
      data: { role: 4 },
      _scopes: ['entity:write', 'user:write'],
    }, socket);

    expect(socket.last().error).toMatch(/must be a GM/);
    expect(userDoc.update).not.toHaveBeenCalled();
  });

  test('a player-claimed key cannot delete a User document', async () => {
    const socket = makeSocket();

    await remove(
      { requestId: 'u2', uuid: 'User.player-id', userId: 'player-id', _scopes: ['entity:write', 'user:write'] },
      socket
    );

    expect(socket.last().error).toMatch(/must be a GM/);
    expect(userDoc.delete).not.toHaveBeenCalled();
  });

  test('a GM-claimed key still updates a User document', async () => {
    const socket = makeSocket();

    await update({
      requestId: 'u3',
      uuid: 'User.player-id',
      userId: 'gm-id',
      data: { role: 2 },
      _scopes: ['entity:write', 'user:write'],
    }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(userDoc.update).toHaveBeenCalledWith({ role: 2 });
  });

  test('an unclaimed key needs user:write, not only entity:write', async () => {
    const socket = makeSocket();

    await update({
      requestId: 'u4',
      uuid: 'User.player-id',
      data: { role: 4 },
      _scopes: ['entity:write'],
    }, socket);

    expect(socket.last().error).toMatch(/user:write scope is required/);
    expect(userDoc.update).not.toHaveBeenCalled();
  });

  test('an unclaimed key with user:write updates a User document', async () => {
    const socket = makeSocket();

    await update({
      requestId: 'u5',
      uuid: 'User.player-id',
      data: { role: 2 },
      _scopes: ['entity:write', 'user:write'],
    }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(userDoc.update).toHaveBeenCalledWith({ role: 2 });
  });

  test('a scoped key cannot create a User document without user:write', async () => {
    const socket = makeSocket();

    await getHandler(entityRouter, 'create')({
      requestId: 'u6',
      entityType: 'User',
      data: { name: 'Intruder', role: 4 },
      _scopes: ['entity:write'],
    }, socket);

    expect(socket.last().error).toMatch(/user:write scope is required/);
  });

  /**
   * A Setting document holds the safety controls of this module ("Allow Execute
   * JavaScript" and the macro controls), so an entity:write key must not reach
   * one.
   */
  function makeSetting() {
    return {
      documentName: 'Setting',
      uuid: 'Setting.s1',
      name: 'foundry-rest-api.allowExecuteJs',
      update: jest.fn().mockResolvedValue({}),
      toObject: () => ({ _id: 's1', value: 'false' }),
      testUserPermission: permFor({ 'player-id': OWNER, 'gm-id': OWNER }),
    };
  }

  test('a player-claimed key cannot update a Setting, whatever it holds', async () => {
    const setting = makeSetting();
    (global as any).fromUuid = jest.fn().mockResolvedValue(setting);
    const socket = makeSocket();

    await update({
      requestId: 's1',
      uuid: 'Setting.s1',
      userId: 'player-id',
      data: { value: 'true' },
      _scopes: ['entity:write', 'world:control'],
    }, socket);

    expect(socket.last().error).toMatch(/must be a GM/);
    expect(setting.update).not.toHaveBeenCalled();
  });

  test('an entity:write key cannot update a Setting', async () => {
    const setting = makeSetting();
    (global as any).fromUuid = jest.fn().mockResolvedValue(setting);
    const socket = makeSocket();

    await update({
      requestId: 's2',
      uuid: 'Setting.s1',
      data: { value: 'true' },
      _scopes: ['entity:write'],
    }, socket);

    expect(socket.last().error).toMatch(/world:control scope is required/);
    expect(setting.update).not.toHaveBeenCalled();
  });

  test('an unclaimed key with world:control updates a Setting', async () => {
    const setting = makeSetting();
    (global as any).fromUuid = jest.fn().mockResolvedValue(setting);
    const socket = makeSocket();

    await update({
      requestId: 's3',
      uuid: 'Setting.s1',
      data: { value: 'true' },
      _scopes: ['entity:write', 'world:control'],
    }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(setting.update).toHaveBeenCalledWith({ value: 'true' });
  });

  test('a request with no scope list cannot update a Setting', async () => {
    const setting = makeSetting();
    (global as any).fromUuid = jest.fn().mockResolvedValue(setting);
    const socket = makeSocket();

    await update({ requestId: 's4', uuid: 'Setting.s1', data: { value: 'true' } }, socket);

    expect(socket.last().error).toMatch(/world:control scope is required/);
    expect(setting.update).not.toHaveBeenCalled();
  });

  test('a scoped key cannot create a Setting without world:control', async () => {
    const socket = makeSocket();

    await getHandler(entityRouter, 'create')({
      requestId: 's5',
      entityType: 'Setting',
      data: { key: 'foundry-rest-api.allowExecuteJs', value: 'true' },
      _scopes: ['entity:write'],
    }, socket);

    expect(socket.last().error).toMatch(/world:control scope is required/);
  });

  test('an ordinary document is unaffected', async () => {
    const actorDoc = {
      documentName: 'Actor',
      uuid: 'Actor.a1',
      name: 'Hero',
      update: jest.fn().mockResolvedValue({}),
      toObject: () => ({ _id: 'a1' }),
      testUserPermission: permFor({ 'player-id': OWNER }),
    };
    (global as any).fromUuid = jest.fn().mockResolvedValue(actorDoc);
    const socket = makeSocket();

    await update({
      requestId: 'u7',
      uuid: 'Actor.a1',
      userId: 'player-id',
      data: { name: 'Hero II' },
      _scopes: ['entity:write'],
    }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(actorDoc.update).toHaveBeenCalledWith({ name: 'Hero II' });
  });
});

/**
 * increase and decrease write any property the caller names, on any document
 * `fromUuid` resolves. `User.role` is a number, so with no gate beyond a
 * numeric type check an entity:write key could promote a player to GM.
 */
describe('privileged documents on the increase and decrease paths', () => {
  const increase = getHandler(entityRouter, 'increase');
  const decrease = getHandler(entityRouter, 'decrease');

  function setEntity(doc: any) {
    (global as any).fromUuid = jest.fn().mockResolvedValue(doc);
    return doc;
  }

  function makeUser() {
    return {
      documentName: 'User',
      uuid: 'User.player-id',
      name: 'PlayerOne',
      role: 1,
      score: 5,
      update: jest.fn().mockResolvedValue({}),
      testUserPermission: permFor({ 'player-id': OWNER, 'gm-id': OWNER }),
    };
  }

  function makeSetting() {
    return {
      documentName: 'Setting',
      uuid: 'Setting.s1',
      name: 'foundry-rest-api.codeExecutionPermission',
      value: 4,
      update: jest.fn().mockResolvedValue({}),
      testUserPermission: permFor({ 'player-id': OWNER, 'gm-id': OWNER }),
    };
  }

  test('an entity:write key cannot raise User.role', async () => {
    const user = setEntity(makeUser());
    const socket = makeSocket();

    await increase(
      { requestId: 'i1', uuid: 'User.player-id', attribute: 'role', amount: 3, _scopes: ['entity:write'] },
      socket
    );

    expect(socket.last().error).toMatch(/user:write scope is required/);
    expect(user.update).not.toHaveBeenCalled();
  });

  test('the role attribute is denied even with user:write', async () => {
    const user = setEntity(makeUser());
    const socket = makeSocket();

    await increase(
      {
        requestId: 'i2',
        uuid: 'User.player-id',
        attribute: 'role',
        amount: 3,
        _scopes: ['entity:write', 'user:write'],
      },
      socket
    );

    expect(socket.last().error).toMatch(/carries privilege/);
    expect(user.update).not.toHaveBeenCalled();
  });

  test('a request with no scope list is denied the role attribute too', async () => {
    const user = setEntity(makeUser());
    const socket = makeSocket();

    await increase({ requestId: 'i3', uuid: 'User.player-id', attribute: 'role', amount: 3 }, socket);

    expect(socket.last().error).toMatch(/user:write scope is required/);
    expect(user.update).not.toHaveBeenCalled();
  });

  test('a claimed non-GM cannot touch a User document, whatever the scopes', async () => {
    const user = setEntity(makeUser());
    const socket = makeSocket();

    await increase(
      {
        requestId: 'i4',
        uuid: 'User.player-id',
        userId: 'player-id',
        attribute: 'score',
        amount: 1,
        _scopes: ['entity:write', 'user:write'],
      },
      socket
    );

    expect(socket.last().error).toMatch(/must be a GM/);
    expect(user.update).not.toHaveBeenCalled();
  });

  test('an entity:write key cannot lower a Setting value', async () => {
    const setting = setEntity(makeSetting());
    const socket = makeSocket();

    await decrease(
      { requestId: 'd1', uuid: 'Setting.s1', attribute: 'value', amount: 3, _scopes: ['entity:write'] },
      socket
    );

    expect(socket.last().error).toMatch(/world:control scope is required/);
    expect(setting.update).not.toHaveBeenCalled();
  });

  test('a Setting value is denied even with world:control', async () => {
    const setting = setEntity(makeSetting());
    const socket = makeSocket();

    await decrease(
      {
        requestId: 'd2',
        uuid: 'Setting.s1',
        attribute: 'value',
        amount: 3,
        _scopes: ['entity:write', 'world:control'],
      },
      socket
    );

    expect(socket.last().error).toMatch(/cannot change a Setting value/);
    expect(setting.update).not.toHaveBeenCalled();
  });

  test('ownership levels are numbers, so that path is refused too', async () => {
    const actor = setEntity({
      documentName: 'Actor',
      uuid: 'Actor.a1',
      name: 'Hero',
      ownership: { default: 0, 'player-id': 0 },
      update: jest.fn().mockResolvedValue({}),
      testUserPermission: permFor({ 'player-id': OWNER }),
    });
    const socket = makeSocket();

    await increase(
      {
        requestId: 'i5',
        uuid: 'Actor.a1',
        attribute: 'ownership.player-id',
        amount: 3,
        _scopes: ['entity:write'],
      },
      socket
    );

    expect(socket.last().error).toMatch(/carries privilege/);
    expect(actor.update).not.toHaveBeenCalled();
  });

  test('an ordinary numeric attribute on an Actor still works', async () => {
    const actor = setEntity({
      documentName: 'Actor',
      uuid: 'Actor.a1',
      name: 'Hero',
      system: { attributes: { hp: { value: 10 } } },
      update: jest.fn().mockResolvedValue({}),
      testUserPermission: permFor({ 'player-id': OWNER }),
    });
    const socket = makeSocket();

    await increase(
      {
        requestId: 'i6',
        uuid: 'Actor.a1',
        userId: 'player-id',
        attribute: 'system.attributes.hp.value',
        amount: 5,
        _scopes: ['entity:write'],
      },
      socket
    );

    expect(socket.last().error).toBeUndefined();
    expect(actor.update).toHaveBeenCalledWith({ 'system.attributes.hp.value': 15 });

    await decrease(
      {
        requestId: 'd3',
        uuid: 'Actor.a1',
        userId: 'player-id',
        attribute: 'system.attributes.hp.value',
        amount: 4,
        _scopes: ['entity:write'],
      },
      socket
    );

    expect(socket.last().error).toBeUndefined();
    expect(actor.update).toHaveBeenLastCalledWith({ 'system.attributes.hp.value': 6 });
  });
});

describe('ownership and identity keys on the update path', () => {
  const update = getHandler(entityRouter, 'update');
  let actor: any;

  beforeEach(() => {
    actor = {
      documentName: 'Actor',
      uuid: 'Actor.a1',
      name: 'Hero',
      update: jest.fn().mockResolvedValue({}),
      toObject: () => ({ _id: 'a1', name: 'Hero' }),
      testUserPermission: permFor({ 'player-id': OWNER, 'gm-id': OWNER }),
    };
    (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
  });

  test.each([
    ['a nested ownership object', { ownership: { 'player-id': 3, default: 3 } }],
    ['a dotted ownership key', { 'ownership.default': 3 }],
    ['a delete prefix on ownership', { '-=ownership': null }],
    ['a replace prefix on ownership', { '==ownership': { default: 3 } }],
    ['a top-level _id', { _id: 'other' }],
    ['a delete prefix on _id', { '-=_id': null }],
    ['a nested _stats object', { _stats: { compendiumSource: 'Compendium.x.y' } }],
    ['a dotted _stats key', { '_stats.compendiumSource': 'Compendium.x.y' }],
  ])('a player-claimed key cannot send %s', async (_label, data) => {
    const socket = makeSocket();

    await update({ requestId: 'k1', uuid: 'Actor.a1', userId: 'player-id', data, _scopes: ['entity:write'] }, socket);

    expect(socket.last().error).toMatch(/must be a GM/);
    expect(actor.update).not.toHaveBeenCalled();
  });

  test('a player-claimed key still updates other fields', async () => {
    const socket = makeSocket();

    await update({
      requestId: 'k2', uuid: 'Actor.a1', userId: 'player-id',
      data: { name: 'Renamed', 'system.attributes.hp.value': 5 }, _scopes: ['entity:write'],
    }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(actor.update).toHaveBeenCalledWith({ name: 'Renamed', 'system.attributes.hp.value': 5 });
  });

  test.each([
    ['an embedded document through its parent', { items: [{ _id: 'i1', 'system.quantity': 2 }] }],
    ['an object that holds its own _id', { 'system.activities.act1': { _id: 'act1', type: 'attack' } }],
    ['an _id in a dotted key', { 'system.link._id': 'x' }],
  ])('a player-claimed key may send %s', async (_label, data) => {
    const socket = makeSocket();

    await update({ requestId: 'k5', uuid: 'Actor.a1', userId: 'player-id', data, _scopes: ['entity:write'] }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(actor.update).toHaveBeenCalledWith(data);
  });

  test('a GM-claimed key may change ownership', async () => {
    const socket = makeSocket();

    await update({
      requestId: 'k3', uuid: 'Actor.a1', userId: 'gm-id',
      data: { 'ownership.default': 2 }, _scopes: ['entity:write'],
    }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(actor.update).toHaveBeenCalledWith({ 'ownership.default': 2 });
  });

  test('an unclaimed key may change ownership and _stats', async () => {
    const socket = makeSocket();

    await update({
      requestId: 'k4', uuid: 'Actor.a1',
      data: { ownership: { default: 2 }, _stats: { compendiumSource: null } }, _scopes: ['entity:write'],
    }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(actor.update).toHaveBeenCalledWith({ ownership: { default: 2 }, _stats: { compendiumSource: null } });
  });
});

describe('ownership and identity keys on the create override path', () => {
  const handler = getHandler(entityRouter, 'create');
  let update: jest.Mock;
  let originalGetUser: any;

  beforeEach(() => {
    update = jest.fn().mockResolvedValue({});
    const existing = {
      uuid: 'JournalEntry.j1',
      update,
      toObject: () => ({ _id: 'j1' }),
      canUserModify: () => true,
    };
    (global as any).getDocumentClass = jest.fn().mockReturnValue({ create: jest.fn() });
    (global as any).game.collections.get = jest.fn().mockReturnValue({ get: () => existing });
    originalGetUser = (global as any).game.users.get;
    (global as any).game.users.get = jest.fn((id: string) =>
      id === 'player-id' ? { id, name: 'PlayerOne', isGM: false, can: () => true } : undefined
    );
  });

  afterEach(() => {
    (global as any).game.users.get = originalGetUser;
  });

  test.each([
    ['ownership', { ownership: { default: 3 } }],
    ['a dotted ownership key', { 'ownership.default': 3 }],
    ['_stats', { _stats: { compendiumSource: 'Compendium.x.y' } }],
  ])('a player-claimed override cannot send %s', async (_label, extra) => {
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'o1', entityType: 'JournalEntry', override: true, userId: 'player-id', data: { _id: 'j1', name: 'Mine', ...extra } },
      { socketManager }
    );

    expect(last().error).toMatch(/must be a GM/);
    expect(update).not.toHaveBeenCalled();
  });

  test('a player-claimed override may send embedded documents with their _id', async () => {
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'o2', entityType: 'JournalEntry', override: true, userId: 'player-id', data: { _id: 'j1', name: 'Mine', pages: [{ _id: 'p1', name: 'Page' }] } },
      { socketManager }
    );

    expect(last().error).toBeUndefined();
    expect(update).toHaveBeenCalled();
  });
});

describe('give copies only what a player-bound request can see', () => {
  const give = getHandler(entityRouter, 'give');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const search: jest.Mock = require('../src/ts/utils/searchIndex').searchIndex.search;
  let target: any;
  let docs: Record<string, any>;

  function item(uuid: string, name: string, level: number, extra: Record<string, any> = {}) {
    return {
      documentName: 'Item',
      uuid,
      name,
      type: 'weapon',
      testUserPermission: permFor({ 'player-id': level }),
      toObject: () => ({ _id: 'src', name, type: 'weapon', system: {} }),
      ...extra,
    };
  }

  beforeEach(() => {
    target = {
      documentName: 'Actor',
      id: 'a1',
      uuid: 'Actor.a1',
      name: 'Hero',
      items: [],
      testUserPermission: permFor({ 'player-id': OWNER }),
      createEmbeddedDocuments: jest.fn(async () => [{ id: 'new-1' }]),
    };
    const hiddenActor = { documentName: 'Actor', uuid: 'Actor.b1', name: 'Villain', testUserPermission: permFor({}) };
    docs = {
      'Actor.a1': target,
      'Item.visible': item('Item.visible', 'Rope', OBSERVER),
      'Item.hidden': item('Item.hidden', 'Secret Blade', 0),
      'Actor.b1.Item.i1': item('Actor.b1.Item.i1', 'Villain Sword', OBSERVER, { parent: hiddenActor }),
      'Compendium.world.secret.Item.c1': item('Compendium.world.secret.Item.c1', 'Secret Blade', OBSERVER, { pack: 'world.secret' }),
    };
    (global as any).fromUuid = jest.fn(async (uuid: string) => docs[uuid] ?? null);
    (global as any).game.packs = {
      get: jest.fn((id: string) => (id === 'world.secret' ? { getUserLevel: () => 0 } : undefined)),
    };
  });

  afterEach(() => {
    delete (global as any).game.packs;
  });

  test.each([
    ['a hidden world item', 'Item.hidden'],
    ['an item on a hidden actor', 'Actor.b1.Item.i1'],
    ['an item in a hidden pack', 'Compendium.world.secret.Item.c1'],
  ])('refuses %s by UUID with the text for an unknown UUID', async (_label, itemUuid) => {
    const socket = makeSocket();

    await give({ requestId: 'g1', toUuid: 'Actor.a1', itemUuid, userId: 'player-id' }, socket);

    expect(socket.last().error).toBe(`Item not found: ${itemUuid}`);
    expect(target.createEmbeddedDocuments).not.toHaveBeenCalled();
  });

  test('refuses a hidden item by name, and the error names no hidden item', async () => {
    search.mockResolvedValue([
      { entry: { uuid: 'Item.hidden', name: 'Secret Blade' } },
      { entry: { uuid: 'Compendium.world.secret.Item.c1', name: 'Secret Blade', pack: 'world.secret' } },
      { entry: { uuid: 'Actor.b1.Item.i1', name: 'Villain Sword' } },
    ]);
    const socket = makeSocket();

    await give({ requestId: 'g2', toUuid: 'Actor.a1', itemName: 'Secret Blade', userId: 'player-id' }, socket);

    const error = socket.last().error;
    expect(error).toBe("No item named exactly 'Secret Blade'");
    expect(target.createEmbeddedDocuments).not.toHaveBeenCalled();
  });

  test('by name, the first fuzzy hit is not taken', async () => {
    search.mockResolvedValue([{ entry: { uuid: 'Item.visible', name: 'Rope' } }]);
    const socket = makeSocket();

    await give({ requestId: 'g3', toUuid: 'Actor.a1', itemName: 'Rop', userId: 'player-id' }, socket);

    expect(socket.last().error).toMatch(/No item named exactly 'Rop'\. Closest matches: Rope/);
    expect(target.createEmbeddedDocuments).not.toHaveBeenCalled();
  });

  test('gives a visible item by its exact name', async () => {
    search.mockResolvedValue([{ entry: { uuid: 'Item.visible', name: 'Rope' } }]);
    const socket = makeSocket();

    await give({ requestId: 'g4', toUuid: 'Actor.a1', itemName: 'rope', userId: 'player-id' }, socket);

    expect(socket.last().success).toBe(true);
    expect(target.createEmbeddedDocuments.mock.calls[0][1][0].name).toBe('Rope');
  });
});

describe('give checks the quantity and changes the target first', () => {
  const give = getHandler(entityRouter, 'give');
  let source: any;
  let target: any;
  let sourceItem: any;
  let calls: string[];

  function stack(uuid: string, quantity: number, parent: any) {
    const doc: any = {
      documentName: 'Item',
      id: uuid.split('.').pop(),
      uuid,
      name: 'Arrow',
      type: 'consumable',
      parent,
      system: { quantity },
      toObject: () => ({ _id: doc.id, name: 'Arrow', type: 'consumable', system: { quantity: doc.system.quantity } }),
      update: jest.fn(async (changes: Record<string, any>) => {
        calls.push(`update ${uuid}`);
        doc.system.quantity = changes['system.quantity'];
      }),
      delete: jest.fn(async () => {
        calls.push(`delete ${uuid}`);
      }),
    };
    return doc;
  }

  beforeEach(() => {
    calls = [];
    source = { documentName: 'Actor', id: 's1', uuid: 'Actor.s1', items: [] };
    target = {
      documentName: 'Actor',
      id: 't1',
      uuid: 'Actor.t1',
      items: [],
      createEmbeddedDocuments: jest.fn(async () => {
        calls.push('create');
        return [{ id: 'new-1' }];
      }),
      deleteEmbeddedDocuments: jest.fn(async () => {
        calls.push('undo create');
      }),
    };
    sourceItem = stack('Actor.s1.Item.i1', 5, source);
    source.items.push(sourceItem);
    const docs: Record<string, any> = {
      'Actor.s1': source,
      'Actor.t1': target,
      'Actor.s1.Item.i1': sourceItem,
    };
    (global as any).fromUuid = jest.fn(async (uuid: string) => docs[uuid] ?? null);
  });

  const request = (quantity: any) => ({
    requestId: 'q1',
    fromUuid: 'Actor.s1',
    toUuid: 'Actor.t1',
    itemUuid: 'Actor.s1.Item.i1',
    quantity,
  });

  test.each([0, -1, 1.5, '2', NaN])('refuses the quantity %p', async (quantity) => {
    const socket = makeSocket();

    await give(request(quantity), socket);

    expect(socket.last().success).toBe(false);
    expect(socket.last().error).toBe('quantity must be a positive whole number');
    expect(calls).toEqual([]);
  });

  test('refuses a quantity above the source quantity', async () => {
    const socket = makeSocket();

    await give(request(6), socket);

    expect(socket.last().error).toBe('quantity 6 is more than the source has (5)');
    expect(calls).toEqual([]);
  });

  test('creates on the target before it reduces the source', async () => {
    const socket = makeSocket();

    await give(request(2), socket);

    expect(socket.last().success).toBe(true);
    expect(calls).toEqual(['create', 'update Actor.s1.Item.i1']);
    expect(sourceItem.system.quantity).toBe(3);
  });

  test('a give of the whole stack deletes the source after the target change', async () => {
    const socket = makeSocket();

    await give(request(5), socket);

    expect(socket.last().success).toBe(true);
    expect(calls).toEqual(['create', 'delete Actor.s1.Item.i1']);
  });

  test('a failed source change deletes the new copy on the target', async () => {
    sourceItem.update.mockRejectedValueOnce(new Error('source locked'));
    const socket = makeSocket();

    await give(request(2), socket);

    expect(socket.last().error).toBe('source locked');
    expect(target.deleteEmbeddedDocuments).toHaveBeenCalledWith('Item', ['new-1']);
  });

  test('a failed source change restores the old target stack', async () => {
    const targetStack = stack('Actor.t1.Item.j1', 4, target);
    target.items.push(targetStack);
    sourceItem.delete.mockRejectedValueOnce(new Error('source locked'));
    const socket = makeSocket();

    await give(request(5), socket);

    expect(socket.last().error).toBe('source locked');
    expect(targetStack.update.mock.calls.map((c: any[]) => c[0]['system.quantity'])).toEqual([9, 4]);
    expect(targetStack.system.quantity).toBe(4);
  });

  test('a give to the same actor does not add to the source stack', async () => {
    source.createEmbeddedDocuments = jest.fn(async () => {
      calls.push('create');
      return [{ id: 'new-1' }];
    });
    const socket = makeSocket();

    await give({ ...request(5), toUuid: 'Actor.s1' }, socket);

    expect(socket.last().success).toBe(true);
    expect(calls).toEqual(['create', 'delete Actor.s1.Item.i1']);
    expect(sourceItem.update).not.toHaveBeenCalled();
  });
});
