/**
 * scene-screenshot / scene-raw-image: permission checks for claimed users,
 * the token selection and the player view of a render, the restore on capture
 * failure, and the fetch-failure error shape. The capture and fetch steps are stubbed through the exported
 * `captureDeps` seam, so no real canvas or network is needed.
 */
import { setupFoundryGlobals, makeSocket, getHandler, permFor, loggerMock, docCollection, OBSERVER, OWNER, LIMITED } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router, captureDeps } = require('../src/ts/network/routers/sceneImage');
/* eslint-enable @typescript-eslint/no-var-requires */

const screenshot = getHandler(router, 'scene-screenshot');
const rawImage = getHandler(router, 'scene-raw-image');

const realDeps = { ...captureDeps };

let scene: any;
let gmToken: any;
let playerToken: any;

/** Grant per-user scene permission levels (userId -> level). */
function setScenePermissions(levels: Record<string, number>) {
  scene.testUserPermission = permFor(levels);
}

beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(captureDeps, realDeps);

  scene = {
    id: 'scene-1',
    name: 'The Keep',
    background: { src: 'worlds/keep/bg.webp' },
    testUserPermission: permFor({ 'gm-id': 3, 'player-id': OBSERVER }),
  };
  (global as any).game.scenes = docCollection([scene]);

  // The GM client controls its own token. The player owns another.
  gmToken = makeToken('tok-gm', 'GM Token', { 'gm-id': OWNER });
  playerToken = makeToken('tok-player', 'Hero', { 'player-id': OWNER });
  setPlaceables([gmToken, playerToken]);
  (global as any).canvas.tokens.controlled = [gmToken];
});

/** A token placeable whose actor and document grant `levels` (userId -> level). */
function makeToken(id: string, name: string, levels: Record<string, number>, docExtra: Record<string, any> = {}): any {
  return {
    id,
    name,
    visible: true,
    hasSight: true,
    control: jest.fn(function (this: any) { (global as any).canvas.tokens.controlled.push(this); }),
    mesh: { visible: true },
    nameplate: { visible: true },
    bars: { visible: true },
    border: { visible: true },
    effects: { visible: true },
    tooltip: { visible: true },
    actor: { id: `actor-${id}`, uuid: `Actor.actor-${id}`, documentName: 'Actor', testUserPermission: permFor(levels) },
    document: {
      uuid: `Scene.scene-1.Token.${id}`,
      hidden: false,
      displayName: 50,
      displayBars: 50,
      disposition: 1,
      testUserPermission: permFor(levels),
      ...docExtra,
    },
  };
}

function setPlaceables(tokens: any[]) {
  (global as any).canvas = {
    scene: { id: 'scene-1' },
    tokens: {
      controlled: [] as any[],
      placeables: tokens,
      releaseAll: jest.fn(function (this: any) { this.controlled = []; }),
      get: jest.fn((id: string) => tokens.find(t => t.id === id)),
    },
    perception: { update: jest.fn() },
  };
}

describe('scene-screenshot permissions', () => {
  test('denies a claimed user without OBSERVER on the scene', async () => {
    setScenePermissions({ 'gm-id': 3, 'player-id': 0 });
    captureDeps.captureViewport = jest.fn();

    const socket = makeSocket();
    await screenshot({ requestId: 's1', userId: 'player-id', sceneId: 'scene-1', viewport: true }, socket);

    expect(socket.last().error).toMatch(/does not have permission to view scene 'The Keep'/);
    expect(socket.last().imageData).toBeUndefined();
    expect(captureDeps.captureViewport).not.toHaveBeenCalled();
    // The denial happens before any token manipulation
    expect((global as any).canvas.tokens.releaseAll).not.toHaveBeenCalled();
  });

  test('errors on an unknown claimed user', async () => {
    captureDeps.captureViewport = jest.fn();
    const socket = makeSocket();
    await screenshot({ requestId: 's2', userId: 'nobody', sceneId: 'scene-1' }, socket);

    expect(socket.last().error).toMatch(/User not found: nobody/);
    expect(captureDeps.captureViewport).not.toHaveBeenCalled();
  });
});

describe('scene-screenshot token restore', () => {
  test('restores the prior selection when the capture throws', async () => {
    captureDeps.captureViewport = jest.fn().mockRejectedValue(new Error('extract exploded'));

    const socket = makeSocket();
    await screenshot({ requestId: 's3', userId: 'player-id', sceneId: 'scene-1', viewport: true }, socket);

    expect(socket.last().error).toBe('extract exploded');
    expect(playerToken.control).toHaveBeenCalledWith({ releaseOthers: false });
    // Restore ran despite the failure: release, then re-control the GM's token
    const tokens = (global as any).canvas.tokens;
    expect(tokens.releaseAll).toHaveBeenCalledTimes(2);
    expect(gmToken.control).toHaveBeenCalledWith({ releaseOthers: false });
  });

  test('restores the prior selection after a successful capture', async () => {
    captureDeps.captureViewport = jest.fn().mockResolvedValue({ imageData: 'data:image/png;base64,AA', width: 10, height: 10 });

    const socket = makeSocket();
    await screenshot({ requestId: 's4', tokens: 'Hero', sceneId: 'scene-1', viewport: true }, socket);

    expect(socket.last().error).toBeUndefined();
    expect((global as any).canvas.tokens.releaseAll).toHaveBeenCalledTimes(2);
    expect(gmToken.control).toHaveBeenCalledWith({ releaseOthers: false });
  });
});

