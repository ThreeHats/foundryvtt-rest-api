/**
 * Fog region editing (fog-reveal / fog-hide). The module repaints the stored
 * FogExploration image with an offscreen 2D canvas (white = explored,
 * black = unexplored), then updates or creates the document per user.
 * Tests inject a stub canvas factory: jsdom cannot decode images or encode
 * webp, so the factory seam keeps the production path clean.
 */
import { gmUser, playerUser, mockUsers, makeSocket, loggerMock, fogLoadStub } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

(global as any).Hooks = {
  once: jest.fn((_event: string, cb: () => void) => cb()),
  on: jest.fn(),
  callAll: jest.fn(),
};

const scenes: any[] = [
  // res = 1 (max dimension under 4096)
  { id: 'scene-1', name: 'The Keep', dimensions: { sceneX: 100, sceneY: 200, sceneWidth: 2000, sceneHeight: 1500 } },
  // res = 4096 / 8192 = 0.5
  { id: 'scene-2', name: 'The Caves', dimensions: { sceneX: 0, sceneY: 0, sceneWidth: 8192, sceneHeight: 4096 } },
];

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
  scenes: {
    get: jest.fn((id: string) => scenes.find(s => s.id === id)),
    contents: scenes,
    viewed: scenes[0],
  },
  socket: { emit: jest.fn(), on: jest.fn() },
  // Every fog write goes through this collection: Foundry can answer a load with
  // a dropped record, and a write to it throws, so the router reads first.
  collections: {
    get: jest.fn((name: string) => (name === 'FogExploration' ? fogCollection : undefined)),
  },
};

// Foundry caches only this user's exploration. The router puts another user's
// record in the collection itself, because every write goes through it.
let registeredFog: Record<string, any>;
const fogCollection = {
  get: jest.fn((id: string) =>
    Object.values(fogDocs).find((d: any) => d.id === id) ?? registeredFog[id]),
  set: jest.fn((id: string, doc: any) => { registeredFog[id] = doc; }),
  filter: jest.fn((fn: (d: any) => boolean) => Object.values(registeredFog).filter(fn)),
  delete: jest.fn((id: string) => { delete registeredFog[id]; }),
};

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: fogRouter, setFogCanvasFactory, handleFogRefresh } = require('../src/ts/network/routers/fog');
const { moduleId } = require('../src/ts/constants');
/* eslint-enable @typescript-eslint/no-var-requires */

const reveal = fogRouter.routes.find((r: any) => r.actionType === 'fog-reveal')!.handler;
const hide = fogRouter.routes.find((r: any) => r.actionType === 'fog-hide')!.handler;

// The ready hook runs at import time (the Hooks mock invokes callbacks), so the
// listener is captured here, before clearAllMocks wipes the call record.
const fogSocketListener = ((global as any).game.socket.on as jest.Mock).mock.calls
  .find((call: any[]) => call[0] === `module.${moduleId}`)?.[1];

/** Key a stored exploration record by scene+user, as Foundry does. */
function key(sceneId: string, userId: string) {
  return `${sceneId}:${userId}`;
}

interface Op {
  op: string;
  fillStyle?: string;
  args?: any[];
}

/** A recording stand-in for the offscreen canvas + image decode. */
function makeStubFactory() {
  const ops: Op[] = [];
  const ctx: any = {
    fillStyle: '',
    fillRect: jest.fn((...args: any[]) => ops.push({ op: 'fillRect', fillStyle: ctx.fillStyle, args })),
    drawImage: jest.fn((...args: any[]) => ops.push({ op: 'drawImage', args })),
    beginPath: jest.fn(() => ops.push({ op: 'beginPath' })),
    moveTo: jest.fn((...args: any[]) => ops.push({ op: 'moveTo', args })),
    lineTo: jest.fn((...args: any[]) => ops.push({ op: 'lineTo', args })),
    closePath: jest.fn(() => ops.push({ op: 'closePath' })),
    arc: jest.fn((...args: any[]) => ops.push({ op: 'arc', fillStyle: ctx.fillStyle, args })),
    fill: jest.fn(() => ops.push({ op: 'fill', fillStyle: ctx.fillStyle })),
  };
  const toDataURL = jest.fn(() => 'data:image/webp;base64,STUB');
  const canvasEl: any = { width: 0, height: 0, getContext: jest.fn(() => ctx), toDataURL };
  const factory = {
    createCanvas: jest.fn((w: number, h: number) => {
      canvasEl.width = w;
      canvasEl.height = h;
      return canvasEl;
    }),
    loadImage: jest.fn(async (src: string) => ({ src, width: 16, height: 16 })),
  };
  return { factory, ctx, ops, toDataURL, canvasEl };
}

