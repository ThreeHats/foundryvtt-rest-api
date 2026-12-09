/** Scene gate and document visibility of get-canvas-documents. */
import {
  gmUser,
  playerUser,
  getHandler,
  makeSocket,
  permFor,
  setupFoundryGlobals,
  loggerMock,
  docCollection,
  LIMITED,
  OWNER,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: canvasRouter, canPlayerSeeToken } = require('../src/ts/network/routers/canvas');
/* eslint-enable @typescript-eslint/no-var-requires */

function doc(id: string, fields: Record<string, any> = {}) {
  return { id, ...fields, toObject: () => ({ _id: id }) };
}

const visibleEntry = { testUserPermission: permFor({ 'player-id': LIMITED }) };
const hiddenEntry = { testUserPermission: permFor({}) };

function makeScene(overrides: Record<string, any> = {}) {
  return {
    id: 'scene-1',
    active: false,
    testUserPermission: permFor({ 'gm-id': OWNER, 'player-id': LIMITED }),
    tokens: docCollection([doc('tok-shown'), doc('tok-hidden', { hidden: true })]),
    tiles: docCollection([doc('tile-shown', { hidden: false }), doc('tile-hidden', { hidden: true })]),
    walls: docCollection([doc('wall-1')]),
    notes: docCollection([
      doc('note-free'),
      doc('note-entry-shown', { entry: visibleEntry }),
      doc('note-entry-hidden', { entry: hiddenEntry }),
      doc('note-page-hidden', { entry: visibleEntry, page: hiddenEntry }),
    ]),
    regions: docCollection([
      doc('region-always', { visibility: 2 }),
      doc('region-gm', { visibility: 1 }),
      doc('region-layer', { visibility: 0 }),
    ]),
    ...overrides,
  };
}

function setScenes(scenes: any[]) {
  (global as any).game.scenes = {
    get: jest.fn((id: string) => scenes.find(s => s.id === id)),
    active: scenes.find(s => s.active) ?? null,
  };
}

async function read(data: Record<string, any>) {
  const socket = makeSocket();
  await getHandler(canvasRouter, 'get-canvas-documents')({ requestId: 'r', sceneId: 'scene-1', ...data }, socket);
  return socket.last();
}

const ids = (msg: any) => msg.data.map((d: any) => d._id);

beforeEach(() => {
  jest.clearAllMocks();
  setScenes([makeScene()]);
});

describe('get-canvas-documents for a player-bound request', () => {
  test('leaves out hidden tokens and tiles', async () => {
    expect(ids(await read({ documentType: 'tokens', userId: 'player-id' }))).toEqual(['tok-shown']);
    expect(ids(await read({ documentType: 'tiles', userId: 'player-id' }))).toEqual(['tile-shown']);
  });

  test('leaves out every wall', async () => {
    expect(ids(await read({ documentType: 'walls', userId: 'player-id' }))).toEqual([]);
  });

  test('leaves out notes on a hidden entry or page', async () => {
    expect(ids(await read({ documentType: 'notes', userId: 'player-id' })))
      .toEqual(['note-free', 'note-entry-shown']);
  });

  test('keeps only regions that are visible to everyone', async () => {
    expect(ids(await read({ documentType: 'regions', userId: 'player-id' }))).toEqual(['region-always']);
  });

  test.each([['drawings'], ['templates']])('keeps a hidden document of %s only for the user who made it', async (documentType) => {
    const docs = docCollection([
      doc('own', { hidden: true, author: { id: 'player-id' } }),
      doc('own-old', { hidden: true, user: 'player-id' }),
      doc('of-gm', { hidden: true, author: { id: 'gm-id' } }),
      doc('no-author', { hidden: true }),
      doc('shown', { hidden: false, author: { id: 'gm-id' } }),
    ]);
    setScenes([makeScene({ [documentType]: docs })]);

    expect(ids(await read({ documentType, userId: 'player-id' }))).toEqual(['own', 'own-old', 'shown']);
    expect(ids(await read({ documentType, documentId: 'own', userId: 'player-id' }))).toEqual(['own']);
    const other = await read({ documentType, documentId: 'of-gm', userId: 'player-id' });
    expect(other.error).toBe('Document not found: of-gm');
  });

  test('a hidden tile stays hidden for a user that its data names as the author', async () => {
    setScenes([makeScene({ tiles: docCollection([doc('tile-own', { hidden: true, author: { id: 'player-id' } })]) })]);
    expect(ids(await read({ documentType: 'tiles', userId: 'player-id' }))).toEqual([]);
  });

  test('a documentId that the filter drops gives Document not found', async () => {
    const msg = await read({ documentType: 'tokens', documentId: 'tok-hidden', userId: 'player-id' });
    expect(msg.error).toBe('Document not found: tok-hidden');
    expect(msg.data).toBeNull();

    const wall = await read({ documentType: 'walls', documentId: 'wall-1', userId: 'player-id' });
    expect(wall.error).toBe('Document not found: wall-1');
  });

  test('a visible documentId is returned', async () => {
    const msg = await read({ documentType: 'notes', documentId: 'note-entry-shown', userId: 'player-id' });
    expect(ids(msg)).toEqual(['note-entry-shown']);
  });
});

