/**
 * Fog of war (reset-fog). Foundry stores exploration as one FogExploration
 * document per (scene, user), so resetting one player's fog (or a scene
 * nobody is viewing) goes through those documents rather than canvas.fog.
 */
import { gmUser, playerUser, mockUsers, makeSocket, loggerMock, fogLoadStub } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

(global as any).Hooks = {
  once: jest.fn((_event: string, cb: () => void) => cb()),
  on: jest.fn(),
  callAll: jest.fn(),
};

const scenes = [
  { id: 'scene-1', name: 'The Keep' },
  { id: 'scene-2', name: 'The Caves' },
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

const fogCollection = {
  get: jest.fn((id: string) => Object.values(fogDocs).find((d: any) => d.id === id)),
};

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: fogRouter } = require('../src/ts/network/routers/fog');
const { moduleId } = require('../src/ts/constants');
/* eslint-enable @typescript-eslint/no-var-requires */

const resetFog = fogRouter.routes.find((r: any) => r.actionType === 'reset-fog')!.handler;

let fogDocs: Record<string, any>;
let load: jest.Mock;

/** Key a stored exploration record by scene+user, as Foundry does. */
function key(sceneId: string, userId: string) {
  return `${sceneId}:${userId}`;
}

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).canvas = {
    ready: true,
    scene: { id: 'scene-1' },
    fog: {
      // reset() emits resetFog and the server deletes every user's exploration on
      // the viewed scene: a selective path that calls it fails assertions below.
      reset: jest.fn(async () => {
        for (const u of mockUsers) delete fogDocs[key('scene-1', u.id)];
      }),
      load: jest.fn().mockResolvedValue(undefined),
    },
    perception: { update: jest.fn() },
  };

  // Both users have explored both scenes.
  fogDocs = {};
  for (const s of scenes) {
    for (const u of mockUsers) {
      fogDocs[key(s.id, u.id)] = {
        id: `fog-${s.id}-${u.id}`,
        delete: jest.fn(async () => { delete fogDocs[key(s.id, u.id)]; }),
      };
    }
  }
  // The stub refuses id strings: FogExploration.load reads fields off the
  // documents it gets, so a string answers null on v12, v13 and v14.
  load = fogLoadStub((sceneId, userId) => fogDocs[key(sceneId, userId)]);
  (global as any).foundry = { documents: { FogExploration: { load } } };
});

describe('whole-scene reset', () => {
  test('uses canvas.fog.reset for the viewed scene and all users', async () => {
    const socket = makeSocket();
    const before = mockUsers.map(u => fogDocs[key('scene-1', u.id)]);
    await resetFog({ requestId: 'f1' }, socket);

    // The canvas path also refreshes live clients, so prefer it when it applies.
    expect((global as any).canvas.fog.reset).toHaveBeenCalledTimes(1);
    // The server deletes the documents from the reset event, so this path must
    // never delete them one by one.
    for (const doc of before) expect(doc.delete).not.toHaveBeenCalled();
    expect(socket.last()).toMatchObject({
      sceneId: 'scene-1',
      sceneName: 'The Keep',
      users: null,
      method: 'canvas',
      reset: true,
    });
  });

  /**
   * canvas.fog.reset() only asks the server to delete. A caller that resets and
   * then reveals would race the delete, and the reveal would write to a record
   * Foundry drops a moment later.
   */
  test('answers only once the stored exploration is gone', async () => {
    (global as any).canvas.fog.reset = jest.fn(async () => {
      // The server answers late: the first four polls still see the records.
      let polls = 0;
      const original = load.getMockImplementation()!;
      load.mockImplementation(async (query: any) => {
        if (polls++ >= 4) {
          for (const u of mockUsers) delete fogDocs[key('scene-1', u.id)];
        }
        return original(query);
      });
    });

    const socket = makeSocket();
    await resetFog({ requestId: 'f16' }, socket);

    expect(socket.last().method).toBe('canvas');
    expect(socket.last().error).toBeUndefined();
    // Only the fifth poll cleared them, so the handler waited rather than
    // answering on the first look.
    for (const u of mockUsers) expect(fogDocs[key('scene-1', u.id)]).toBeUndefined();
    expect(load.mock.calls.length).toBeGreaterThan(4);
  });

  test('a record that stays after the wait is in failed, not in cleared', async () => {
    (global as any).canvas.fog.reset = jest.fn(async () => { delete fogDocs[key('scene-1', 'gm-id')]; });
    // The clock jumps 2 seconds for each read, so the 3 second wait ends fast.
    let now = 0;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => (now += 2000));

    const socket = makeSocket();
    await resetFog({ requestId: 'f21' }, socket);
    clock.mockRestore();

    expect(socket.last()).toMatchObject({
      method: 'canvas',
      cleared: ['gm-id'],
      failed: [{ identifier: 'player-id', error: 'The fog record was still stored 3 seconds after the reset' }],
    });
  });

  test('reset is false when each record stays after the wait', async () => {
    (global as any).canvas.fog.reset = jest.fn(async () => undefined);
    let now = 0;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => (now += 2000));

    const socket = makeSocket();
    await resetFog({ requestId: 'f22' }, socket);
    clock.mockRestore();

    expect(socket.last()).toMatchObject({ method: 'canvas', cleared: [], reset: false });
    expect(socket.last().failed).toHaveLength(mockUsers.length);
  });

  test('a reset that waits in the write chain reads the viewed scene after the wait', async () => {
    const c = (global as any).canvas;
    let release: () => void = () => undefined;
    const reset = c.fog.reset.getMockImplementation();
    c.fog.reset = jest.fn(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      await reset();
    });
    const first = makeSocket();
    const second = makeSocket();
    const one = resetFog({ requestId: 'f23' }, first);
    const two = resetFog({ requestId: 'f24', sceneId: 'scene-1' }, second);
    await new Promise(resolve => setImmediate(resolve));

    // The GM opens a different scene while the second reset waits.
    c.scene = { id: 'scene-2' };
    release();
    await Promise.all([one, two]);

    expect(c.fog.reset).toHaveBeenCalledTimes(1);
    expect(second.last().method).toBe('documents');
  });

  test('an explicit sceneId matching the viewed scene still takes the canvas path', async () => {
    const socket = makeSocket();
    await resetFog({ requestId: 'f2', sceneId: 'scene-1' }, socket);
    expect(socket.last().method).toBe('canvas');
  });
});