let stub: ReturnType<typeof makeStubFactory>;
let fogDocs: Record<string, any>;
let load: jest.Mock;
let create: jest.Mock;
let dbGet: jest.Mock;
let levelDocs: any[];

/** A v14 record: one for each (scene, user, level). */
function levelDoc(sceneId: string, userId: string, level: string) {
  return {
    id: `fog-${sceneId}-${userId}-${level}`,
    scene: { id: sceneId },
    user: { id: userId },
    level,
    explored: `data:image/png;base64,OLD-${level}`,
    update: jest.fn(async () => undefined),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  registeredFog = {};
  delete scenes[0]._view;
  delete scenes[1]._view;
  delete scenes[0].initialLevel;
  delete scenes[1].initialLevel;

  (global as any).canvas = {
    ready: true,
    scene: { id: 'scene-1' },
    fog: { save: jest.fn(), load: jest.fn().mockResolvedValue(undefined), reset: jest.fn() },
    perception: { update: jest.fn() },
  };

  // Both users have explored both scenes.
  fogDocs = {};
  for (const s of scenes) {
    for (const u of mockUsers) {
      const k = key(s.id, u.id);
      fogDocs[k] = {
        id: `fog-${k}`,
        explored: `data:image/png;base64,OLD-${k}`,
        update: jest.fn(async () => undefined),
      };
    }
  }
  // The stub refuses id strings: FogExploration.load reads fields off the
  // documents it gets, so a string answers null on v12, v13 and v14.
  load = fogLoadStub((sceneId, userId) => fogDocs[key(sceneId, userId)]);
  create = jest.fn(async () => ({}));
  // The v14 server answers a query without `level` with the record of each level.
  levelDocs = [];
  dbGet = jest.fn(async (_cls: any, { query }: any) =>
    levelDocs.filter(d => d.scene.id === query.scene && d.user.id === query.user));
  (global as any).foundry = {
    documents: { FogExploration: { load, create, database: { get: dbGet }, schema: { fields: { explored: {} } } } },
  };

  stub = makeStubFactory();
  setFogCanvasFactory(stub.factory);
});

afterAll(() => setFogCanvasFactory(null));

