/** Door state control on the canvas router: set-door-state. */
import {
  gmUser,
  getHandler,
  makeSocket,
  permFor,
  setupFoundryGlobals,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: canvasRouter } = require('../src/ts/network/routers/canvas');
/* eslint-enable @typescript-eslint/no-var-requires */

function makeWall(overrides: Record<string, any> = {}) {
  return {
    id: 'wall-1',
    door: 1,
    ds: 0,
    update: jest.fn().mockImplementation(async (patch: any) => {
      Object.assign(makeWallRef, patch);
    }),
    ...overrides,
  };
}
let makeWallRef: any;

function setScene(walls: any[]) {
  const scene = {
    id: 'scene-1',
    name: 'Test Scene',
    walls: {
      get: jest.fn((id: string) => walls.find(w => w.id === id)),
      contents: walls,
    },
    testUserPermission: permFor({ 'gm-id': 3 }),
  };
  (global as any).game.scenes = {
    get: jest.fn((id: string) => (id === scene.id ? scene : undefined)),
    active: scene,
  };
  return scene;
}

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.user = { ...gmUser };
});

describe('canvas router set-door-state', () => {
  test('maps open/closed/locked names to ds values', async () => {
    const wall = makeWall();
    makeWallRef = wall;
    setScene([wall]);
    const socket = makeSocket();
    const handler = getHandler(canvasRouter, 'set-door-state');

    await handler({ requestId: 'r1', wallId: 'wall-1', state: 'open' }, socket);
    expect(wall.update).toHaveBeenCalledWith({ ds: 1 });
    expect(socket.last()).toMatchObject({ wallId: 'wall-1', ds: 1, state: 'open' });

    await handler({ requestId: 'r2', wallId: 'wall-1', state: 'LOCKED' }, socket);
    expect(wall.update).toHaveBeenCalledWith({ ds: 2 });
    expect(socket.last().state).toBe('locked');

    await handler({ requestId: 'r3', wallId: 'wall-1', state: 'closed' }, socket);
    expect(wall.update).toHaveBeenCalledWith({ ds: 0 });
  });

  test('accepts numeric door states', async () => {
    const wall = makeWall();
    makeWallRef = wall;
    setScene([wall]);
    const socket = makeSocket();

    await getHandler(canvasRouter, 'set-door-state')(
      { requestId: 'r1', wallId: 'wall-1', state: 2 }, socket
    );
    expect(wall.update).toHaveBeenCalledWith({ ds: 2 });
    expect(socket.last().state).toBe('locked');
  });

  test('errors when the wall is not a door', async () => {
    const wall = makeWall({ door: 0 });
    makeWallRef = wall;
    setScene([wall]);
    const socket = makeSocket();

    await getHandler(canvasRouter, 'set-door-state')(
      { requestId: 'r1', wallId: 'wall-1', state: 'open' }, socket
    );
    expect(socket.last().error).toMatch(/is not a door/);
    expect(wall.update).not.toHaveBeenCalled();
  });

  test('errors on unknown wall, invalid state, and missing state', async () => {
    const wall = makeWall();
    makeWallRef = wall;
    setScene([wall]);
    const socket = makeSocket();
    const handler = getHandler(canvasRouter, 'set-door-state');

    await handler({ requestId: 'r1', wallId: 'nope', state: 'open' }, socket);
    expect(socket.last().error).toMatch(/Wall not found/);

    await handler({ requestId: 'r2', wallId: 'wall-1', state: 'ajar' }, socket);
    expect(socket.last().error).toMatch(/Invalid door state/);

    await handler({ requestId: 'r3', wallId: 'wall-1' }, socket);
    expect(socket.last().error).toMatch(/'state' is required/);
  });

  test.each([[''], ['  '], ['constructor'], ['toString'], ['3'], [true]])('state %p is refused', async (state) => {
    const wall = makeWall();
    makeWallRef = wall;
    setScene([wall]);
    const socket = makeSocket();
    await getHandler(canvasRouter, 'set-door-state')({ requestId: 'r4', wallId: 'wall-1', state }, socket);
    expect(socket.last().error).toMatch(/Invalid door state/);
    expect(wall.update).not.toHaveBeenCalled();
  });

  test('a numeric string and a name with spaces are accepted', async () => {
    const wall = makeWall();
    makeWallRef = wall;
    setScene([wall]);
    const socket = makeSocket();
    await getHandler(canvasRouter, 'set-door-state')({ requestId: 'r5', wallId: 'wall-1', state: '2' }, socket);
    expect(wall.update).toHaveBeenLastCalledWith({ ds: 2 });
    await getHandler(canvasRouter, 'set-door-state')({ requestId: 'r6', wallId: 'wall-1', state: ' Open ' }, socket);
    expect(wall.update).toHaveBeenLastCalledWith({ ds: 1 });
  });

  test('requires scene write permission for claimed non-GM users', async () => {
    const wall = makeWall();
    makeWallRef = wall;
    setScene([wall]);
    const socket = makeSocket();

    await getHandler(canvasRouter, 'set-door-state')(
      { requestId: 'r1', wallId: 'wall-1', state: 'open', userId: 'player-id' },
      socket
    );
    expect(socket.last().error).toMatch(/does not have permission/);
    expect(wall.update).not.toHaveBeenCalled();
  });
});