describe('get-canvas-documents document type', () => {
  test.each([['constructor'], ['toString'], ['doors'], [undefined]])('type %p is not valid', async (documentType) => {
    const msg = await read({ documentType });
    expect(msg.error).toBe(`Invalid document type: ${documentType}`);
  });
});

describe('get-canvas-documents token data', () => {
  const raw = { delta: { system: { attributes: { hp: { value: 3 } } } }, flags: { mod: { secret: 1 } }, x: 5 };
  function token(id: string, actorLevels: Record<string, number> | null) {
    return {
      id,
      actor: actorLevels ? { testUserPermission: permFor(actorLevels) } : null,
      toObject: () => ({ _id: id, ...raw }),
    };
  }
  beforeEach(() => {
    setScenes([makeScene({ tokens: docCollection([
      token('goblin', { 'player-id': LIMITED }),
      token('pet', { 'player-id': 2 }),
      token('orphan', null),
    ]) })]);
  });

  test('a player with no OBSERVER on the actor gets no delta and no flags', async () => {
    const msg = await read({ documentType: 'tokens', userId: 'player-id' });
    expect(msg.data).toEqual([{ _id: 'goblin', x: 5 }, { _id: 'pet', ...raw }, { _id: 'orphan', x: 5 }]);
    const one = await read({ documentType: 'tokens', documentId: 'goblin', userId: 'player-id' });
    expect(one.data).toEqual([{ _id: 'goblin', x: 5 }]);
  });

  test.each([['gm-id'], [undefined]])('userId %s gets the full token data', async (userId) => {
    const msg = await read({ documentType: 'tokens', userId });
    expect(msg.data[0]).toEqual({ _id: 'goblin', ...raw });
  });

  test('a different document type keeps its flags', async () => {
    const tile = { id: 'tile', toObject: () => ({ _id: 'tile', flags: { a: 1 } }) };
    setScenes([makeScene({ tiles: docCollection([tile]) })]);
    const msg = await read({ documentType: 'tiles', userId: 'player-id' });
    expect(msg.data).toEqual([{ _id: 'tile', flags: { a: 1 } }]);
  });
});

describe('get-canvas-documents for a GM or an unclaimed request', () => {
  test.each([['gm-id'], [undefined]])('userId %s sees every document', async (userId) => {
    expect(ids(await read({ documentType: 'tokens', userId }))).toEqual(['tok-shown', 'tok-hidden']);
    expect(ids(await read({ documentType: 'walls', userId }))).toEqual(['wall-1']);
    expect(ids(await read({ documentType: 'notes', userId })))
      .toEqual(['note-free', 'note-entry-shown', 'note-entry-hidden', 'note-page-hidden']);
    expect(ids(await read({ documentType: 'regions', userId })))
      .toEqual(['region-always', 'region-gm', 'region-layer']);
  });
});