describe('painting', () => {
  test('reveal with a circle paints white at scene-rect offsets and updates the doc', async () => {
    const socket = makeSocket();
    await reveal({ requestId: 'r1', users: ['PlayerOne'], circle: { x: 600, y: 700, radius: 250 } }, socket);

    const msg = socket.last();
    expect(msg.error).toBeUndefined();
    expect(msg).toMatchObject({
      sceneId: 'scene-1',
      action: 'reveal',
      usersUpdated: ['player-id'],
      usersCreated: [],
      failed: [],
    });

    // Canvas sized to the scene rect at res = 1.
    expect(stub.factory.createCanvas).toHaveBeenCalledWith(2000, 1500);
    // (600 - sceneX 100, 700 - sceneY 200) * res 1.
    const arc = stub.ops.find(o => o.op === 'arc')!;
    expect(arc.args!.slice(0, 3)).toEqual([500, 500, 250]);
    const fill = stub.ops.find(o => o.op === 'fill')!;
    expect(fill.fillStyle).toBe('#ffffff');

    const doc = fogDocs[key('scene-1', 'player-id')];
    expect(doc.update).toHaveBeenCalledWith(
      { explored: 'data:image/webp;base64,STUB', timestamp: expect.any(Number) },
      { loadFog: false }
    );
    // Documents, not ids. An id string makes Foundry answer null, and the
    // reveal then writes a second document instead of editing the stored one.
    expect(load).toHaveBeenCalledWith({ scene: scenes[0], user: playerUser });
  });

  test('draws the black ground, then the old exploration, then the region', async () => {
    const socket = makeSocket();
    await reveal({ requestId: 'r2', users: ['PlayerOne'], circle: { x: 600, y: 700, radius: 250 } }, socket);

    expect(stub.factory.loadImage).toHaveBeenCalledWith(`data:image/png;base64,OLD-${key('scene-1', 'player-id')}`);
    const names = stub.ops.map(o => o.op);
    const ground = names.indexOf('fillRect');
    const drawOld = names.indexOf('drawImage');
    const fill = names.indexOf('fill');
    expect(ground).toBeGreaterThanOrEqual(0);
    expect(drawOld).toBeGreaterThan(ground);
    expect(fill).toBeGreaterThan(drawOld);
    expect(stub.ops[ground].fillStyle).toBe('#000000');
  });

  test('scales coordinates down for scenes above 4096', async () => {
    const socket = makeSocket();
    await reveal({ requestId: 'r3', sceneId: 'scene-2', users: ['PlayerOne'], circle: { x: 2000, y: 1000, radius: 400 } }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(stub.factory.createCanvas).toHaveBeenCalledWith(4096, 2048);
    const arc = stub.ops.find(o => o.op === 'arc')!;
    expect(arc.args!.slice(0, 3)).toEqual([1000, 500, 200]);
  });

  test('maps polygon points and closes the path', async () => {
    const socket = makeSocket();
    await reveal({
      requestId: 'r4',
      users: ['PlayerOne'],
      polygon: [{ x: 100, y: 200 }, { x: 300, y: 200 }, { x: 300, y: 400 }],
    }, socket);

    expect(socket.last().error).toBeUndefined();
    const moveTo = stub.ops.find(o => o.op === 'moveTo')!;
    expect(moveTo.args).toEqual([0, 0]);
    const lineTos = stub.ops.filter(o => o.op === 'lineTo').map(o => o.args);
    expect(lineTos).toEqual([[200, 0], [200, 200]]);
    expect(stub.ops.some(o => o.op === 'closePath')).toBe(true);
  });

  test('hide paints black', async () => {
    const socket = makeSocket();
    await hide({ requestId: 'h1', users: ['PlayerOne'], circle: { x: 600, y: 700, radius: 250 } }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(socket.last().action).toBe('hide');
    const fill = stub.ops.find(o => o.op === 'fill')!;
    expect(fill.fillStyle).toBe('#000000');
  });

  test('falls back to PNG when the browser cannot encode webp', async () => {
    stub.toDataURL.mockImplementation((type?: string) =>
      type === 'image/png' ? 'data:image/png;base64,PNG2' : 'data:image/png;base64,PNG1'
    );
    const socket = makeSocket();
    await reveal({ requestId: 'r5', users: ['PlayerOne'], circle: { x: 600, y: 700, radius: 250 } }, socket);

    expect(stub.toDataURL).toHaveBeenNthCalledWith(1, 'image/webp', 0.8);
    expect(stub.toDataURL).toHaveBeenNthCalledWith(2, 'image/png');
    const doc = fogDocs[key('scene-1', 'player-id')];
    expect(doc.update.mock.calls[0][0].explored).toBe('data:image/png;base64,PNG2');
  });
});

describe('two requests for one scene at the same time', () => {
  const circleA = { x: 300, y: 300, radius: 50 };
  const circleB = { x: 900, y: 900, radius: 50 };

  beforeEach(() => {
    // The decode gives up the event loop, as a real image decode does.
    stub.factory.loadImage.mockImplementation(async (src: string) => {
      await new Promise(resolve => setTimeout(resolve, 5));
      return { src, width: 16, height: 16 };
    });
    stub.toDataURL
      .mockReturnValueOnce('data:image/webp;base64,FIRST')
      .mockReturnValueOnce('data:image/webp;base64,SECOND');
  });

  test('the second request paints on the image that the first request stored', async () => {
    const doc = fogDocs[key('scene-1', 'player-id')];
    doc.update = jest.fn(async (changes: any) => { doc.explored = changes.explored; });

    await Promise.all([
      reveal({ requestId: 'q1', users: ['PlayerOne'], circle: circleA }, makeSocket()),
      reveal({ requestId: 'q2', users: ['PlayerOne'], circle: circleB }, makeSocket()),
    ]);

    expect(stub.factory.loadImage.mock.calls.map((c: any[]) => c[0])).toEqual([
      `data:image/png;base64,OLD-${key('scene-1', 'player-id')}`,
      'data:image/webp;base64,FIRST',
    ]);
    expect(doc.explored).toBe('data:image/webp;base64,SECOND');
  });

  test('a user with no record gets one record, not two', async () => {
    const k = key('scene-1', 'player-id');
    delete fogDocs[k];
    create.mockImplementation(async (data: any) => {
      await new Promise(resolve => setTimeout(resolve, 5));
      fogDocs[k] = { id: `fog-${k}`, explored: data.explored, update: jest.fn(async () => undefined) };
    });

    const first = makeSocket();
    const second = makeSocket();
    await Promise.all([
      reveal({ requestId: 'q3', users: ['PlayerOne'], circle: circleA }, first),
      reveal({ requestId: 'q4', users: ['PlayerOne'], circle: circleB }, second),
    ]);

    expect(create).toHaveBeenCalledTimes(1);
    expect(first.last().usersCreated).toEqual(['player-id']);
    expect(second.last().usersUpdated).toEqual(['player-id']);
  });

  test('a request that fails does not stop the next request', async () => {
    (global as any).canvas.fog.save = jest.fn(async () => { throw new Error('save failed'); });
    const first = makeSocket();
    await reveal({ requestId: 'q5', users: ['PlayerOne'], circle: circleA }, first);
    expect(first.last().error).toBe('save failed');

    (global as any).canvas.fog.save = jest.fn();
    const second = makeSocket();
    await reveal({ requestId: 'q6', users: ['PlayerOne'], circle: circleB }, second);
    expect(second.last().usersUpdated).toEqual(['player-id']);
  });
});

describe('create-vs-update', () => {
  test('reveal creates a document for a user without one', async () => {
    delete fogDocs[key('scene-1', 'player-id')];
    const socket = makeSocket();
    await reveal({ requestId: 'c1', users: ['PlayerOne'], circle: { x: 600, y: 700, radius: 250 } }, socket);

    const msg = socket.last();
    expect(msg.usersCreated).toEqual(['player-id']);
    expect(msg.usersUpdated).toEqual([]);
    expect(create).toHaveBeenCalledWith(
      {
        scene: 'scene-1',
        user: 'player-id',
        explored: 'data:image/webp;base64,STUB',
        timestamp: expect.any(Number),
      },
      { loadFog: false }
    );
    // No level field before v14.
    expect(create.mock.calls[0][0]).not.toHaveProperty('level');
  });

  test('v14: created documents carry the scene view level', async () => {
    (global as any).foundry.documents.FogExploration.schema.fields.level = {};
    scenes[0]._view = 'view-level-1';
    delete fogDocs[key('scene-1', 'player-id')];

    const socket = makeSocket();
    await reveal({ requestId: 'c2', users: ['PlayerOne'], circle: { x: 600, y: 700, radius: 250 } }, socket);

    expect(socket.last().usersCreated).toEqual(['player-id']);
    expect(create.mock.calls[0][0].level).toBe('view-level-1');
  });

  // On v14, load() matches scene._view, which is null off the viewed scene.
  describe('v14: a scene that this canvas does not show', () => {
    beforeEach(() => {
      (global as any).foundry.documents.FogExploration.schema.fields.level = {};
      // load() finds nothing there, as on a real v14.
      load.mockImplementation(async () => null);
    });

    test('reveal edits the record of each level and creates none', async () => {
      const lower = levelDoc('scene-2', 'player-id', 'level-a');
      const upper = levelDoc('scene-2', 'player-id', 'level-b');
      levelDocs = [lower, upper, levelDoc('scene-2', 'gm-id', 'level-a'), levelDoc('scene-1', 'player-id', 'level-a')];

      const socket = makeSocket();
      await reveal({ requestId: 'l1', sceneId: 'scene-2', users: ['PlayerOne'], circle: { x: 100, y: 100, radius: 50 } }, socket);

      const msg = socket.last();
      expect(msg.failed).toEqual([]);
      expect(msg.usersUpdated).toEqual(['player-id']);
      expect(msg.usersCreated).toEqual([]);
      expect(dbGet.mock.calls[0][1]).toEqual({ query: { scene: 'scene-2', user: 'player-id' } });
      expect(lower.update).toHaveBeenCalledTimes(1);
      expect(upper.update).toHaveBeenCalledTimes(1);
      expect(levelDocs[2].update).not.toHaveBeenCalled();
      expect(levelDocs[3].update).not.toHaveBeenCalled();
      expect(stub.factory.loadImage).toHaveBeenCalledWith('data:image/png;base64,OLD-level-a');
      expect(stub.factory.loadImage).toHaveBeenCalledWith('data:image/png;base64,OLD-level-b');
      // A write needs the record in the collection.
      expect(fogCollection.set).toHaveBeenCalledWith(lower.id, lower);
      expect(fogCollection.set).toHaveBeenCalledWith(upper.id, upper);
      expect(create).not.toHaveBeenCalled();
    });

    test('hide edits the record of each level', async () => {
      const lower = levelDoc('scene-2', 'player-id', 'level-a');
      levelDocs = [lower];

      const socket = makeSocket();
      await hide({ requestId: 'l2', sceneId: 'scene-2', users: ['PlayerOne'], circle: { x: 100, y: 100, radius: 50 } }, socket);

      expect(socket.last().usersUpdated).toEqual(['player-id']);
      expect(lower.update).toHaveBeenCalledTimes(1);
    });

    test('reveal creates a record on the initial level for a user without one', async () => {
      scenes[1].initialLevel = { id: 'level-a' };

      const socket = makeSocket();
      await reveal({ requestId: 'l3', sceneId: 'scene-2', users: ['PlayerOne'], circle: { x: 100, y: 100, radius: 50 } }, socket);

      expect(socket.last().usersCreated).toEqual(['player-id']);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0].level).toBe('level-a');
    });

    test('reveal refuses to create a record when the scene has no level', async () => {
      const socket = makeSocket();
      await reveal({ requestId: 'l4', sceneId: 'scene-2', users: ['PlayerOne'], circle: { x: 100, y: 100, radius: 50 } }, socket);

      const msg = socket.last();
      expect(msg.usersCreated).toEqual([]);
      expect(msg.failed).toEqual([{ user: 'player-id', error: 'Scene scene-2 has no level to store fog for' }]);
      expect(create).not.toHaveBeenCalled();
    });
  });

  /**
   * A reset deletes on the server and tells the clients afterwards, so a load
   * that runs in that window can answer with a record Foundry has dropped. A
   * write to it throws "does not exist in the FogExplorations collection".
   * Only this user's records are cached, so only they carry that signal.
   */
  test('reveal stores a new document when this user\'s loaded one is already gone', async () => {
    const dropped = {
      id: 'fog-dropped',
      explored: 'data:image/png;base64,DROPPED',
      update: jest.fn(async () => undefined),
    };
    load.mockImplementation(async ({ scene, user }: any) =>
      (user.id === 'gm-id' ? dropped : fogDocs[key(scene.id, user.id)] ?? null));

    const socket = makeSocket();
    await reveal({ requestId: 'c4', users: ['GameMaster'], circle: { x: 600, y: 700, radius: 250 } }, socket);

    const msg = socket.last();
    expect(msg.failed).toEqual([]);
    expect(msg.usersCreated).toEqual(['gm-id']);
    expect(msg.usersUpdated).toEqual([]);
    expect(dropped.update).not.toHaveBeenCalled();
  });

  /**
   * Foundry never caches another user's exploration, so an uncached record
   * there means "not loaded yet", not "deleted". Writing a second document for
   * that user is the defect this guards against.
   */
  test('reveal registers another user\'s exploration instead of storing a second one', async () => {
    const stored = {
      id: 'fog-uncached',
      explored: 'data:image/png;base64,STORED',
      update: jest.fn(async () => undefined),
    };
    load.mockImplementation(async ({ user }: any) => (user.id === 'player-id' ? stored : null));

    const socket = makeSocket();
    await reveal({ requestId: 'c7', users: ['PlayerOne'], circle: { x: 600, y: 700, radius: 250 } }, socket);

    const msg = socket.last();
    expect(msg.failed).toEqual([]);
    expect(msg.usersUpdated).toEqual(['player-id']);
    expect(msg.usersCreated).toEqual([]);
    expect(fogCollection.set).toHaveBeenCalledWith('fog-uncached', stored);
    expect(stored.update).toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  test('reveal stores a new document when Foundry drops the old one mid-write', async () => {
    const k = key('scene-1', 'player-id');
    fogDocs[k].update = jest.fn(async () => {
      delete fogDocs[k]; // Foundry removed it from the collection.
      throw new Error('FogExploration id [fog-scene-1:player-id] does not exist in the FogExplorations collection.');
    });

    const socket = makeSocket();
    await reveal({ requestId: 'c5', users: ['PlayerOne'], circle: { x: 600, y: 700, radius: 250 } }, socket);

    const msg = socket.last();
    expect(msg.failed).toEqual([]);
    expect(msg.usersCreated).toEqual(['player-id']);
    expect(create).toHaveBeenCalled();
  });

  test('hide skips an exploration Foundry already dropped', async () => {
    load.mockImplementation(async () => ({ id: 'fog-dropped', explored: null, update: jest.fn() }));

    const socket = makeSocket();
    await hide({ requestId: 'c6', users: ['GameMaster'], circle: { x: 600, y: 700, radius: 250 } }, socket);

    const msg = socket.last();
    expect(msg.failed).toEqual([]);
    expect(msg.usersUpdated).toEqual([]);
    expect(create).not.toHaveBeenCalled();
  });

  test('hide skips users without stored exploration instead of creating one', async () => {
    delete fogDocs[key('scene-1', 'gm-id')];
    const socket = makeSocket();
    await hide({ requestId: 'h2', circle: { x: 600, y: 700, radius: 250 } }, socket);

    const msg = socket.last();
    expect(msg.error).toBeUndefined();
    expect(msg.usersUpdated).toEqual(['player-id']);
    expect(msg.usersCreated).toEqual([]);
    expect(msg.failed).toEqual([]);
    expect(create).not.toHaveBeenCalled();
  });
});

describe('region validation', () => {
  test.each([
    [{}, /A region is required/],
    [{ circle: { x: 1, y: 1, radius: 5 }, polygon: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }] }, /one region only/],
    [{ polygon: [{ x: 0, y: 0 }, { x: 1, y: 1 }] }, /3 or more points/],
    [{ polygon: [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 'nope', y: 2 }] }, /numeric 'x' and 'y'/],
    [{ circle: { x: 1, y: 1, radius: 0 } }, /'radius' more than 0/],
    [{ circle: { x: 1, radius: 5 } }, /numeric 'x' and 'y'/],
  ])('rejects bad region %j', async (body, pattern) => {
    const socket = makeSocket();
    await reveal({ requestId: 'v1', ...(body as object) }, socket);
    expect(socket.last().error).toMatch(pattern);
    for (const doc of Object.values(fogDocs)) {
      expect((doc as any).update).not.toHaveBeenCalled();
    }
    expect(create).not.toHaveBeenCalled();
  });
});

