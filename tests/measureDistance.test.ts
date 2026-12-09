/** measure-distance: what token a player-bound request can resolve. */
import {
  docCollection,
  getHandler,
  makeSocket,
  permFor,
  setupFoundryGlobals,
  loggerMock,
  LIMITED,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: canvasRouter } = require('../src/ts/network/routers/canvas');
/* eslint-enable @typescript-eslint/no-var-requires */

let scene: any;

function token(id: string, name: string, fields: Record<string, any> = {}) {
  return { documentName: 'Token', id, name, uuid: `Scene.scene-1.Token.${id}`, x: 0, y: 0, actor: { id: `actor-${id}` }, ...fields };
}

function setScene(fields: Record<string, any> = {}) {
  const tokens = [
    token('assassin', 'Assassin', { hidden: true, x: 1234, y: 987 }),
    token('guard-hidden', 'Guard', { hidden: true, x: 900, y: 900 }),
    token('guard', 'Guard', { x: 300, y: 400 }),
  ];
  scene = {
    id: 'scene-1',
    active: false,
    grid: { size: 100, distance: 5, units: 'ft' },
    testUserPermission: permFor({ 'player-id': LIMITED }),
    tokens: docCollection(tokens),
    ...fields,
  };
  for (const t of tokens) (t as any).parent = scene;
  (global as any).game.scenes = { get: jest.fn((id: string) => (id === 'scene-1' ? scene : undefined)), active: null };
  (global as any).fromUuid = jest.fn(async (uuid: string) => tokens.find(t => t.uuid === uuid) ?? null);
}

async function measure(data: Record<string, any>) {
  const socket = makeSocket();
  await getHandler(canvasRouter, 'measure-distance')(
    { requestId: 'm', sceneId: 'scene-1', originX: 0, originY: 0, ...data }, socket);
  return socket.last();
}

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).canvas = undefined;
  setScene();
});

describe('measure-distance for a player-bound request', () => {
  test('a hidden token gives the text of an unknown token', async () => {
    const byName = await measure({ userId: 'player-id', targetName: 'assassin' });
    expect(byName.error).toBe('Target token not found: assassin');
    expect(byName.data).toBeUndefined();

    const byUuid = await measure({ userId: 'player-id', targetUuid: 'Scene.scene-1.Token.assassin' });
    expect(byUuid.error).toBe('Target token not found: Scene.scene-1.Token.assassin');

    const origin = await measure({
      userId: 'player-id', originX: undefined, originName: 'assassin', targetX: 0, targetY: 0,
    });
    expect(origin.error).toBe('Origin token not found: assassin');
  });

  test('a name matches the token that the player can see', async () => {
    const msg = await measure({ userId: 'player-id', targetName: 'guard' });
    expect(msg.error).toBeUndefined();
    expect(msg.data.target).toEqual({ x: 300, y: 400 });
    expect(msg.data.distance).toBe(25);
  });

  test('a scene that the player cannot view is refused', async () => {
    setScene({ testUserPermission: permFor({}) });
    const msg = await measure({ userId: 'player-id', targetName: 'guard' });
    expect(msg.error).toBe("User 'PlayerOne' does not have permission to view this scene's documents");
  });

  test('the active scene passes with no permission', async () => {
    setScene({ active: true, testUserPermission: permFor({}) });
    const msg = await measure({ userId: 'player-id', targetName: 'guard' });
    expect(msg.data.target).toEqual({ x: 300, y: 400 });
  });

  test('a token out of detection gives the text of an unknown token', async () => {
    // Off the canvas of this client, the detection filter gives only the vision tokens of the player.
    setScene({ tokenVision: true });
    const msg = await measure({ userId: 'player-id', targetName: 'guard' });
    expect(msg.error).toBe('Target token not found: guard');
  });
});

describe('measure-distance for a GM or an unclaimed request', () => {
  test.each([['gm-id'], [undefined]])('userId %s resolves a hidden token', async (userId) => {
    setScene({ testUserPermission: permFor({}) });
    const msg = await measure({ userId, targetName: 'assassin' });
    expect(msg.error).toBeUndefined();
    expect(msg.data.target).toEqual({ x: 1234, y: 987 });
  });
});