describe('get-canvas-documents scene gate', () => {
  const noPlayerAccess = permFor({ 'gm-id': OWNER });

  test('the active scene passes at NONE', async () => {
    setScenes([makeScene({ active: true, testUserPermission: noPlayerAccess })]);
    const msg = await read({ documentType: 'tokens', userId: 'player-id' });
    expect(msg.error).toBeUndefined();
    expect(ids(msg)).toEqual(['tok-shown']);
  });

  test('the active scene passes at NONE with no sceneId', async () => {
    setScenes([makeScene({ active: true, testUserPermission: noPlayerAccess })]);
    const socket = makeSocket();
    await getHandler(canvasRouter, 'get-canvas-documents')(
      { requestId: 'r', documentType: 'tokens', userId: 'player-id' }, socket);
    expect(socket.last().error).toBeUndefined();
  });

  test('an inactive scene at NONE is refused', async () => {
    setScenes([makeScene({ testUserPermission: noPlayerAccess })]);
    const msg = await read({ documentType: 'tokens', userId: 'player-id' });
    expect(msg.error).toMatch(/does not have permission/);
  });

  test('an inactive scene at LIMITED passes', async () => {
    const msg = await read({ documentType: 'tokens', userId: 'player-id' });
    expect(msg.error).toBeUndefined();
  });
});

/**
 * Token vision for a player. Grid 100 px is 5 ft. The eye is at (50, 50).
 * near: 7.5 ft away, far: 72.5 ft away, walled: past the wall at x = 2000.
 */