describe('users and permissions', () => {
  test('reports unresolvable users in failed and edits the rest', async () => {
    const socket = makeSocket();
    await reveal({ requestId: 'u1', users: ['PlayerOne', 'Nobody'], circle: { x: 600, y: 700, radius: 250 } }, socket);

    const msg = socket.last();
    expect(msg.usersUpdated).toEqual(['player-id']);
    expect(msg.failed).toEqual([{ user: 'Nobody', error: 'User not found: Nobody' }]);
  });

  test('every user failing to resolve is an error, not a full-user edit', async () => {
    const socket = makeSocket();
    await reveal({ requestId: 'u2', users: ['Nobody'], circle: { x: 600, y: 700, radius: 250 } }, socket);
    expect(socket.last().error).toMatch(/No users resolved/);
    expect((global as any).game.socket.emit).not.toHaveBeenCalled();
  });

  test('one user failing does not abort the others', async () => {
    fogDocs[key('scene-1', 'gm-id')].update = jest.fn(async () => { throw new Error('locked'); });
    const socket = makeSocket();
    await reveal({ requestId: 'u3', circle: { x: 600, y: 700, radius: 250 } }, socket);

    const msg = socket.last();
    expect(msg.usersUpdated).toEqual(['player-id']);
    expect(msg.failed).toEqual([{ user: 'gm-id', error: 'locked' }]);
  });

  test('a failed image decode lands in failed for that user', async () => {
    stub.factory.loadImage.mockRejectedValueOnce(new Error('Could not decode the stored fog image'));
    const socket = makeSocket();
    await reveal({ requestId: 'u4', users: ['PlayerOne'], circle: { x: 600, y: 700, radius: 250 } }, socket);
    expect(socket.last().failed).toEqual([
      { user: 'player-id', error: 'Could not decode the stored fog image' },
    ]);
  });

  test('a claimed non-GM user is rejected without touching the fog', async () => {
    const socket = makeSocket();
    await reveal({ requestId: 'u5', userId: 'player-id', circle: { x: 600, y: 700, radius: 250 } }, socket);
    expect(socket.last().error).toMatch(/must be a GM to reveal fog of war regions/);
    expect(fogDocs[key('scene-1', 'player-id')].update).not.toHaveBeenCalled();

    await hide({ requestId: 'u6', userId: 'player-id', circle: { x: 600, y: 700, radius: 250 } }, socket);
    expect(socket.last().error).toMatch(/must be a GM to hide fog of war regions/);
  });

  test('a claimed GM user may edit fog regions', async () => {
    const socket = makeSocket();
    await reveal({ requestId: 'u7', userId: 'gm-id', users: ['PlayerOne'], circle: { x: 600, y: 700, radius: 250 } }, socket);
    expect(socket.last().error).toBeUndefined();
  });

  test('errors when FogExploration is unavailable', async () => {
    (global as any).foundry = {};
    const socket = makeSocket();
    await reveal({ requestId: 'u8', circle: { x: 600, y: 700, radius: 250 } }, socket);
    expect(socket.last().error).toMatch(/FogExploration is not available/);
  });
});

