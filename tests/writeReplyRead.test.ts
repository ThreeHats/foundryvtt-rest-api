/** The reply of `update` and `apply-patch` gives a player only what the `entity` read gives. */
import { getHandler, makeSocket, permFor, setupFoundryGlobals, loggerMock, docCollection, OBSERVER, OWNER } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());
jest.mock('../src/ts/utils/searchIndex', () => ({
  searchIndex: { isReady: true, build: jest.fn(), search: jest.fn() },
}));

setupFoundryGlobals({
  game: { settings: { get: jest.fn().mockReturnValue(true), set: jest.fn() }, collections: { get: jest.fn() } },
  globals: { CONFIG: { statusEffects: [] }, getDocumentClass: jest.fn() },
});

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: entityRouter } = require('../src/ts/network/routers/entity');
const { router: patchRouter } = require('../src/ts/network/routers/patch');
/* eslint-enable @typescript-eslint/no-var-requires */

const update = getHandler(entityRouter, 'update');
const patch = getHandler(patchRouter, 'apply-patch');

class FakeScene {
  static metadata = { embedded: { Wall: 'walls', Token: 'tokens' } };
  [key: string]: any;
  documentName = 'Scene';
  id = 's1';
  uuid = 'Scene.s1';
  tokenVision = false;
  testUserPermission = permFor({ 'gm-id': OWNER, 'player-id': OBSERVER });
}

const LOCKED = 2;
const WALL = { c: [100, 200, 300, 400], door: 2 };
let wall: any;
let actor: any;
let docs: Record<string, any>;

beforeEach(() => {
  const scene = new FakeScene();
  wall = {
    documentName: 'Wall', id: 'w1', uuid: 'Scene.s1.Wall.w1', parent: scene, ds: 0,
    constructor: { metadata: { embedded: {} } },
    testUserPermission: permFor({ 'gm-id': OWNER }),
    // BaseWall.#canUpdate of Foundry v12, v13 and v14: each player can change the door state.
    canUserModify: (user: any, action: string, data: any = {}) => {
      if (action !== 'update') return false;
      if (user.isGM) return true;
      const dsOnly = Object.keys(data).every(k => ['_id', 'ds'].includes(k));
      return dsOnly && wall.ds !== LOCKED && data.ds !== LOCKED && user.role >= 1;
    },
    update: jest.fn(async (data: any) => { Object.assign(wall, data); }),
    toObject: () => ({ _id: 'w1', ...WALL, ds: wall.ds, flags: {} }),
  };
  scene.walls = docCollection([wall]);
  scene.tokens = docCollection([]);
  actor = {
    documentName: 'Actor', id: 'a1', uuid: 'Actor.a1', name: 'Hero',
    testUserPermission: permFor({ 'gm-id': OWNER, 'player-id': OWNER }),
    update: jest.fn(async (data: any) => { Object.assign(actor, data); }),
    toObject: () => ({ _id: 'a1', name: actor.name }),
  };
  docs = { [wall.uuid]: wall, [actor.uuid]: actor };
  (global as any).fromUuid = jest.fn(async (uuid: string) => docs[uuid] ?? null);
});

const PLAYER = { userId: 'player-id', _scopes: ['entity:write'] };
const GM = { userId: 'gm-id', _scopes: ['entity:write'] };
const NO_USER = { _scopes: ['entity:write'] };

const send = async (handler: any, request: Record<string, any>) => {
  const socket = makeSocket();
  await handler({ requestId: 'r', ...request }, socket);
  return socket.last();
};

describe('update of a wall that the entity read hides from a player', () => {
  test.each([['a door state', { ds: 1 }], ['empty data', {}]])('%s: the write passes and the reply has no data', async (_label, data) => {
    const reply = await send(update, { uuid: wall.uuid, data, ...PLAYER });

    expect(reply.error).toBeUndefined();
    expect(wall.update).toHaveBeenCalledWith(data);
    expect(reply.uuid).toBe(wall.uuid);
    expect(reply.entity).toEqual([null]);
  });

  test.each([['a GM user', GM], ['a request with no user', NO_USER]])('%s gets the wall', async (_label, who) => {
    const reply = await send(update, { uuid: wall.uuid, data: { ds: 1 }, ...who });

    expect(reply.entity).toEqual([{ _id: 'w1', ...WALL, ds: 1, flags: {} }]);
  });
});

test('update of a document that the player can read gives the data of the entity read', async () => {
  const reply = await send(update, { uuid: actor.uuid, data: { name: 'Heroine' }, ...PLAYER });

  expect(reply.entity).toEqual([{ _id: 'a1', name: 'Heroine' }]);
});

describe('apply-patch of a wall that the entity read hides from a player', () => {
  test('a write passes and the reply has no data', async () => {
    const reply = await send(patch, {
      uuid: wall.uuid, operations: [{ op: 'replace', path: '/ds', value: 1 }], ...PLAYER,
    });

    expect(reply.error).toBeUndefined();
    expect(wall.update).toHaveBeenCalledWith({ ds: 1 }, { recursive: false, diff: false });
    expect(reply).toMatchObject({ uuid: wall.uuid, applied: 1, entity: null });
  });

  test.each([
    ['a test that agrees', [{ op: 'test', path: '/door', value: 2 }]],
    ['a test that does not agree', [{ op: 'test', path: '/door', value: 1 }]],
    ['a test before a write', [{ op: 'test', path: '/door', value: 2 }, { op: 'replace', path: '/ds', value: 1 }]],
  ])('%s gives the reply for an absent document', async (_label, operations) => {
    const reply = await send(patch, { uuid: wall.uuid, operations, ...PLAYER });
    const absent = await send(patch, { uuid: 'Scene.s1.Wall.none', operations, ...PLAYER });

    expect(reply.error).toBe(`Entity not found: ${wall.uuid}`);
    expect(absent.error).toBe('Entity not found: Scene.s1.Wall.none');
    expect(wall.update).not.toHaveBeenCalled();
  });

  test.each([['a GM user', GM], ['a request with no user', NO_USER]])('%s can test a value and gets the wall', async (_label, who) => {
    const reply = await send(patch, { uuid: wall.uuid, operations: [{ op: 'test', path: '/door', value: 2 }], ...who });

    expect(reply.error).toBeUndefined();
    expect(reply.entity).toMatchObject(WALL);
  });
});

test('apply-patch of a document that the player can read can test a value and gives the data', async () => {
  const reply = await send(patch, {
    uuid: actor.uuid,
    operations: [{ op: 'test', path: '/name', value: 'Hero' }, { op: 'replace', path: '/name', value: 'Heroine' }],
    ...PLAYER,
  });

  expect(reply.error).toBeUndefined();
  expect(reply.entity).toEqual({ _id: 'a1', name: 'Heroine' });
});
