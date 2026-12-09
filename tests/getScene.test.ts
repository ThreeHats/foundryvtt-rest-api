/** Embedded collections of get-scene for a player, a GM and an unclaimed request. */
import {
  getHandler,
  makeSocket,
  permFor,
  setupFoundryGlobals,
  loggerMock,
  docCollection,
  LIMITED,
  OBSERVER,
  OWNER,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: sceneRouter } = require('../src/ts/network/routers/scene');
/* eslint-enable @typescript-eslint/no-var-requires */

function doc(id: string, fields: Record<string, any> = {}) {
  return { id, ...fields };
}

const visibleEntry = { testUserPermission: permFor({ 'player-id': LIMITED }) };
const hiddenEntry = { testUserPermission: permFor({}) };
const none = permFor({});

const FIELDS = ['tokens', 'tiles', 'walls', 'notes', 'regions', 'lights', 'levels'];

/** A scene whose class names `levels` as an embedded field, as on v14. */
class FakeScene {
  static metadata = { embedded: { Token: 'tokens', Level: 'levels' } };
  [key: string]: any;

  constructor(fields: Record<string, any> = {}) {
    Object.assign(this, {
      id: 'scene-1',
      name: 'Keep',
      active: false,
      testUserPermission: permFor({ 'gm-id': OWNER, 'player-id': OBSERVER }),
      tokens: docCollection([doc('tok-shown'), doc('assassin', { hidden: true })]),
      tiles: docCollection([doc('tile-shown'), doc('tile-hidden', { hidden: true })]),
      walls: docCollection([doc('secret-door')]),
      notes: docCollection([
        doc('note-free'),
        doc('note-entry-shown', { entry: visibleEntry }),
        doc('note-entry-hidden', { entry: hiddenEntry }),
      ]),
      regions: docCollection([doc('region-always', { visibility: 2 }), doc('region-gm', { visibility: 1 })]),
      lights: docCollection([doc('light-shown'), doc('light-hidden', { hidden: true })]),
      levels: docCollection([doc('level-shown'), doc('level-hidden', { hidden: true })]),
    }, fields);
  }

  toObject() {
    const data: Record<string, any> = { _id: this.id, name: this.name, navName: 'The Keep' };
    for (const field of FIELDS) {
      data[field] = this[field].contents.map((d: any) => ({ _id: d.id, x: d.x ?? 0 }));
    }
    return data;
  }
}

function setScenes(scenes: any[]) {
  (global as any).game.scenes = {
    get: jest.fn((id: string) => scenes.find(s => s.id === id)),
    find: jest.fn((fn: (s: any) => boolean) => scenes.find(fn)),
    contents: scenes,
  };
}

async function getScene(data: Record<string, any>) {
  const socket = makeSocket();
  await getHandler(sceneRouter, 'get-scene')({ requestId: 'r', ...data }, socket);
  return socket.last();
}

const ids = (list: any[]) => list.map((d: any) => d._id);

const PLAYER_VIEW = {
  tokens: ['tok-shown'],
  tiles: ['tile-shown'],
  walls: [],
  notes: ['note-free', 'note-entry-shown'],
  regions: ['region-always'],
  lights: ['light-shown'],
  levels: ['level-shown'],
};

const FULL_VIEW = {
  tokens: ['tok-shown', 'assassin'],
  tiles: ['tile-shown', 'tile-hidden'],
  walls: ['secret-door'],
  notes: ['note-free', 'note-entry-shown', 'note-entry-hidden'],
  regions: ['region-always', 'region-gm'],
  lights: ['light-shown', 'light-hidden'],
  levels: ['level-shown', 'level-hidden'],
};

function view(sceneData: any) {
  return Object.fromEntries(FIELDS.map(f => [f, ids(sceneData[f])]));
}

beforeEach(() => {
  jest.clearAllMocks();
  setScenes([new FakeScene()]);
});

describe('get-scene for a player-bound request', () => {
  test('one scene has only the documents that get-canvas-documents gives', async () => {
    const msg = await getScene({ sceneId: 'scene-1', userId: 'player-id' });
    expect(msg.error).toBeUndefined();
    expect(view(msg.data)).toEqual(PLAYER_VIEW);
    expect(msg.data).toMatchObject({ _id: 'scene-1', name: 'Keep', navName: 'The Keep' });
  });

  test('all: true filters each scene', async () => {
    setScenes([new FakeScene(), new FakeScene({ id: 'scene-2' })]);
    const msg = await getScene({ all: true, userId: 'player-id' });
    expect(msg.data.map(view)).toEqual([PLAYER_VIEW, PLAYER_VIEW]);
  });

  test('an entry with no live document is removed', async () => {
    setScenes([new FakeScene({ tiles: { contents: [doc('tile-shown')] } })]);
    const msg = await getScene({ sceneId: 'scene-1', userId: 'player-id' });
    expect(msg.data.tiles).toEqual([]);
  });

  test('the scenes that a player can read do not change', async () => {
    const limited = new FakeScene({ id: 'scene-2', uuid: 'Scene.scene-2', testUserPermission: permFor({ 'player-id': LIMITED }) });
    const refused = new FakeScene({ id: 'scene-3', active: true, testUserPermission: none });
    setScenes([new FakeScene(), limited, refused]);

    const all = await getScene({ all: true, userId: 'player-id' });
    expect(all.data).toHaveLength(2);
    expect(all.data[1]).toEqual({ uuid: 'Scene.scene-2', name: 'Keep', type: undefined, img: null });

    const one = await getScene({ sceneId: 'scene-3', userId: 'player-id' });
    expect(one.error).toBe("User 'PlayerOne' does not have permission to view this scene");
    expect(one.data).toBeNull();
  });
});