describe('targeting a scene nobody is viewing', () => {
  test('clears the stored exploration for every user on that scene', async () => {
    const socket = makeSocket();
    await resetFog({ requestId: 'f3', sceneId: 'scene-2' }, socket);

    const msg = socket.last();
    expect(msg.error).toBeUndefined();
    expect(msg).toMatchObject({ sceneId: 'scene-2', sceneName: 'The Caves', method: 'documents' });
    expect(msg.cleared.sort()).toEqual(['gm-id', 'player-id']);
    // Documents, not ids. Foundry answers null for an id string, which reads
    // as "nothing explored" and makes the whole reset a no-op.
    expect(load).toHaveBeenCalledWith({ scene: scenes[1], user: gmUser });
    expect(load).toHaveBeenCalledWith({ scene: scenes[1], user: playerUser });
    // The viewed scene is untouched.
    expect(fogDocs[key('scene-1', 'player-id')]).toBeDefined();
    expect(fogDocs[key('scene-2', 'player-id')]).toBeUndefined();
    expect((global as any).canvas.fog.reset).not.toHaveBeenCalled();
  });

  // On v14, load() matches scene._view, which is null off the viewed scene.
  test('v14: deletes the record of each level', async () => {
    const stored = ['level-a', 'level-b'].map(level => ({
      id: `fog-scene-2-player-id-${level}`,
      scene: { id: 'scene-2' },
      user: { id: 'player-id' },
      level,
      delete: jest.fn(async () => undefined),
    }));
    const get = jest.fn(async (_cls: any, { query }: any) =>
      stored.filter(d => d.scene.id === query.scene && d.user.id === query.user));
    load.mockImplementation(async () => null);
    (global as any).foundry = {
      documents: { FogExploration: { load, database: { get }, schema: { fields: { level: {} } } } },
    };

    const socket = makeSocket();
    await resetFog({ requestId: 'f17', sceneId: 'scene-2', users: ['PlayerOne'] }, socket);

    expect(socket.last().cleared).toEqual(['player-id']);
    expect(get.mock.calls[0][1]).toEqual({ query: { scene: 'scene-2', user: 'player-id' } });
    for (const doc of stored) expect(doc.delete).toHaveBeenCalledTimes(1);
  });

  test('errors on an unknown sceneId', async () => {
    const socket = makeSocket();
    await resetFog({ requestId: 'f4', sceneId: 'nope' }, socket);
    expect(socket.last().error).toMatch(/Scene not found: nope/);
  });
});