describe('scene-screenshot capture', () => {
  test('sends the stubbed capture result with the requested format', async () => {
    captureDeps.captureViewport = jest.fn().mockResolvedValue({ imageData: 'data:image/jpeg;base64,QkI=', width: 640, height: 480 });

    const socket = makeSocket();
    await screenshot({ requestId: 's5', sceneId: 'scene-1', viewport: true, format: 'jpeg', quality: 0.5 }, socket);

    expect(socket.last()).toMatchObject({
      type: 'scene-screenshot-result',
      requestId: 's5',
      imageData: 'data:image/jpeg;base64,QkI=',
      mimeType: 'image/jpeg',
      width: 640,
      height: 480,
    });
    expect(socket.last().error).toBeUndefined();
    expect(captureDeps.captureViewport).toHaveBeenCalledWith((global as any).canvas, 'jpeg', 0.5, undefined);
    // The request names no tokens and no user, so the selection stays as it is.
    expect((global as any).canvas.tokens.releaseAll).not.toHaveBeenCalled();
  });

  test('renders a scene that is not the viewed scene offscreen, with no view change', async () => {
    (global as any).canvas.scene.id = 'other-scene';
    captureDeps.captureViewport = jest.fn();
    captureDeps.captureOffscreenScene = jest.fn().mockResolvedValue({ imageData: 'data:image/png;base64,AA', width: 300, height: 200 });

    const socket = makeSocket();
    await screenshot({ requestId: 's6', sceneId: 'scene-1' }, socket);

    expect(socket.last()).toMatchObject({ imageData: 'data:image/png;base64,AA', offscreen: true, width: 300 });
    expect(socket.last().note).toMatch(/No tokens/);
    expect(captureDeps.captureOffscreenScene).toHaveBeenCalledWith(scene, 'png', 0.9, undefined, undefined);
    expect(captureDeps.captureViewport).not.toHaveBeenCalled();
    expect((global as any).canvas.tokens.releaseAll).not.toHaveBeenCalled();
  });

  test('the offscreen render uses Scene#createThumbnail at the scene size', async () => {
    (global as any).canvas.scene.id = 'other-scene';
    scene.dimensions = { sceneWidth: 2000, sceneHeight: 1000 };
    scene.createThumbnail = jest.fn().mockResolvedValue({ thumb: 'data:image/jpeg;base64,BB' });

    const socket = makeSocket();
    await screenshot({ requestId: 's6b', sceneId: 'scene-1', format: 'jpeg', quality: 0.5 }, socket);

    expect(scene.createThumbnail).toHaveBeenCalledWith({ width: 2000, height: 1000, format: 'image/jpeg', quality: 0.5 });
    expect(socket.last()).toMatchObject({ imageData: 'data:image/jpeg;base64,BB', mimeType: 'image/jpeg' });
  });

  test.each([
    [{ width: 800 }, { width: 800, height: 600 }],
    [{ height: 300 }, { width: 400, height: 300 }],
    [{ width: 800, height: 800 }, { width: 800, height: 800 }],
  ])('the offscreen render with %p keeps the shape of the scene', async (request, size) => {
    (global as any).canvas.scene.id = 'other-scene';
    scene.dimensions = { sceneWidth: 4000, sceneHeight: 3000 };
    scene.createThumbnail = jest.fn().mockResolvedValue({ thumb: 'data:image/png;base64,BB' });

    const socket = makeSocket();
    await screenshot({ requestId: 's6c', sceneId: 'scene-1', ...request }, socket);

    expect(scene.createThumbnail.mock.calls[0][0]).toMatchObject(size);
    expect(socket.last()).toMatchObject({ ...size, offscreen: true });
  });

  test.each([
    [{ width: -800 }],
    [{ height: -1 }],
    [{ width: 800, height: 'tall' }],
    [{ width: Infinity }],
  ])('the offscreen render refuses the size %p', async (request) => {
    (global as any).canvas.scene.id = 'other-scene';
    scene.dimensions = { sceneWidth: 4000, sceneHeight: 3000 };
    scene.createThumbnail = jest.fn().mockResolvedValue({ thumb: 'data:image/png;base64,BB' });

    const socket = makeSocket();
    await screenshot({ requestId: 's6d', sceneId: 'scene-1', ...request }, socket);

    expect(socket.last().error).toBe("'width' and 'height' must be positive numbers");
    expect(scene.createThumbnail).not.toHaveBeenCalled();
  });

  test('a player gets no offscreen render of a scene with token vision', async () => {
    (global as any).canvas.scene.id = 'other-scene';
    scene.tokenVision = true;
    captureDeps.captureOffscreenScene = jest.fn();

    const socket = makeSocket();
    await screenshot({ requestId: 's6c', userId: 'player-id', sceneId: 'scene-1' }, socket);

    expect(socket.last().error).toMatch(/uses token vision/);
    expect(captureDeps.captureOffscreenScene).not.toHaveBeenCalled();
  });
});