describe('get-scene token data', () => {
  class TokenScene extends FakeScene {
    override toObject() {
      const data = super.toObject();
      data.tokens = data.tokens.map((t: any) => ({ ...t, delta: { hp: 3 }, flags: { mod: 1 } }));
      data.tiles = data.tiles.map((t: any) => ({ ...t, flags: { mod: 1 } }));
      return data;
    }
  }
  beforeEach(() => {
    setScenes([new TokenScene({ tokens: docCollection([
      doc('goblin', { actor: { testUserPermission: none } }),
      doc('pet', { actor: { testUserPermission: permFor({ 'player-id': OBSERVER }) } }),
    ]) })]);
  });

  test('a player with no OBSERVER on the actor gets no delta and no flags', async () => {
    const msg = await getScene({ sceneId: 'scene-1', userId: 'player-id' });
    expect(msg.data.tokens).toEqual([{ _id: 'goblin', x: 0 }, { _id: 'pet', x: 0, delta: { hp: 3 }, flags: { mod: 1 } }]);
    expect(msg.data.tiles[0].flags).toEqual({ mod: 1 });
  });

  test.each([['gm-id'], [undefined]])('userId %s gets the full token data', async (userId) => {
    const msg = await getScene({ sceneId: 'scene-1', userId });
    expect(msg.data.tokens[0]).toEqual({ _id: 'goblin', x: 0, delta: { hp: 3 }, flags: { mod: 1 } });
  });
});

describe('get-scene token detection filter', () => {
  const eye = doc('eye', { x: 0, y: 0, width: 1, height: 1, actor: { testUserPermission: permFor({ 'player-id': OWNER }) },
    sight: { enabled: true, range: 60 }, detectionModes: [] });

  function visionScene() {
    return new FakeScene({
      tokenVision: true,
      grid: { size: 100 },
      dimensions: { size: 100, distance: 5, distancePixels: 20 },
      tokens: docCollection([
        eye,
        doc('near', { x: 200, y: 0, testUserPermission: none }),
        doc('far', { x: 1500, y: 0, testUserPermission: none }),
        doc('assassin', { x: 200, y: 0, hidden: true, testUserPermission: none }),
      ]),
    });
  }

  beforeEach(() => {
    (global as any).CONFIG = { Canvas: {
      polygonBackends: { sight: { testCollision: jest.fn(() => false) } },
      detectionModes: { basicSight: {}, lightPerception: {} },
    } };
    (global as any).canvas = {
      ready: true,
      scene: { id: 'scene-1' },
      environment: { globalLightSource: { active: false } },
      effects: { testInsideLight: jest.fn(() => false) },
    };
    setScenes([visionScene()]);
  });
  afterAll(() => {
    delete (global as any).canvas;
    delete (global as any).CONFIG;
  });

  test('a token out of the range of each sense is removed', async () => {
    const msg = await getScene({ sceneId: 'scene-1', userId: 'player-id' });
    expect(ids(msg.data.tokens)).toEqual(['eye', 'near']);
  });

  test('all: true applies the detection filter', async () => {
    const msg = await getScene({ all: true, userId: 'player-id' });
    expect(ids(msg.data[0].tokens)).toEqual(['eye', 'near']);
  });

  test('off the canvas of this client, a player gets only their vision tokens', async () => {
    (global as any).canvas.scene = { id: 'other' };
    const msg = await getScene({ sceneId: 'scene-1', userId: 'player-id' });
    expect(ids(msg.data.tokens)).toEqual(['eye']);
  });

  test.each([['gm-id'], [undefined]])('userId %s gets each token', async (userId) => {
    const msg = await getScene({ sceneId: 'scene-1', userId });
    expect(ids(msg.data.tokens)).toEqual(['eye', 'near', 'far', 'assassin']);
  });
});

describe('get-scene for a GM or an unclaimed request', () => {
  test.each([['gm-id'], [undefined]])('userId %s gets each document', async (userId) => {
    const one = await getScene({ sceneId: 'scene-1', userId });
    expect(view(one.data)).toEqual(FULL_VIEW);

    const all = await getScene({ all: true, userId });
    expect(all.data.map(view)).toEqual([FULL_VIEW]);
  });
});