describe('per-user reset', () => {
  test('clears only the named users, leaving other players explored', async () => {
    const socket = makeSocket();
    await resetFog({ requestId: 'f5', users: ['PlayerOne'] }, socket);

    const msg = socket.last();
    expect(msg.method).toBe('documents');
    expect(msg.users).toEqual(['player-id']);
    expect(msg.cleared).toEqual(['player-id']);
    expect(fogDocs[key('scene-1', 'player-id')]).toBeUndefined();
    expect(fogDocs[key('scene-1', 'gm-id')]).toBeDefined();
    // The refresh must be the non-destructive local path.
    expect((global as any).canvas.fog.reset).not.toHaveBeenCalled();
    expect((global as any).canvas.fog.load).toHaveBeenCalled();
  });

  // Foundry v12 and v13 do not send a fog delete to the other clients.
  test('tells the viewers to reload when a record was deleted', async () => {
    const socket = makeSocket();
    await resetFog({ requestId: 'f18', sceneId: 'scene-2', users: ['PlayerOne'] }, socket);
    expect(socket.last().cleared).toEqual(['player-id']);
    expect((global as any).game.socket.emit).toHaveBeenCalledWith(
      `module.${moduleId}`,
      { type: 'fog-refresh', sceneId: 'scene-2' }
    );
  });

  test('sends no fog-refresh when no record was deleted', async () => {
    delete fogDocs[key('scene-1', 'player-id')];
    await resetFog({ requestId: 'f19', users: ['PlayerOne'] }, makeSocket());
    expect((global as any).game.socket.emit).not.toHaveBeenCalled();
  });

  test('a selective reset never calls canvas.fog.reset (the server would wipe everyone)', async () => {
    const socket = makeSocket();
    await resetFog({ requestId: 'f15', users: ['PlayerOne'] }, socket);
    expect((global as any).canvas.fog.reset).not.toHaveBeenCalled();
    expect(fogDocs[key('scene-1', 'gm-id')]).toBeDefined();
  });

  test('reports unresolvable users instead of silently widening the reset', async () => {
    const socket = makeSocket();
    await resetFog({ requestId: 'f6', users: ['PlayerOne', 'Nobody'] }, socket);

    expect(socket.last().cleared).toEqual(['player-id']);
    expect(socket.last().failed).toEqual([
      { identifier: 'Nobody', error: 'User not found: Nobody' },
    ]);
  });

  test('every user failing to resolve is an error, not a full reset', async () => {
    const socket = makeSocket();
    await resetFog({ requestId: 'f7', users: ['Nobody'] }, socket);
    expect(socket.last().error).toMatch(/No users resolved/);
    expect((global as any).canvas.fog.reset).not.toHaveBeenCalled();
  });

  test('a user with nothing explored is not listed as cleared', async () => {
    delete fogDocs[key('scene-1', 'player-id')];
    const socket = makeSocket();
    await resetFog({ requestId: 'f8', users: ['PlayerOne'] }, socket);
    expect(socket.last().cleared).toEqual([]);
    expect(socket.last().error).toBeUndefined();
  });

  test('one user failing does not abort the others', async () => {
    fogDocs[key('scene-1', 'gm-id')].delete = jest.fn(async () => { throw new Error('locked'); });
    const socket = makeSocket();
    await resetFog({ requestId: 'f9', users: ['GameMaster', 'PlayerOne'] }, socket);
    expect(socket.last().cleared).toEqual(['player-id']);
    expect(socket.last().failed).toEqual([{ identifier: 'gm-id', error: 'locked' }]);
    expect(socket.last().reset).toBe(true);
  });

  test('a delete that fails with no fog cleared gives reset false', async () => {
    fogDocs[key('scene-1', 'player-id')].delete = jest.fn(async () => { throw new Error('locked'); });
    const socket = makeSocket();
    await resetFog({ requestId: 'f20', users: ['PlayerOne'] }, socket);
    expect(socket.last()).toMatchObject({
      cleared: [],
      failed: [{ identifier: 'player-id', error: 'locked' }],
      reset: false,
    });
  });
});

describe('permissions and availability', () => {
  test('a claimed non-GM user is rejected without touching the fog', async () => {
    const socket = makeSocket();
    await resetFog({ requestId: 'f10', userId: 'player-id' }, socket);
    expect(socket.last().error).toMatch(/must be a GM to reset fog of war/);
    expect((global as any).canvas.fog.reset).not.toHaveBeenCalled();
    expect(fogDocs[key('scene-1', 'player-id')]).toBeDefined();
  });

  test('a claimed GM user may reset fog', async () => {
    const socket = makeSocket();
    await resetFog({ requestId: 'f11', userId: 'gm-id' }, socket);
    expect(socket.last().error).toBeUndefined();
  });

  test('falls back to the v12 global FogExploration binding', async () => {
    (global as any).foundry = {};
    (global as any).FogExploration = { load };
    const socket = makeSocket();
    await resetFog({ requestId: 'f12', sceneId: 'scene-2' }, socket);
    expect(socket.last().error).toBeUndefined();
    expect(load).toHaveBeenCalled();
    delete (global as any).FogExploration;
  });

  test('errors when FogExploration is unavailable and the canvas path does not apply', async () => {
    (global as any).foundry = {};
    const socket = makeSocket();
    await resetFog({ requestId: 'f13', sceneId: 'scene-2' }, socket);
    expect(socket.last().error).toMatch(/FogExploration is not available/);
  });

  test('errors when no scene is viewed and none was named', async () => {
    (global as any).game.scenes.viewed = undefined;
    (global as any).canvas = undefined;
    const socket = makeSocket();
    await resetFog({ requestId: 'f14' }, socket);
    expect(socket.last().error).toMatch(/No scene is currently being viewed/);
    (global as any).game.scenes.viewed = scenes[0];
  });
});