describe('refresh flow (clobber protection)', () => {
  test('flushes the pending save before the edit and reloads after, on the viewed scene', async () => {
    const socket = makeSocket();
    await reveal({ requestId: 'f1', users: ['PlayerOne'], circle: { x: 600, y: 700, radius: 250 } }, socket);

    const c = (global as any).canvas;
    expect(c.fog.save).toHaveBeenCalledTimes(1);
    expect(c.fog.load).toHaveBeenCalledTimes(1);
    const doc = fogDocs[key('scene-1', 'player-id')];
    const saveOrder = c.fog.save.mock.invocationCallOrder[0];
    const updateOrder = doc.update.mock.invocationCallOrder[0];
    const loadOrder = c.fog.load.mock.invocationCallOrder[0];
    expect(saveOrder).toBeLessThan(updateOrder);
    expect(updateOrder).toBeLessThan(loadOrder);
    // reset() would wipe every user's exploration: never on this path.
    expect(c.fog.reset).not.toHaveBeenCalled();
  });

  test('broadcasts fog-refresh on the module socket channel', async () => {
    const socket = makeSocket();
    await reveal({ requestId: 'f2', users: ['PlayerOne'], circle: { x: 600, y: 700, radius: 250 } }, socket);
    expect((global as any).game.socket.emit).toHaveBeenCalledWith(
      `module.${moduleId}`,
      { type: 'fog-refresh', sceneId: 'scene-1' }
    );
  });

  // A save of a player between the write and the broadcast drops the edit.
  test('broadcasts after the write of each user, before the write of the next user', async () => {
    const emit = (global as any).game.socket.emit as jest.Mock;
    const emitsAtWrite: number[] = [];
    for (const u of mockUsers) {
      fogDocs[key('scene-1', u.id)].update = jest.fn(async () => { emitsAtWrite.push(emit.mock.calls.length); });
    }

    await reveal({ requestId: 'f2b', circle: { x: 600, y: 700, radius: 250 } }, makeSocket());

    expect(emitsAtWrite).toEqual([0, 1]);
    expect(emit).toHaveBeenCalledTimes(2);
  });

  test('broadcasts after the create of a record for a user that had none', async () => {
    delete fogDocs[key('scene-1', 'player-id')];
    const emit = (global as any).game.socket.emit as jest.Mock;

    const socket = makeSocket();
    await reveal({ requestId: 'f2c', users: ['PlayerOne'], circle: { x: 600, y: 700, radius: 250 } }, socket);

    expect(socket.send.mock.calls[0][0].usersCreated).toEqual(['player-id']);
    expect(emit).toHaveBeenCalledWith(`module.${moduleId}`, { type: 'fog-refresh', sceneId: 'scene-1' });
  });

  test('a non-viewed scene still broadcasts, but skips the local canvas work', async () => {
    const socket = makeSocket();
    await reveal({ requestId: 'f3', sceneId: 'scene-2', users: ['PlayerOne'], circle: { x: 100, y: 100, radius: 50 } }, socket);

    const c = (global as any).canvas;
    expect(c.fog.save).not.toHaveBeenCalled();
    expect(c.fog.load).not.toHaveBeenCalled();
    expect((global as any).game.socket.emit).toHaveBeenCalledWith(
      `module.${moduleId}`,
      { type: 'fog-refresh', sceneId: 'scene-2' }
    );
  });

  test('no broadcast when nothing changed', async () => {
    delete fogDocs[key('scene-1', 'gm-id')];
    delete fogDocs[key('scene-1', 'player-id')];
    const socket = makeSocket();
    await hide({ requestId: 'f4', circle: { x: 600, y: 700, radius: 250 } }, socket);
    expect(socket.last().usersUpdated).toEqual([]);
    expect((global as any).game.socket.emit).not.toHaveBeenCalled();
  });

  test('handleFogRefresh reloads only when this client views the changed scene', async () => {
    const c = (global as any).canvas;
    await handleFogRefresh({ type: 'fog-refresh', sceneId: 'scene-1' }, 'gm-id');
    expect(c.fog.load).toHaveBeenCalledTimes(1);

    await handleFogRefresh({ type: 'fog-refresh', sceneId: 'scene-2' }, 'gm-id');
    expect(c.fog.load).toHaveBeenCalledTimes(1);

    await handleFogRefresh({ type: 'set-user-targets', sceneId: 'scene-1' }, 'gm-id');
    expect(c.fog.load).toHaveBeenCalledTimes(1);
  });

  // On v14, load() answers this user from the collection, which the GM write did not reach.
  test('v14: handleFogRefresh drops the cached records of this user and scene before the reload', async () => {
    (global as any).foundry.documents.FogExploration.schema.fields.level = {};
    registeredFog = {
      mineA: levelDoc('scene-1', 'gm-id', 'level-a'),
      mineB: { ...levelDoc('scene-1', 'gm-id', 'level-b'), scene: 'scene-1', user: 'gm-id' },
      otherScene: levelDoc('scene-2', 'gm-id', 'level-a'),
      otherUser: levelDoc('scene-1', 'player-id', 'level-a'),
    };
    for (const [id, doc] of Object.entries(registeredFog)) doc.id = id;
    const c = (global as any).canvas;
    let cachedAtLoad: string[] = [];
    c.fog.load = jest.fn(async () => { cachedAtLoad = Object.keys(registeredFog).sort(); });

    await handleFogRefresh({ type: 'fog-refresh', sceneId: 'scene-1' }, 'gm-id');

    expect(c.fog.load).toHaveBeenCalledTimes(1);
    expect(cachedAtLoad).toEqual(['otherScene', 'otherUser']);
  });

  test('v12 and v13: handleFogRefresh leaves the collection as it is', async () => {
    registeredFog = { mine: { ...levelDoc('scene-1', 'gm-id', 'level-a'), id: 'mine' } };

    await handleFogRefresh({ type: 'fog-refresh', sceneId: 'scene-1' }, 'gm-id');

    expect(fogCollection.delete).not.toHaveBeenCalled();
    expect((global as any).canvas.fog.load).toHaveBeenCalledTimes(1);
  });

  // The sender id is stamped by the Foundry server, so a player cannot forge
  // it. Without this gate any player could make every client reload its fog.
  test('handleFogRefresh ignores a message from a player', async () => {
    const c = (global as any).canvas;
    await handleFogRefresh({ type: 'fog-refresh', sceneId: 'scene-1' }, 'player-id');
    expect(c.fog.load).not.toHaveBeenCalled();
  });

  test('handleFogRefresh ignores a message with no sender', async () => {
    const c = (global as any).canvas;
    await handleFogRefresh({ type: 'fog-refresh', sceneId: 'scene-1' });
    expect(c.fog.load).not.toHaveBeenCalled();
  });

  test('the fog socket listener passes the server-stamped sender through', async () => {
    const c = (global as any).canvas;
    expect(fogSocketListener).toBeDefined();

    fogSocketListener({ type: 'fog-refresh', sceneId: 'scene-1' }, 'player-id');
    expect(c.fog.load).not.toHaveBeenCalled();

    fogSocketListener({ type: 'fog-refresh', sceneId: 'scene-1' }, 'gm-id');
    expect(c.fog.load).toHaveBeenCalledTimes(1);
  });
});