describe('get-canvas-documents detection filter', () => {
  const owned = permFor({ 'player-id': OWNER });
  const none = permFor({});
  const wall = jest.fn((from: any, to: any) => (from.x < 2000) !== (to.x < 2000));
  let globalLight = false;
  let insideLight: jest.Mock;
  const lit = () => { insideLight = jest.fn(() => true); };

  function eye(fields: Record<string, any> = {}) {
    return doc('eye', { x: 0, y: 0, width: 1, height: 1, actor: { testUserPermission: owned },
      sight: { enabled: true, range: 0 }, detectionModes: [], ...fields });
  }
  function visionScene(eyeDoc: any) {
    return makeScene({
      tokenVision: true,
      grid: { size: 100 },
      dimensions: { size: 100, distance: 5, distancePixels: 20 },
      tokens: docCollection([
        eyeDoc,
        doc('near', { x: 200, y: 0, testUserPermission: none }),
        doc('far', { x: 1500, y: 0, testUserPermission: none }),
        doc('walled', { x: 2500, y: 0, testUserPermission: none }),
      ]),
    });
  }
  async function seen(eyeDoc: any) {
    setScenes([visionScene(eyeDoc)]);
    return ids(await read({ documentType: 'tokens', userId: 'player-id' }));
  }

  beforeEach(() => {
    globalLight = false;
    insideLight = jest.fn(() => false);
    (global as any).CONFIG = { Canvas: {
      polygonBackends: { sight: { testCollision: wall }, move: { testCollision: wall } },
      detectionModes: { basicSight: {}, lightPerception: {}, feelTremor: { walls: false, type: 2 } },
    },
    specialStatusEffects: { INVISIBLE: 'invisible', BLIND: 'blind', BURROW: 'burrow' } };
    (global as any).canvas = {
      ready: true,
      scene: { id: 'scene-1' },
      get environment() { return { globalLightSource: { active: globalLight } }; },
      effects: { testInsideLight: (...args: any[]) => insideLight(...args) },
    };
  });
  afterAll(() => {
    delete (global as any).canvas;
    delete (global as any).CONFIG;
  });

  test('a lit scene shows every token that no wall blocks', async () => {
    lit();
    expect(await seen(eye())).toEqual(['eye', 'near', 'far']);
  });

  test('global light above its darkness threshold lights no token', async () => {
    globalLight = true;
    expect(await seen(eye())).toEqual(['eye']);
    expect(insideLight).toHaveBeenCalled();
  });

  test('in the dark with no darkvision, only the own token shows', async () => {
    expect(await seen(eye())).toEqual(['eye']);
  });

  test('a token inside a light source shows', async () => {
    insideLight = jest.fn((p: any) => p.x === 1550);
    expect(await seen(eye())).toEqual(['eye', 'far']);
  });

  test('darkvision reaches only its range', async () => {
    expect(await seen(eye({ sight: { enabled: true, range: 60 } }))).toEqual(['eye', 'near']);
  });

  test('a mode that ignores walls reaches past them in its range', async () => {
    const tremor = eye({ detectionModes: [{ id: 'feelTremor', enabled: true, range: 200 }] });
    expect(await seen(tremor)).toEqual(['eye', 'near', 'far', 'walled']);
  });

  test('a disabled mode and a see invisibility mode do not count', async () => {
    const modes = [
      { id: 'feelTremor', enabled: false, range: 200 },
      { id: 'seeInvisibility', enabled: true, range: 200 },
    ];
    expect(await seen(eye({ detectionModes: modes }))).toEqual(['eye']);
  });

  test('detection modes as an object keyed by id work', async () => {
    const tremor = eye({ detectionModes: { feelTremor: { enabled: true, range: 200 } } });
    expect(await seen(tremor)).toEqual(['eye', 'near', 'far', 'walled']);
  });

  test('a token with vision off sees nothing, even in global light', async () => {
    lit();
    expect(await seen(eye({ sight: { enabled: false, range: 60 } }))).toEqual(['eye']);
  });

  test('off the canvas of this client, a player gets only their vision tokens', async () => {
    (global as any).canvas.scene = { id: 'other' };
    lit();
    expect(await seen(eye())).toEqual(['eye']);
  });

  test('with no wall backend, a player gets only their vision tokens', async () => {
    (global as any).CONFIG.Canvas.polygonBackends = {};
    lit();
    expect(await seen(eye())).toEqual(['eye']);
  });

  const statuses = (...list: string[]) => ({ hasStatusEffect: (id: string) => list.includes(id) });
  const tremor = { id: 'feelTremor', enabled: true, range: 20 };
  /** The scene of `seen`, with fields added to the near token. */
  async function seenNear(eyeDoc: any, nearFields: Record<string, any>) {
    const scene = visionScene(eyeDoc);
    Object.assign(scene.tokens.contents[1], nearFields);
    setScenes([scene]);
    return ids(await read({ documentType: 'tokens', userId: 'player-id' }));
  }

  test('sight does not detect an invisible token, a mode of a different type does', async () => {
    lit();
    expect(await seenNear(eye({ sight: { enabled: true, range: 60 } }), statuses('invisible'))).toEqual(['eye', 'far']);
    expect(await seenNear(eye({ detectionModes: [tremor] }), statuses('invisible'))).toEqual(['eye', 'near', 'far']);
  });

  test('the see all and see invisibility modes detect an invisible token', async () => {
    const modes = (global as any).CONFIG.Canvas.detectionModes;
    Object.assign(modes, { seeAll: { type: 0 }, seeInvisibility: { type: 0 }, senseInvisibility: { type: 2, walls: false } });
    const withMode = (id: string) => eye({ detectionModes: [{ id, enabled: true, range: 20 }] });
    for (const id of ['seeAll', 'seeInvisibility', 'senseInvisibility']) {
      expect(await seenNear(withMode(id), statuses('invisible'))).toEqual(['eye', 'near']);
    }
    // Only see all detects a token that is not invisible.
    expect(await seen(withMode('seeAll'))).toEqual(['eye', 'near']);
    expect(await seen(withMode('seeInvisibility'))).toEqual(['eye']);
    expect(await seen(withMode('senseInvisibility'))).toEqual(['eye']);
    // A blind eye has no sight mode.
    expect(await seenNear(eye({ ...withMode('seeAll'), ...statuses('blind') }), statuses('invisible'))).toEqual(['eye']);
    expect(await seenNear(eye({ ...withMode('seeInvisibility'), ...statuses('blind') }), statuses('invisible'))).toEqual(['eye']);
  });

  test('a blind eye detects nothing by sight', async () => {
    lit();
    expect(await seen(eye({ sight: { enabled: true, range: 60 }, ...statuses('blind') }))).toEqual(['eye']);
    expect(await seen(eye({ detectionModes: [tremor], ...statuses('blind') }))).toEqual(['eye', 'near']);
  });

  test('a mode that uses walls does not detect a burrowing token, and a burrowing eye has no such mode', async () => {
    lit();
    expect(await seenNear(eye(), statuses('burrow'))).toEqual(['eye', 'far']);
    expect(await seenNear(eye({ detectionModes: [tremor] }), statuses('burrow'))).toEqual(['eye', 'near', 'far']);
    expect(await seen(eye(statuses('burrow')))).toEqual(['eye']);
  });

  test('an eye that a darkness source blinds detects nothing through walls modes', async () => {
    lit();
    const dark = eye({ object: { center: { x: 50, y: 50 }, vision: { blinded: { darkness: true } } } });
    expect(await seen(dark)).toEqual(['eye']);
  });

  test('a mode with no config entry is skipped', async () => {
    const removed = eye({ detectionModes: [{ id: 'moduleSense', enabled: true, range: 200 }] });
    expect(await seen(removed)).toEqual(['eye']);
  });

  test('a token out of the vision angle is not detected', async () => {
    lit();
    // Rotation 0 looks down the y axis. The other tokens are along the x axis.
    expect(await seen(eye({ sight: { enabled: true, range: 0, angle: 90 } }))).toEqual(['eye']);
    expect(await seen(eye({ sight: { enabled: true, range: 0, angle: 90 }, rotation: 270 }))).toEqual(['eye', 'near', 'far']);
    (global as any).CONFIG.Canvas.detectionModes.feelTremor.angle = false;
    expect(await seen(eye({ sight: { enabled: true, range: 0, angle: 90 }, detectionModes: [tremor] }))).toEqual(['eye', 'near']);
  });

  test('canPlayerSeeToken applies the hidden rule and the detection filter of the scene of the token', () => {
    const scene: any = visionScene(eye({ sight: { enabled: true, range: 60 } }));
    const [own, near, far] = scene.tokens.contents;
    for (const t of scene.tokens.contents) t.parent = scene;
    expect([own, near, far].map(t => canPlayerSeeToken(t, playerUser))).toEqual([true, true, false]);
    near.hidden = true;
    expect(canPlayerSeeToken(near, playerUser)).toBe(false);
    expect(canPlayerSeeToken(far, gmUser)).toBe(true);
    expect(canPlayerSeeToken(far, null)).toBe(true);
  });

  test('canPlayerSeeToken gives false for a token with no scene and for a scene that throws', () => {
    expect(canPlayerSeeToken({ id: 'loose' }, playerUser)).toBe(false);
    expect(canPlayerSeeToken(null, playerUser)).toBe(false);
    const broken = { id: 't', parent: { tokenVision: true, get tokens(): any { throw new Error('no tokens'); } } };
    expect(canPlayerSeeToken(broken, playerUser)).toBe(false);
  });

  test('the light test gets the form of the Foundry version', async () => {
    const game = (global as any).game;
    try {
      await seen(eye());
      expect(insideLight).toHaveBeenLastCalledWith({ x: 1550, y: 50 }, 0);
      game.version = '13.348';
      insideLight.mockClear();
      const scene = visionScene(eye());
      scene.tokens.contents[1].elevation = 10;
      setScenes([scene]);
      await read({ documentType: 'tokens', userId: 'player-id' });
      expect(insideLight.mock.calls.find(([p]) => p.x === 250)).toEqual([{ x: 250, y: 50, elevation: 10 }]);
    } finally {
      game.version = '12.331';
    }
  });

  test('a light test that throws or is absent lights no token', async () => {
    insideLight = jest.fn(() => { throw new Error('compatibility failure'); });
    expect(await seen(eye())).toEqual(['eye']);
    delete (global as any).canvas.effects;
    expect(await seen(eye())).toEqual(['eye']);
  });

  test('a wall test that throws blocks each token', async () => {
    lit();
    (global as any).CONFIG.Canvas.polygonBackends.sight = { testCollision: () => { throw new Error('no backend'); } };
    expect(await seen(eye())).toEqual(['eye']);
  });

  test('a hidden token of the player is no vision source', async () => {
    lit();
    expect(await seen(eye({ hidden: true }))).toEqual([]);
  });

  test('a token whose actor the player can only see LIMITED is no vision source', async () => {
    lit();
    const limited = eye({ actor: { testUserPermission: permFor({ 'player-id': LIMITED }) } });
    expect(await seen(limited)).toEqual([]);
  });
});