describe('the scenes a player can view', () => {
  test('a player with no ownership can view the active scene', async () => {
    setScenePermissions({ 'gm-id': 3, 'player-id': 0 });
    scene.active = true;
    captureDeps.captureViewport = jest.fn().mockResolvedValue({ imageData: 'data:image/png;base64,AA', width: 1, height: 1 });

    const socket = makeSocket();
    await screenshot({ requestId: 'v1', userId: 'player-id', sceneId: 'scene-1', viewport: true }, socket);

    expect(socket.last().error).toBeUndefined();
  });

  test('a player with LIMITED can view the scene', async () => {
    setScenePermissions({ 'gm-id': 3, 'player-id': LIMITED });
    captureDeps.captureViewport = jest.fn().mockResolvedValue({ imageData: 'data:image/png;base64,AA', width: 1, height: 1 });

    const socket = makeSocket();
    await screenshot({ requestId: 'v2', userId: 'player-id', sceneId: 'scene-1', viewport: true }, socket);

    expect(socket.last().error).toBeUndefined();
  });

  test('the raw background of a token-vision scene still needs OBSERVER', async () => {
    setScenePermissions({ 'gm-id': 3, 'player-id': 0 });
    scene.active = true;
    scene.tokenVision = true;
    captureDeps.fetchImageAsBase64 = jest.fn();

    const socket = makeSocket();
    await rawImage({ requestId: 'v3', userId: 'player-id', sceneId: 'scene-1' }, socket);

    expect(socket.last().error).toMatch(/full map/);
    expect(captureDeps.fetchImageAsBase64).not.toHaveBeenCalled();
  });
});

