/**
 * move-token: the token lookup must stay inside the requested scene, and a
 * waypoint path must stay short enough to answer inside the relay timeout.
 */
import {
  docCollection,
  getHandler,
  gmUser,
  makeSocket,
  setupFoundryGlobals,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: canvasRouter } = require('../src/ts/network/routers/canvas');
const { findSceneToken } = require('../src/ts/utils/sceneTokens');
/* eslint-enable @typescript-eslint/no-var-requires */

let sceneA: any;
let sceneB: any;
let tokenA: any;
let tokenB: any;

function makeToken(id: string, name: string, sceneId: string, actorId: string) {
  return {
    documentName: 'Token',
    id,
    name,
    uuid: `Scene.${sceneId}.Token.${id}`,
    x: 0,
    y: 0,
    actor: { id: actorId },
    update: jest.fn().mockResolvedValue(undefined),
    parent: null as any,
  };
}

function makeScene(id: string, tokens: any[]) {
  const scene: any = { id, name: `Scene ${id}`, tokens: docCollection(tokens) };
  for (const token of tokens) token.parent = scene;
  return scene;
}

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.user = { ...gmUser };

  tokenA = makeToken('tok-a', 'Goblin', 'scene-a', 'actor-a');
  tokenB = makeToken('tok-b', 'Goblin', 'scene-b', 'actor-b');
  sceneA = makeScene('scene-a', [tokenA]);
  sceneB = makeScene('scene-b', [tokenB]);

  (global as any).game.scenes = {
    get: jest.fn((id: string) => [sceneA, sceneB].find(s => s.id === id)),
    active: sceneA,
  };
  (global as any).fromUuid = jest.fn(async (uuid: string) => {
    if (uuid === tokenA.uuid) return tokenA;
    if (uuid === tokenB.uuid) return tokenB;
    if (uuid === 'Actor.actor-a') return { documentName: 'Actor', id: 'actor-a' };
    if (uuid === 'Actor.actor-b') return { documentName: 'Actor', id: 'actor-b' };
    return null;
  });
});

const move = (data: Record<string, any>, socket: any) =>
  getHandler(canvasRouter, 'move-token')({ requestId: 'r1', ...data }, socket);

describe('findSceneToken stays inside the given scene', () => {
  test('a token uuid from another scene does not match', async () => {
    expect(await findSceneToken(sceneA, tokenB.uuid)).toBeNull();
  });

  test('a token uuid on the scene matches', async () => {
    expect(await findSceneToken(sceneA, tokenA.uuid)).toBe(tokenA);
  });

  test('an actor uuid matches only a token on the scene', async () => {
    expect(await findSceneToken(sceneA, 'Actor.actor-a')).toBe(tokenA);
    expect(await findSceneToken(sceneA, 'Actor.actor-b')).toBeNull();
  });

  test('a name matches only a token on the scene', async () => {
    expect(await findSceneToken(sceneA, undefined, 'goblin')).toBe(tokenA);
    expect(await findSceneToken(makeScene('scene-c', []), undefined, 'goblin')).toBeNull();
  });
});

describe('move-token scene scoping', () => {
  test('a token uuid from another scene is refused and nothing moves', async () => {
    const socket = makeSocket();

    await move({ sceneId: 'scene-a', uuid: tokenB.uuid, x: 100, y: 200 }, socket);

    expect(socket.last().error).toMatch(/Token not found on scene scene-a/);
    expect(tokenB.update).not.toHaveBeenCalled();
    expect(tokenA.update).not.toHaveBeenCalled();
  });

  test('a token uuid on the requested scene moves and reports that scene', async () => {
    const socket = makeSocket();

    await move({ sceneId: 'scene-a', uuid: tokenA.uuid, x: 100, y: 200, animate: false }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(tokenA.update).toHaveBeenCalledWith({ x: 100, y: 200 }, { animate: false });
    expect(socket.last().data).toMatchObject({ tokenUuid: tokenA.uuid, sceneId: 'scene-a' });
  });

  test('with no sceneId, a token uuid selects the scene of the token', async () => {
    const socket = makeSocket();

    await move({ uuid: tokenB.uuid, x: 100, y: 200, animate: false }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(tokenB.update).toHaveBeenCalledWith({ x: 100, y: 200 }, { animate: false });
    expect(socket.last().data).toMatchObject({ tokenUuid: tokenB.uuid, sceneId: 'scene-b' });
  });

  test('with no sceneId, an actor uuid and a name use the active scene', async () => {
    const socket = makeSocket();

    await move({ uuid: 'Actor.actor-b', x: 10, y: 10 }, socket);
    expect(socket.last().error).toMatch(/Token not found on scene scene-a/);

    await move({ name: 'Goblin', x: 5, y: 6, animate: false }, socket);
    expect(tokenA.update).toHaveBeenCalledWith({ x: 5, y: 6 }, { animate: false });
    expect(tokenB.update).not.toHaveBeenCalled();
  });

  test('an actor uuid whose token is on another scene is refused', async () => {
    const socket = makeSocket();

    await move({ sceneId: 'scene-a', uuid: 'Actor.actor-b', x: 10, y: 10 }, socket);

    expect(socket.last().error).toMatch(/Token not found on scene scene-a/);
    expect(tokenB.update).not.toHaveBeenCalled();
  });

  test('a name matches only on the requested scene', async () => {
    const socket = makeSocket();

    await move({ sceneId: 'scene-b', name: 'Goblin', x: 5, y: 6, animate: false }, socket);

    expect(tokenB.update).toHaveBeenCalledWith({ x: 5, y: 6 }, { animate: false });
    expect(tokenA.update).not.toHaveBeenCalled();
  });
});

describe('move-token waypoint cap', () => {
  const path = (count: number) =>
    Array.from({ length: count }, (_unused, i) => ({ x: i, y: i }));

  test('a path over the cap is refused before the token moves', async () => {
    const socket = makeSocket();

    await move({ sceneId: 'scene-a', uuid: tokenA.uuid, x: 1, y: 1, waypoints: path(51) }, socket);

    expect(socket.last().error).toMatch(/Too many waypoints: 51.*maximum of 50/s);
    expect(tokenA.update).not.toHaveBeenCalled();
  });

  test.each([[{ x: 'a', y: 2 }], [null], [{ x: 1 }]])('a bad waypoint %p stops the request before the token moves', async (bad) => {
    const socket = makeSocket();

    await move(
      { sceneId: 'scene-a', uuid: tokenA.uuid, x: 1, y: 1, waypoints: [{ x: 0, y: 0 }, bad, { x: 2, y: 2 }], animate: false },
      socket
    );

    expect(socket.last().error).toBe('Each waypoint must have x and y coordinates');
    expect(tokenA.update).not.toHaveBeenCalled();
  });

  test('a path over the cap runs with animate false', async () => {
    const socket = makeSocket();

    await move(
      { sceneId: 'scene-a', uuid: tokenA.uuid, x: 1, y: 1, waypoints: path(51), animate: false },
      socket
    );

    expect(socket.last().error).toBeUndefined();
    expect(tokenA.update).toHaveBeenCalledTimes(52);
  });

  test('a path at the cap runs', async () => {
    const socket = makeSocket();

    await move(
      { sceneId: 'scene-a', uuid: tokenA.uuid, x: 1, y: 1, waypoints: path(50), animate: false },
      socket
    );

    expect(socket.last().error).toBeUndefined();
    expect(tokenA.update).toHaveBeenCalledTimes(51); // 50 waypoints plus the destination
  });
});
