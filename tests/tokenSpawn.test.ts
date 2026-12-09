/** One-call token spawning from an actor: spawn-token. */
import {
  mockUsers,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => ({
  ModuleLogger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));


(global as any).Hooks = { once: jest.fn(), on: jest.fn(), callAll: jest.fn() };

/* eslint-disable @typescript-eslint/no-var-requires */
const { router } = require('../src/ts/network/routers/tokens');
/* eslint-enable @typescript-eslint/no-var-requires */

function handler() {
  return router.routes.find((r: any) => r.actionType === 'spawn-token').handler;
}
function makeSocket() {
  const send = jest.fn();
  return { socketManager: { send }, last: () => send.mock.calls[send.mock.calls.length - 1][0] };
}

let scene: any;
let actor: any;
let combat: any;
let createdTokenSeq: number;

function makeScene() {
  createdTokenSeq = 0;
  return {
    id: 'scene-1',
    grid: { size: 100 },
    dimensions: { sceneX: 0, sceneY: 0, sceneWidth: 2000, sceneHeight: 2000 },
    tokens: { find: jest.fn(() => null) },
    createEmbeddedDocuments: jest.fn(async (_type: string, arr: any[]) =>
      arr.map(d => ({ id: `tok-${createdTokenSeq}`, uuid: `Scene.scene-1.Token.tok-${createdTokenSeq++}`, x: d.x, y: d.y }))
    ),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  scene = makeScene();
  actor = {
    documentName: 'Actor',
    id: 'a1',
    uuid: 'Actor.a1',
    getTokenDocument: jest.fn(async (data: any) => ({ toObject: () => ({ ...data, name: 'Goblin' }) })),
  };
  combat = {
    id: 'combat-1',
    // A Combat document carries the scene it belongs to. A combatant only
    // means something in a combat bound to the same scene.
    scene: { id: 'scene-1' },
    activate: jest.fn(async () => {}),
    createEmbeddedDocuments: jest.fn(async (_t: string, arr: any[]) => arr.map((_c, i) => ({ id: `cbt-${i}` }))),
    rollInitiative: jest.fn(async () => {}),
  };
  (global as any).game = {
    system: { id: 'dnd5e' },
    scenes: { active: scene, get: (id: string) => (id === 'scene-1' ? scene : null) },
    combat,
    users: { get: (id: string) => mockUsers.find(u => u.id === id), find: (fn: any) => mockUsers.find(fn) },
  };
  (global as any).fromUuid = jest.fn(async (uuid: string) => (uuid === 'Actor.a1' ? actor : null));
  (global as any).Combat = { create: jest.fn(async () => combat) };
});

test('spawns count tokens at x/y and returns their uuids', async () => {
  const socket = makeSocket();
  await handler()({ requestId: '1', actorUuid: 'Actor.a1', x: 500, y: 600, count: 3 }, socket);
  const msg = socket.last();
  expect(msg.error).toBeUndefined();
  expect(msg.count).toBe(3);
  expect(msg.tokenUuids).toHaveLength(3);
  const created = scene.createEmbeddedDocuments.mock.calls[0][1];
  expect(created[0]).toMatchObject({ x: 500, y: 600 });
  expect(created[1].x).toBe(600); // offset by one grid square
});

test('placement adjacent to a near token offsets by a grid square', async () => {
  const socket = makeSocket();
  (global as any).fromUuid = jest.fn(async (uuid: string) =>
    uuid === 'Actor.a1' ? actor : { documentName: 'Token', x: 300, y: 400, parent: scene });
  await handler()({ requestId: '2', actorUuid: 'Actor.a1', nearUuid: 'Scene.scene-1.Token.other' }, socket);
  const created = scene.createEmbeddedDocuments.mock.calls[0][1];
  expect(created[0]).toMatchObject({ x: 400, y: 400 });
});

test('a near token on a different scene is refused and no token is made', async () => {
  const socket = makeSocket();
  (global as any).fromUuid = jest.fn(async (uuid: string) =>
    uuid === 'Actor.a1' ? actor : { documentName: 'Token', x: 9000, y: 9000, parent: { id: 'other-scene' } });
  await handler()({ requestId: '2b', actorUuid: 'Actor.a1', nearUuid: 'Scene.other-scene.Token.far' }, socket);
  expect(socket.last().error).toBe('nearUuid token not found on this scene: Scene.other-scene.Token.far');
  expect(scene.createEmbeddedDocuments).not.toHaveBeenCalled();
});

test('an unknown nearUuid does not match a token that has no actor', async () => {
  const socket = makeSocket();
  const orphan = { id: 'orphan', x: 700, y: 800, actor: null };
  scene.tokens.find = jest.fn((fn: any) => [orphan].find(fn) ?? null);
  await handler()({ requestId: '2c', actorUuid: 'Actor.a1', nearUuid: 'Scene.x.Token.typo' }, socket);
  expect(socket.last().error).toBe('nearUuid token not found on this scene: Scene.x.Token.typo');
  expect(scene.createEmbeddedDocuments).not.toHaveBeenCalled();
});

test('a near actor uuid gives the token of that actor on the scene', async () => {
  const socket = makeSocket();
  const pet = { id: 'pet', x: 500, y: 600, actor: { id: 'a2' } };
  scene.tokens.find = jest.fn((fn: any) => [pet].find(fn) ?? null);
  (global as any).fromUuid = jest.fn(async (uuid: string) =>
    uuid === 'Actor.a1' ? actor : { documentName: 'Actor', id: 'a2' });
  await handler()({ requestId: '2d', actorUuid: 'Actor.a1', nearUuid: 'Actor.a2' }, socket);
  expect(scene.createEmbeddedDocuments.mock.calls[0][1][0]).toMatchObject({ x: 600, y: 600 });
});

test('addToCombat adds combatants and rolls initiative', async () => {
  const socket = makeSocket();
  await handler()({ requestId: '3', actorUuid: 'Actor.a1', x: 0, y: 0, count: 2, addToCombat: true, rollInitiative: true, _scopes: ['entity:write', 'encounter:manage'] }, socket);
  expect(combat.createEmbeddedDocuments).toHaveBeenCalledWith('Combatant', [
    { tokenId: 'tok-0', sceneId: 'scene-1' },
    { tokenId: 'tok-1', sceneId: 'scene-1' },
  ]);
  expect(combat.rollInitiative).toHaveBeenCalled();
  expect(socket.last().combatId).toBe('combat-1');
});

test('a combat failure after the tokens exist gives the token uuids with combatError', async () => {
  const socket = makeSocket();
  combat.rollInitiative = jest.fn(async () => { throw new Error('no initiative formula'); });
  await handler()({ requestId: '3x', actorUuid: 'Actor.a1', x: 0, y: 0, count: 2, addToCombat: true, rollInitiative: true, _scopes: ['encounter:manage'] }, socket);
  const msg = socket.last();
  expect(msg.error).toBeUndefined();
  expect(msg).toMatchObject({
    count: 2,
    tokenUuids: ['Scene.scene-1.Token.tok-0', 'Scene.scene-1.Token.tok-1'],
    combatId: 'combat-1',
    combatError: 'no initiative formula',
  });
});

test('a spawn with no combat failure has no combatError field', async () => {
  const socket = makeSocket();
  await handler()({ requestId: '3y', actorUuid: 'Actor.a1', x: 0, y: 0, addToCombat: true, _scopes: ['encounter:manage'] }, socket);
  expect('combatError' in socket.last()).toBe(false);
});

test('creates a combat bound to the target scene when the active one is elsewhere', async () => {
  const socket = makeSocket();
  // The active encounter belongs to a different scene, so its combatant list
  // would never show tokens spawned here.
  combat.scene = { id: 'some-other-scene' };
  const newCombat = {
    id: 'combat-2',
    scene: { id: 'scene-1' },
    activate: jest.fn(async () => {}),
    createEmbeddedDocuments: jest.fn(async (_t: string, arr: any[]) => arr.map((_c, i) => ({ id: `cbt-${i}` }))),
    rollInitiative: jest.fn(async () => {}),
  };
  (global as any).Combat.create = jest.fn(async () => newCombat);

  await handler()({ requestId: '3b', actorUuid: 'Actor.a1', x: 0, y: 0, addToCombat: true, _scopes: ['entity:write', 'encounter:manage'] }, socket);

  expect((global as any).Combat.create).toHaveBeenCalledWith({ scene: 'scene-1' });
  expect(newCombat.activate).toHaveBeenCalled();
  expect(combat.createEmbeddedDocuments).not.toHaveBeenCalled();
  expect(socket.last().combatId).toBe('combat-2');
});

test('reuses the active encounter when it is already on the target scene', async () => {
  const socket = makeSocket();
  await handler()({ requestId: '3c', actorUuid: 'Actor.a1', x: 0, y: 0, addToCombat: true, _scopes: ['entity:write', 'encounter:manage'] }, socket);

  expect((global as any).Combat.create).not.toHaveBeenCalled();
  expect(combat.createEmbeddedDocuments).toHaveBeenCalled();
  expect(socket.last().combatId).toBe('combat-1');
});

test('requires an actor and rejects a non-GM', async () => {
  const socket = makeSocket();
  await handler()({ requestId: '4', actorUuid: 'Actor.missing', x: 0, y: 0 }, socket);
  expect(socket.last().error).toMatch(/not found/);

  await handler()({ requestId: '5', actorUuid: 'Actor.a1', x: 0, y: 0, userId: 'player-id' }, socket);
  expect(socket.last().error).toMatch(/must be a GM/);
});

// The relay asks for encounter:manage before it forwards addToCombat, but a
// batch request can reach the module through a path that skips that check.
test('addToCombat without encounter:manage is refused before anything is created', async () => {
  const socket = makeSocket();

  await handler()({
    requestId: '6',
    actorUuid: 'Actor.a1',
    x: 0,
    y: 0,
    addToCombat: true,
    _scopes: ['entity:write'],
  }, socket);

  expect(socket.last().error).toMatch(/encounter:manage scope is required/);
  expect(scene.createEmbeddedDocuments).not.toHaveBeenCalled();
  expect(combat.createEmbeddedDocuments).not.toHaveBeenCalled();
});

test('addToCombat with encounter:manage creates the combatants', async () => {
  const socket = makeSocket();

  await handler()({
    requestId: '7',
    actorUuid: 'Actor.a1',
    x: 0,
    y: 0,
    addToCombat: true,
    _scopes: ['entity:write', 'encounter:manage'],
  }, socket);

  expect(socket.last().error).toBeUndefined();
  expect(combat.createEmbeddedDocuments).toHaveBeenCalled();
});

test('a spawn with no addToCombat is unaffected by the scope list', async () => {
  const socket = makeSocket();

  await handler()({ requestId: '8', actorUuid: 'Actor.a1', x: 0, y: 0, _scopes: ['entity:write'] }, socket);

  expect(socket.last().error).toBeUndefined();
  expect(scene.createEmbeddedDocuments).toHaveBeenCalled();
});