describe('scene-screenshot token selection', () => {
  const ok = { imageData: 'data:image/png;base64,AA', width: 10, height: 10 };

  function selected(): string[] {
    return (global as any).canvas.tokens.placeables
      .filter((t: any) => t.control.mock.calls.length > 0)
      .map((t: any) => t.id);
  }

  test('a player view selects tokens the player can OBSERVE, not only OWNER', async () => {
    const ally = makeToken('tok-ally', 'Ally', { 'player-id': OBSERVER });
    const stranger = makeToken('tok-npc', 'Goblin', { 'player-id': LIMITED });
    setPlaceables([gmToken, playerToken, ally, stranger]);
    captureDeps.captureViewport = jest.fn().mockResolvedValue(ok);

    const socket = makeSocket();
    await screenshot({ requestId: 'p1', userId: 'player-id', sceneId: 'scene-1', viewport: true }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(selected()).toEqual(['tok-player', 'tok-ally']);
  });

  test('a hidden token is not selected for a player', async () => {
    const hiddenOwn = makeToken('tok-hidden', 'Sneak', { 'player-id': OWNER }, { hidden: true });
    setPlaceables([playerToken, hiddenOwn]);
    captureDeps.captureViewport = jest.fn().mockResolvedValue(ok);

    const socket = makeSocket();
    await screenshot({ requestId: 'p2', userId: 'player-id', sceneId: 'scene-1', viewport: true }, socket);

    expect(selected()).toEqual(['tok-player']);
  });

  test('tokens from a player keep only the tokens the player can see through', async () => {
    const stranger = makeToken('tok-npc', 'Goblin', { 'player-id': LIMITED });
    setPlaceables([playerToken, stranger]);
    captureDeps.captureViewport = jest.fn().mockResolvedValue(ok);

    const socket = makeSocket();
    await screenshot({ requestId: 'p3', userId: 'player-id', tokens: 'Goblin,Hero', sceneId: 'scene-1', viewport: true }, socket);

    expect(selected()).toEqual(['tok-player']);
  });

  test('actorUuid selects the tokens of that actor, linked by id or synthetic by uuid', async () => {
    const linkedA = makeToken('tok-a', 'Hero A', { 'player-id': OBSERVER }, { actorLink: true });
    const linkedB = makeToken('tok-b', 'Hero B', { 'player-id': OBSERVER }, { actorLink: true });
    linkedB.actor = linkedA.actor;
    setPlaceables([playerToken, linkedA, linkedB]);
    (global as any).fromUuidSync = jest.fn(() => linkedA.actor);
    captureDeps.captureViewport = jest.fn().mockResolvedValue(ok);

    const socket = makeSocket();
    await screenshot({ requestId: 'p4', userId: 'player-id', actorUuid: linkedA.actor.uuid, tokens: 'Hero', sceneId: 'scene-1', viewport: true }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(selected()).toEqual(['tok-a', 'tok-b']);
    delete (global as any).fromUuidSync;
  });

  test('actorUuid matches a synthetic token actor with no fromUuidSync result', async () => {
    const synthetic = makeToken('tok-s', 'Wolf', {});
    synthetic.actor.uuid = 'Scene.scene-1.Token.tok-s.Actor.wolf';
    setPlaceables([gmToken, synthetic]);
    captureDeps.captureViewport = jest.fn().mockResolvedValue(ok);

    const socket = makeSocket();
    await screenshot({ requestId: 'p5', actorUuid: synthetic.actor.uuid, sceneId: 'scene-1', viewport: true }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(selected()).toEqual(['tok-s']);
  });

  test('actorUuid without OBSERVER gives the error of an unknown actor', async () => {
    const stranger = makeToken('tok-npc', 'Goblin', { 'player-id': LIMITED });
    setPlaceables([playerToken, stranger]);
    captureDeps.captureViewport = jest.fn();

    const denied = makeSocket();
    await screenshot({ requestId: 'p6', userId: 'player-id', actorUuid: stranger.actor.uuid, sceneId: 'scene-1', viewport: true }, denied);
    const unknown = makeSocket();
    await screenshot({ requestId: 'p7', userId: 'player-id', actorUuid: 'Actor.nobody', sceneId: 'scene-1', viewport: true }, unknown);

    expect(denied.last().error).toBe(`Actor not found: ${stranger.actor.uuid}`);
    expect(unknown.last().error).toBe('Actor not found: Actor.nobody');
    expect(captureDeps.captureViewport).not.toHaveBeenCalled();
    expect((global as any).canvas.tokens.releaseAll).not.toHaveBeenCalled();
  });

  test('a claimed GM user gets the full view with no selection, and the selection comes back', async () => {
    let duringCapture: any[] | null = null;
    captureDeps.captureViewport = jest.fn(async () => {
      duringCapture = [...(global as any).canvas.tokens.controlled];
      return ok;
    });

    const socket = makeSocket();
    await screenshot({ requestId: 'p8', userId: 'gm-id', sceneId: 'scene-1', viewport: true }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(duringCapture).toEqual([]);
    expect((global as any).canvas.tokens.controlled).toEqual([gmToken]);
    expect(playerToken.control).not.toHaveBeenCalled();
    expect(captureDeps.captureViewport.mock.calls[0][3]).toBeUndefined();
  });

  test('an unclaimed request with no tokens keeps the selection of the GM client', async () => {
    captureDeps.captureViewport = jest.fn().mockResolvedValue(ok);

    await screenshot({ requestId: 'p8b', sceneId: 'scene-1', viewport: true }, makeSocket());

    expect((global as any).canvas.tokens.releaseAll).not.toHaveBeenCalled();
    expect((global as any).canvas.tokens.controlled).toEqual([gmToken]);
  });

  test('an unclaimed request with no matching token is an error, not the full view', async () => {
    captureDeps.captureViewport = jest.fn();

    const byName = makeSocket();
    await screenshot({ requestId: 'p9', tokens: 'Nobody', sceneId: 'scene-1', viewport: true }, byName);
    const byActor = makeSocket();
    (global as any).fromUuidSync = jest.fn(() => ({ id: 'other', uuid: 'Actor.other', documentName: 'Actor' }));
    await screenshot({ requestId: 'p10', actorUuid: 'Actor.other', sceneId: 'scene-1', viewport: true }, byActor);
    delete (global as any).fromUuidSync;

    expect(byName.last().error).toBe('No matching token on the scene');
    expect(byActor.last().error).toBe('No matching token on the scene');
    expect(captureDeps.captureViewport).not.toHaveBeenCalled();
  });

  test('refuses a player with no token on a scene with token vision', async () => {
    scene.tokenVision = true;
    setPlaceables([gmToken]);
    captureDeps.captureViewport = jest.fn();

    const socket = makeSocket();
    await screenshot({ requestId: 'p11', userId: 'player-id', sceneId: 'scene-1', viewport: true }, socket);

    expect(socket.last().error).toBe('No token of this user on the scene can see.');
    expect(captureDeps.captureViewport).not.toHaveBeenCalled();
    expect((global as any).canvas.tokens.releaseAll).not.toHaveBeenCalled();
  });

  test('refuses a player whose tokens have no sight on a scene with token vision', async () => {
    scene.tokenVision = true;
    playerToken.hasSight = false;
    captureDeps.captureViewport = jest.fn();

    const socket = makeSocket();
    await screenshot({ requestId: 'p12', userId: 'player-id', sceneId: 'scene-1', viewport: true }, socket);

    expect(socket.last().error).toBe('No token of this user on the scene can see.');
    expect(captureDeps.captureViewport).not.toHaveBeenCalled();
  });

  test('renders a player view with no selection on a scene with no token vision', async () => {
    scene.tokenVision = false;
    setPlaceables([gmToken]);
    (global as any).canvas.tokens.controlled = [gmToken];
    captureDeps.captureViewport = jest.fn().mockResolvedValue(ok);

    const socket = makeSocket();
    await screenshot({ requestId: 'p13', userId: 'player-id', sceneId: 'scene-1', viewport: true }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(selected()).toEqual(['tok-gm']); // only the restore of the GM selection
    expect(gmToken.control).toHaveBeenCalledTimes(1);
    expect(typeof captureDeps.captureViewport.mock.calls[0][3]).toBe('function');
  });
});

describe('scene-screenshot player view render', () => {
  let layers: Record<string, any>;
  let fog: any;
  let originalCommit: jest.Mock;

  beforeEach(() => {
    const c = (global as any).canvas;
    layers = {};
    for (const name of ['visibility', 'weather', 'effects', 'controls', 'hud', 'interface', 'grid']) {
      layers[name] = { visible: true };
      c[name] = layers[name];
    }
    originalCommit = jest.fn();
    fog = { visible: true, sprite: { visible: true } };
    Object.setPrototypeOf(fog, { commit: originalCommit });
    c.fog = fog;
  });

  /** A capture stub that runs the render hook, then records what is visible. */
  function recordingCapture(seen: Record<string, boolean>, read: () => Record<string, any>) {
    return jest.fn(async (_c: any, _fmt: string, _qual: number, beforeRender?: () => void) => {
      beforeRender?.();
      for (const [key, obj] of Object.entries(read())) seen[key] = obj.visible;
      return { imageData: 'data:image/png;base64,AA', width: 10, height: 10 };
    });
  }

  test('hideOverlays keeps vision and fog in a player view, and hides the explored fog', async () => {
    const seen: Record<string, boolean> = {};
    captureDeps.captureViewport = recordingCapture(seen, () => ({ ...layers, fog, fogSprite: fog.sprite }));

    const socket = makeSocket();
    await screenshot({ requestId: 'v1', userId: 'player-id', sceneId: 'scene-1', viewport: true, hideOverlays: true, showGrid: true }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(seen).toMatchObject({
      visibility: true, fog: true, fogSprite: false,
      weather: false, effects: false, controls: false, hud: false, grid: true,
    });
    expect(fog.sprite.visible).toBe(true);
  });

  test('a player view always hides the controls and the HUD', async () => {
    const seen: Record<string, boolean> = {};
    captureDeps.captureViewport = recordingCapture(seen, () => layers);

    await screenshot({ requestId: 'v2', userId: 'player-id', sceneId: 'scene-1', viewport: true }, makeSocket());

    expect(seen).toMatchObject({ controls: false, hud: false, weather: true, visibility: true });
  });

  test('hideOverlays with no player view still hides vision and fog', async () => {
    const seen: Record<string, boolean> = {};
    captureDeps.captureViewport = recordingCapture(seen, () => ({ ...layers, fog }));

    await screenshot({ requestId: 'v3', sceneId: 'scene-1', viewport: true, hideOverlays: true }, makeSocket());

    expect(seen).toMatchObject({ visibility: false, fog: false, controls: false });
    expect(layers.visibility.visible).toBe(true);
  });

  test('hides what the player does not see, and shows what the player sees', async () => {
    const hiddenNpc = makeToken('tok-hidden', 'Assassin', {}, { hidden: true });
    const npc = makeToken('tok-npc', 'Goblin', {}, { displayName: 50, displayBars: 40 });
    const secret = makeToken('tok-secret', 'Mimic', {}, { disposition: -2 });
    setPlaceables([playerToken, hiddenNpc, npc, secret]);
    const c = (global as any).canvas;
    c.controls = layers.controls;
    c.fog = fog;
    const hiddenTile = { visible: true, mesh: { visible: true }, document: { hidden: true } };
    const tile = { visible: true, mesh: { visible: true }, document: { hidden: false } };
    c.tiles = { placeables: [hiddenTile, tile] };
    const hiddenDrawing = { visible: true, shape: { visible: true }, document: { hidden: true, author: { id: 'gm-id' } } };
    const ownDrawing = { visible: true, shape: { visible: true }, document: { hidden: true, author: { id: 'player-id' } } };
    c.drawings = { placeables: [hiddenDrawing, ownDrawing] };
    const hiddenTemplate = { visible: true, document: { hidden: true, author: { id: 'gm-id' } } };
    c.templates = { placeables: [hiddenTemplate] };
    const gmNote = { visible: true, document: { entry: { testUserPermission: permFor({}) } } };
    const openNote = { visible: true, document: {} };
    c.notes = { placeables: [gmNote, openNote] };

    const seen: Record<string, boolean> = {};
    captureDeps.captureViewport = jest.fn(async (_c: any, _f: string, _q: number, beforeRender?: () => void) => {
      // The player token is controlled in the GM client during the capture.
      c.tokens.controlled = [playerToken];
      beforeRender?.();
      Object.assign(seen, {
        hiddenToken: hiddenNpc.visible, hiddenMesh: hiddenNpc.mesh.visible,
        npcName: npc.nameplate.visible, npcBars: npc.bars.visible, npcBorder: npc.border.visible,
        secretName: secret.nameplate.visible, secretEffects: secret.effects.visible,
        ownName: playerToken.nameplate.visible, ownBars: playerToken.bars.visible, ownBorder: playerToken.border.visible,
        hiddenTile: hiddenTile.visible, hiddenTileMesh: hiddenTile.mesh.visible, tile: tile.visible,
        hiddenDrawing: hiddenDrawing.shape.visible, ownDrawing: ownDrawing.shape.visible,
        hiddenTemplate: hiddenTemplate.visible, gmNote: gmNote.visible, openNote: openNote.visible,
      });
      return { imageData: 'data:image/png;base64,AA', width: 10, height: 10 };
    });

    const socket = makeSocket();
    await screenshot({ requestId: 'v4', userId: 'player-id', sceneId: 'scene-1', viewport: true }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(seen).toEqual({
      hiddenToken: false, hiddenMesh: false,
      npcName: true, npcBars: false, npcBorder: false,
      secretName: false, secretEffects: false,
      ownName: true, ownBars: true, ownBorder: true,
      hiddenTile: false, hiddenTileMesh: false, tile: true,
      hiddenDrawing: false, ownDrawing: true,
      hiddenTemplate: false, gmNote: false, openNote: true,
    });
    // The restore puts every value back.
    expect([hiddenNpc.visible, hiddenNpc.mesh.visible, npc.bars.visible, secret.effects.visible,
      hiddenTile.visible, hiddenDrawing.shape.visible, hiddenTemplate.visible, gmNote.visible]).toEqual(Array(8).fill(true));
  });

  test('hides GM-only regions, the objects of a GM layer and the highlight of a hidden template', async () => {
    const c = (global as any).canvas;
    const gmRegion = { visible: true, document: { visibility: 1 } };
    const layerRegion = { visible: true, document: { visibility: 0 } };
    const openRegion = { visible: true, document: { visibility: 2 } };
    c.regions = { placeables: [gmRegion, layerRegion, openRegion] };
    c.walls = { objects: { visible: true } };
    c.lighting = { objects: { visible: true } };
    c.sounds = { objects: { visible: true } };
    const highlights: Record<string, any> = { 'Template.hidden': { visible: true }, 'Template.own': { visible: true } };
    c.interface = { visible: true, grid: { getHighlightLayer: (id: string) => highlights[id] } };
    c.templates = { placeables: [
      { visible: true, highlightId: 'Template.hidden', document: { hidden: true, author: { id: 'gm-id' } } },
      { visible: true, highlightId: 'Template.own', document: { hidden: true, author: { id: 'player-id' } } },
    ] };
    const read = () => ({
      gmRegion, layerRegion, openRegion,
      walls: c.walls.objects, lights: c.lighting.objects, sounds: c.sounds.objects,
      hiddenHighlight: highlights['Template.hidden'], ownHighlight: highlights['Template.own'],
    });

    const seen: Record<string, boolean> = {};
    captureDeps.captureViewport = recordingCapture(seen, read);
    const socket = makeSocket();
    await screenshot({ requestId: 'v8', userId: 'player-id', sceneId: 'scene-1', viewport: true }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(seen).toEqual({
      gmRegion: false, layerRegion: false, openRegion: true,
      walls: false, lights: false, sounds: false,
      hiddenHighlight: false, ownHighlight: true,
    });
    expect(Object.values(read()).map(o => o.visible)).toEqual(Array(8).fill(true));

    // A GM view keeps them.
    const gmSeen: Record<string, boolean> = {};
    captureDeps.captureViewport = recordingCapture(gmSeen, read);
    await screenshot({ requestId: 'v9', userId: 'gm-id', sceneId: 'scene-1', viewport: true }, makeSocket());
    expect(Object.values(gmSeen)).toEqual(Array(8).fill(true));
  });

  test('the full-scene capture hides the objects again before each tile render', async () => {
    const hiddenNpc = makeToken('tok-hidden', 'Assassin', {}, { hidden: true });
    setPlaceables([playerToken, hiddenNpc]);
    const seen: boolean[] = [];
    captureDeps.captureFullScene = jest.fn(async (...args: any[]) => {
      const beforeRender = args[6];
      for (let i = 0; i < 2; i++) {
        hiddenNpc.visible = true; // a Foundry refresh during the pan
        beforeRender();
        seen.push(hiddenNpc.visible);
      }
      return { imageData: 'data:image/png;base64,AA', width: 10, height: 10 };
    });

    await screenshot({ requestId: 'v5', userId: 'player-id', sceneId: 'scene-1' }, makeSocket());

    expect(seen).toEqual([false, false]);
    expect(hiddenNpc.visible).toBe(true);
  });

  test('a capture that throws restores every hidden object and the fog commit', async () => {
    const hiddenNpc = makeToken('tok-hidden', 'Assassin', {}, { hidden: true });
    setPlaceables([playerToken, hiddenNpc]);
    const c = (global as any).canvas;
    Object.assign(c, layers, { fog });
    let commitDuringCapture: any;
    captureDeps.captureViewport = jest.fn(async (_c: any, _f: string, _q: number, beforeRender?: () => void) => {
      beforeRender?.();
      commitDuringCapture = fog.commit;
      throw new Error('extract exploded');
    });

    const socket = makeSocket();
    await screenshot({ requestId: 'v6', userId: 'player-id', sceneId: 'scene-1', viewport: true, hideOverlays: true }, socket);

    expect(socket.last().error).toBe('extract exploded');
    expect(commitDuringCapture).not.toBe(originalCommit);
    expect(fog.commit).toBe(originalCommit);
    expect(Object.prototype.hasOwnProperty.call(fog, 'commit')).toBe(false);
    expect([hiddenNpc.visible, hiddenNpc.mesh.visible, fog.sprite.visible,
      layers.controls.visible, layers.hud.visible, layers.weather.visible]).toEqual(Array(6).fill(true));
  });

  test('a GM view with no selection leaves the fog commit alone', async () => {
    let commitDuringCapture: any;
    captureDeps.captureViewport = jest.fn(async () => {
      commitDuringCapture = fog.commit;
      return { imageData: 'data:image/png;base64,AA', width: 10, height: 10 };
    });

    await screenshot({ requestId: 'v7', sceneId: 'scene-1', viewport: true }, makeSocket());

    expect(commitDuringCapture).toBe(originalCommit);
  });
});

describe('scene-screenshot player vision check', () => {
  let renderer: any;
  let source: any;

  beforeEach(() => {
    scene.tokenVision = true;
    const c = (global as any).canvas;
    renderer = {
      render: jest.fn(),
      extract: { canvas: () => ({ width: 10, height: 10, toDataURL: () => 'data:image/png;base64,AA' }) },
    };
    c.app = { renderer, stage: {} };
    source = { active: true, object: playerToken };
    c.effects = { visionSources: new Map([['Token.tok-player', source]]) };
    c.perception.applyRenderFlags = jest.fn();
  });

  const REFUSED = /vision of the tokens of this user is not active/;

  test('applies the perception flags after the selection, with no wait for the ticker', async () => {
    const c = (global as any).canvas;
    const order: string[] = [];
    playerToken.control.mockImplementation(() => { order.push('control'); c.tokens.controlled.push(playerToken); });
    c.perception.update.mockImplementation(() => order.push('update'));
    c.perception.applyRenderFlags.mockImplementation(() => order.push('apply'));
    renderer.render.mockImplementation(() => order.push('render'));

    const socket = makeSocket();
    await screenshot({ requestId: 'h1', userId: 'player-id', sceneId: 'scene-1', viewport: true }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(order.slice(0, 4)).toEqual(['control', 'update', 'apply', 'render']);
  });

  test('renders a player view when a selected token has an active vision source', async () => {
    const socket = makeSocket();
    await screenshot({ requestId: 'h2', userId: 'player-id', sceneId: 'scene-1', viewport: true }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(socket.last().imageData).toBe('data:image/png;base64,AA');
    expect(renderer.render).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['no vision source', (c: any) => c.effects.visionSources.clear()],
    ['a vision source that is not active', () => { source.active = false; }],
    ['only the vision source of a token that is not selected', () => { source.object = gmToken; }],
    ['no vision source collection', (c: any) => { delete c.effects; }],
  ])('refuses a player render with %s', async (_name, arrange) => {
    arrange((global as any).canvas);

    const socket = makeSocket();
    await screenshot({ requestId: 'h3', userId: 'player-id', sceneId: 'scene-1', viewport: true }, socket);

    expect(socket.last().error).toMatch(REFUSED);
    expect(socket.last().imageData).toBeUndefined();
    expect(renderer.render).not.toHaveBeenCalled();
    // The restore of the GM selection still runs.
    expect(gmToken.control).toHaveBeenCalledWith({ releaseOthers: false });
  });

  test('the full-scene capture does the check before each tile render', async () => {
    const tiles: number[] = [];
    captureDeps.captureFullScene = jest.fn(async (...args: any[]) => {
      const beforeRender = args[6];
      beforeRender();
      tiles.push(1);
      source.active = false; // the GM releases the token during the pan
      beforeRender();
      tiles.push(2);
      return { imageData: 'data:image/png;base64,AA', width: 10, height: 10 };
    });

    const socket = makeSocket();
    await screenshot({ requestId: 'h4', userId: 'player-id', sceneId: 'scene-1' }, socket);

    expect(tiles).toEqual([1]);
    expect(socket.last().error).toMatch(REFUSED);
  });

  test.each([
    ['the GM opens a different scene', (c: any) => { c.scene = { id: 'other-scene' }; }],
    ['the GM releases the tokens', (c: any) => { c.tokens.controlled = []; }],
    ['the GM selects a different token', (c: any) => { c.tokens.controlled = [gmToken]; }],
    ['the GM adds a token to the selection', (c: any) => { c.tokens.controlled.push(gmToken); }],
  ])('the full-scene capture stops when %s between two tiles', async (_name, change) => {
    const c = (global as any).canvas;
    // The vision source stays active, thus only the state check can stop the capture.
    c.effects.visionSources.set('Token.tok-gm', { active: true, object: gmToken });
    const tiles: number[] = [];
    captureDeps.captureFullScene = jest.fn(async (...args: any[]) => {
      const beforeRender = args[6];
      beforeRender();
      tiles.push(1);
      change(c);
      beforeRender();
      tiles.push(2);
      return { imageData: 'data:image/png;base64,AA', width: 10, height: 10 };
    });

    const socket = makeSocket();
    await screenshot({ requestId: 'h7', userId: 'player-id', sceneId: 'scene-1' }, socket);

    expect(tiles).toEqual([1]);
    expect(socket.last().error).toMatch(/changed during the capture/);
    expect(socket.last().imageData).toBeUndefined();
  });

  describe('the GM client cannot select a token (a layer other than Tokens is active)', () => {
    beforeEach(() => {
      playerToken.control.mockImplementation(() => false);
    });

    test('a player render on a scene with no token vision still gives the image', async () => {
      scene.tokenVision = false;
      const socket = makeSocket();
      await screenshot({ requestId: 'h9b', userId: 'player-id', sceneId: 'scene-1', viewport: true }, socket);

      expect(socket.last().error).toBeUndefined();
      expect(renderer.render).toHaveBeenCalledTimes(1);
    });

    test('a player render on a token-vision scene stops with the cause, and the GM selection comes back', async () => {
      const socket = makeSocket();
      await screenshot({ requestId: 'h9', userId: 'player-id', sceneId: 'scene-1', viewport: true }, socket);

      expect(socket.last().error).toMatch(/cannot select the tokens of this user now: the Tokens layer is not active/);
      expect(socket.last().error).not.toMatch(/changed during the capture/);
      expect(renderer.render).not.toHaveBeenCalled();
      expect(gmToken.control).toHaveBeenCalledWith({ releaseOthers: false });
    });

    test('an unclaimed render with tokens does not change', async () => {
      const socket = makeSocket();
      await screenshot({ requestId: 'h10', sceneId: 'scene-1', viewport: true, tokens: 'Hero' }, socket);

      expect(socket.last().error).toBeUndefined();
      expect(renderer.render).toHaveBeenCalledTimes(1);
    });
  });

  test('a GM render has no check of the selection', async () => {
    const c = (global as any).canvas;
    captureDeps.captureViewport = jest.fn(async (_c: any, _f: string, _q: number, beforeRender?: () => void) => {
      c.tokens.controlled = [];
      beforeRender?.();
      return { imageData: 'data:image/png;base64,AA', width: 10, height: 10 };
    });
    const socket = makeSocket();
    await screenshot({ requestId: 'h8', sceneId: 'scene-1', viewport: true, tokens: 'Hero' }, socket);
    expect(socket.last().error).toBeUndefined();
  });

  test('a player render on a scene with no token vision needs no vision source', async () => {
    scene.tokenVision = false;
    (global as any).canvas.effects.visionSources.clear();

    const socket = makeSocket();
    await screenshot({ requestId: 'h5', userId: 'player-id', sceneId: 'scene-1', viewport: true }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(renderer.render).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['an unclaimed request with tokens', { tokens: 'Hero' }],
    ['an unclaimed request with no tokens', {}],
    ['a claimed GM', { userId: 'gm-id' }],
  ])('%s needs no vision source', async (_name, extra) => {
    (global as any).canvas.effects.visionSources.clear();

    const socket = makeSocket();
    await screenshot({ requestId: 'h6', sceneId: 'scene-1', viewport: true, ...extra }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(renderer.render).toHaveBeenCalledTimes(1);
  });
});

describe('scene-raw-image permissions', () => {
  test('denies a claimed user without OBSERVER on the scene', async () => {
    setScenePermissions({ 'gm-id': 3, 'player-id': 0 });
    captureDeps.fetchImageAsBase64 = jest.fn();

    const socket = makeSocket();
    await rawImage({ requestId: 'r1', userId: 'player-id', sceneId: 'scene-1' }, socket);

    expect(socket.last().error).toMatch(/does not have permission to view scene 'The Keep'/);
    expect(socket.last().data).toBeUndefined();
    expect(captureDeps.fetchImageAsBase64).not.toHaveBeenCalled();
  });

  test('allows a claimed user with OBSERVER on the scene', async () => {
    captureDeps.fetchImageAsBase64 = jest.fn().mockResolvedValue({ imageData: 'data:image/webp;base64,AA', mimeType: 'image/webp' });

    const socket = makeSocket();
    await rawImage({ requestId: 'r2', userId: 'player-id', sceneId: 'scene-1' }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(socket.last().data.imageData).toBe('data:image/webp;base64,AA');
  });
});

describe('scene-raw-image fetch failure', () => {
  afterEach(() => { delete (global as any).fetch; });

  test('a response that is not OK is an error, not a success payload', async () => {
    (global as any).fetch = jest.fn(async () => ({ ok: false, status: 404 }));

    const socket = makeSocket();
    await rawImage({ requestId: 'r3', sceneId: 'scene-1' }, socket);

    const msg = socket.last();
    expect(msg.error).toBe("Could not fetch background image 'worlds/keep/bg.webp': HTTP 404");
    expect(msg.data).toBeUndefined();
    expect(msg.imageData).toBeUndefined();
  });

  test('a fetch that the browser stops gives the path of the image and no imageData', async () => {
    (global as any).fetch = jest.fn(async () => { throw new TypeError('Failed to fetch'); });

    const socket = makeSocket();
    await rawImage({ requestId: 'r3b', sceneId: 'scene-1' }, socket);

    const msg = socket.last();
    expect(msg.error).toBeUndefined();
    expect(msg.data).toEqual({
      sceneId: 'scene-1',
      sceneName: 'The Keep',
      src: 'worlds/keep/bg.webp',
      warning: 'The GM browser could not fetch the image: Failed to fetch',
    });
  });

  test('a player with no right to the map gets no path when the fetch fails', async () => {
    setScenePermissions({ 'gm-id': 3, 'player-id': 0 });
    (global as any).fetch = jest.fn(async () => { throw new TypeError('Failed to fetch'); });

    const socket = makeSocket();
    await rawImage({ requestId: 'r3c', userId: 'player-id', sceneId: 'scene-1' }, socket);

    expect(socket.last().data).toBeUndefined();
    expect(JSON.stringify(socket.last())).not.toContain('bg.webp');
    expect((global as any).fetch).not.toHaveBeenCalled();
  });
});

describe('scene-raw-image capture', () => {
  test('sends the background image as base64 with its metadata', async () => {
    captureDeps.fetchImageAsBase64 = jest.fn().mockResolvedValue({ imageData: 'data:image/webp;base64,QUJD', mimeType: 'image/webp' });

    const socket = makeSocket();
    await rawImage({ requestId: 'r4', sceneId: 'scene-1' }, socket);

    expect(captureDeps.fetchImageAsBase64).toHaveBeenCalledWith('worlds/keep/bg.webp');
    expect(socket.last()).toMatchObject({
      type: 'scene-raw-image-result',
      requestId: 'r4',
      data: {
        sceneId: 'scene-1',
        sceneName: 'The Keep',
        src: 'worlds/keep/bg.webp',
        imageData: 'data:image/webp;base64,QUJD',
        mimeType: 'image/webp',
      },
    });
    expect(socket.last().error).toBeUndefined();
  });

  test('on v14 the level background is read with no use of the deprecated scene.background', async () => {
    captureDeps.fetchImageAsBase64 = jest.fn().mockResolvedValue({ imageData: 'data:image/webp;base64,QUJD', mimeType: 'image/webp' });
    const shim = jest.fn(() => ({ src: 'worlds/keep/level.webp' }));
    Object.defineProperty(scene, 'background', { get: shim, configurable: true });
    scene.firstLevel = { background: { src: 'worlds/keep/level.webp' } };

    const socket = makeSocket();
    await rawImage({ requestId: 'r4b', sceneId: 'scene-1' }, socket);

    expect(socket.last().data.src).toBe('worlds/keep/level.webp');
    expect(shim).not.toHaveBeenCalled();
  });

  test('errors when the scene has no background image', async () => {
    scene.background = undefined;
    scene.img = undefined;
    captureDeps.fetchImageAsBase64 = jest.fn();

    const socket = makeSocket();
    await rawImage({ requestId: 'r5', sceneId: 'scene-1' }, socket);

    expect(socket.last().error).toMatch(/has no background image/);
    expect(captureDeps.fetchImageAsBase64).not.toHaveBeenCalled();
  });
});

test('the request body with its scope list does not go to the log', async () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { ModuleLogger } = require('../src/ts/utils/logger');
  await screenshot({ requestId: 'l1', sceneId: 'nope', _scopes: ['scene:read'] }, makeSocket());
  await rawImage({ requestId: 'l2', sceneId: 'nope', _scopes: ['scene:read'] }, makeSocket());
  expect(ModuleLogger.info).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(ModuleLogger.info.mock.calls)).not.toContain('scene:read');
});