describe('measure-distance with no sceneId', () => {
  const GUARD = 'Scene.scene-1.Token.guard';
  const ASSASSIN = 'Scene.scene-1.Token.assassin';
  const byUuid = (data: Record<string, any>) =>
    measure({ sceneId: undefined, originX: undefined, targetX: 0, targetY: 0, ...data });

  /** A token on a second scene. The second scene is the active scene. */
  function addOtherScene() {
    const far: any = token('far', 'Far', { uuid: 'Scene.scene-2.Token.far', x: 50, y: 50 });
    const other = { id: 'scene-2', active: true, grid: scene.grid, tokens: docCollection([far]) };
    far.parent = other;
    const known = (global as any).fromUuid;
    (global as any).fromUuid = jest.fn(async (uuid: string) => (uuid === far.uuid ? far : known(uuid)));
    (global as any).game.scenes.active = other;
    return far;
  }

  test('a token uuid selects the scene of the token', async () => {
    const msg = await byUuid({ originUuid: ASSASSIN, targetX: undefined, targetUuid: GUARD });
    expect(msg.error).toBeUndefined();
    expect(msg.data).toMatchObject({ origin: { x: 1234, y: 987 }, target: { x: 300, y: 400 }, sceneId: 'scene-1' });
  });

  test('a target uuid selects the scene when the origin is a point', async () => {
    const msg = await measure({ sceneId: undefined, targetUuid: GUARD });
    expect(msg.data).toMatchObject({ target: { x: 300, y: 400 }, sceneId: 'scene-1' });
  });

  test('a target token on a different scene than the origin token is refused', async () => {
    const far = addOtherScene();
    const msg = await byUuid({ originUuid: GUARD, targetX: undefined, targetUuid: far.uuid });
    expect(msg.error).toBe(`Target token not found: ${far.uuid}`);
  });

  test('a token uuid of a different scene than the sceneId is refused', async () => {
    const far = addOtherScene();
    const msg = await byUuid({ sceneId: 'scene-1', originUuid: far.uuid });
    expect(msg.error).toBe(`Origin token not found: ${far.uuid}`);
  });

  test('a player uses the scene of a token that the player can read', async () => {
    addOtherScene();
    const msg = await byUuid({ userId: 'player-id', originUuid: GUARD });
    expect(msg.data).toMatchObject({ origin: { x: 300, y: 400 }, sceneId: 'scene-1' });
  });

  test('for a player, a token that the player cannot read gives the reply of an unknown token', async () => {
    addOtherScene();
    const unknown = await byUuid({ userId: 'player-id', originUuid: 'Scene.scene-1.Token.none' });
    expect(unknown.error).toBe('Origin token not found: Scene.scene-1.Token.none');

    const hidden = await byUuid({ userId: 'player-id', originUuid: ASSASSIN });
    expect(hidden.error).toBe(`Origin token not found: ${ASSASSIN}`);

    setScene({ testUserPermission: permFor({}) });
    addOtherScene();
    const noScene = await byUuid({ userId: 'player-id', originUuid: GUARD });
    expect(noScene.error).toBe(`Origin token not found: ${GUARD}`);
  });
});

describe('measure-distance grid', () => {
  const viewGrid = { measureDistance: jest.fn(() => 111), measurePath: jest.fn(() => ({ distance: 111 })) };

  test('a scene that the GM client does not show uses its own grid', async () => {
    (global as any).canvas = { scene: { id: 'other' }, grid: viewGrid };
    const measurePath = jest.fn(() => ({ distance: 42 }));
    setScene({ grid: { size: 50, distance: 5, units: 'm', measurePath } });
    const msg = await measure({ targetX: 300, targetY: 400 });
    expect(msg.data).toMatchObject({ distance: 42, units: 'm' });
    expect(measurePath).toHaveBeenCalledWith([{ x: 0, y: 0 }, { x: 300, y: 400 }]);
    expect(viewGrid.measureDistance).not.toHaveBeenCalled();
  });

  test('with no grid API on that scene, the result comes from the grid scale of that scene', async () => {
    (global as any).canvas = { scene: { id: 'other' }, grid: viewGrid };
    const msg = await measure({ targetX: 300, targetY: 400 });
    expect(msg.data.distance).toBe(25);
    expect(viewGrid.measureDistance).not.toHaveBeenCalled();
  });

  test('the scene in view uses the canvas grid', async () => {
    (global as any).canvas = { scene: { id: 'scene-1' }, grid: viewGrid };
    const msg = await measure({ targetX: 300, targetY: 400 });
    expect(msg.data.distance).toBe(111);
  });
});

test('the request body with its scope list does not go to the log', async () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { ModuleLogger } = require('../src/ts/utils/logger');
  await measure({ targetX: 3, targetY: 4, _scopes: ['canvas:read'] });
  await getHandler(canvasRouter, 'move-token')(
    { requestId: 'mv', sceneId: 'scene-1', name: 'Guard', x: 1, y: 1, _scopes: ['canvas:write'] }, makeSocket());
  const logged = JSON.stringify(ModuleLogger.info.mock.calls);
  expect(ModuleLogger.info).toHaveBeenCalledTimes(2);
  expect(logged).not.toContain('canvas:');
});
