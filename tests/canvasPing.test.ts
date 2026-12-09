/** Canvas map pings: trigger-ping. */
import {
  gmUser,
  mockUsers,
  makeSocket,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());


(global as any).Hooks = {
  once: jest.fn((_event: string, cb: () => void) => cb()),
  on: jest.fn(),
  callAll: jest.fn(),
};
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
};
(global as any).CONFIG = {
  Canvas: {
    pings: {
      types: { PULSE: 'pulse', ALERT: 'alert', PULL: 'chevron', ARROW: 'arrow' },
    },
  },
};

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: canvasRouter } = require('../src/ts/network/routers/canvas');
/* eslint-enable @typescript-eslint/no-var-requires */

const triggerPing = canvasRouter.routes.find((r: any) => r.actionType === 'trigger-ping')!.handler;

function makeCanvas() {
  return {
    ready: true,
    scene: { id: 'scene-1' },
    dimensions: { rect: { contains: (x: number, y: number) => x >= 0 && x <= 4000 && y >= 0 && y <= 3000 } },
    ping: jest.fn().mockResolvedValue(true),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).canvas = makeCanvas();
});

describe('trigger-ping', () => {
  test('pings at the coordinates with the given options', async () => {
    const socket = makeSocket();

    await triggerPing(
      { requestId: 'p1', x: 1200, y: 950, pingColor: '#ff0000', pingStyle: 'alert' },
      socket
    );

    const c = (global as any).canvas;
    expect(c.ping).toHaveBeenCalledTimes(1);
    expect(c.ping).toHaveBeenCalledWith(
      { x: 1200, y: 950 },
      { pull: false, color: '#ff0000', style: 'alert' }
    );

    const msg = socket.last();
    expect(msg).toEqual({
      type: 'trigger-ping-result',
      requestId: 'p1',
      x: 1200,
      y: 950,
      sceneId: 'scene-1',
      pulled: false,
    });
  });

  test('with no style, sends the pulse style and no color', async () => {
    const socket = makeSocket();
    await triggerPing({ requestId: 'p2', x: 0, y: 0 }, socket);
    expect((global as any).canvas.ping).toHaveBeenCalledWith({ x: 0, y: 0 }, { pull: false, style: 'pulse' });
    expect(socket.last().error).toBeUndefined();
  });

  test('a point out of the canvas rectangle is an error, with no ping', async () => {
    const socket = makeSocket();
    await triggerPing({ requestId: 'p9', x: -99999, y: 5 }, socket);
    expect(socket.last().error).toMatch(/out of the canvas/);
    expect(socket.last().x).toBeUndefined();
    expect((global as any).canvas.ping).not.toHaveBeenCalled();
  });

  test('a ping animation that stopped early is not an error', async () => {
    (global as any).canvas.ping.mockResolvedValue(false);
    const socket = makeSocket();
    await triggerPing({ requestId: 'p10', x: 100, y: 5 }, socket);
    expect(socket.last().error).toBeUndefined();
    expect(socket.last()).toMatchObject({ x: 100, y: 5, sceneId: 'scene-1' });
  });

  test('rejects missing or non-finite x/y', async () => {
    const socket = makeSocket();
    const badInputs = [
      { requestId: 'v1', y: 100 },
      { requestId: 'v2', x: 100 },
      { requestId: 'v3', x: '100', y: 100 },
      { requestId: 'v4', x: NaN, y: 100 },
      { requestId: 'v5', x: 100, y: Infinity },
    ];
    for (const data of badInputs) {
      await triggerPing(data, socket);
      expect(socket.last().error).toMatch(/x and y are required and must be finite numbers/);
    }
    expect((global as any).canvas.ping).not.toHaveBeenCalled();
  });

  test('sceneId matching the viewed scene is accepted', async () => {
    const socket = makeSocket();
    await triggerPing({ requestId: 'p3', x: 5, y: 5, sceneId: 'scene-1' }, socket);
    expect(socket.last().error).toBeUndefined();
    expect(socket.last().sceneId).toBe('scene-1');
  });

  test('sceneId mismatch errors without pinging', async () => {
    const socket = makeSocket();
    await triggerPing({ requestId: 'p4', x: 5, y: 5, sceneId: 'other-scene' }, socket);
    expect(socket.last().error).toMatch(/not the currently viewed scene/);
    expect((global as any).canvas.ping).not.toHaveBeenCalled();
  });

  test('pull=true with a claimed non-GM user is rejected', async () => {
    const socket = makeSocket();
    await triggerPing({ requestId: 'p5', x: 5, y: 5, pull: true, userId: 'player-id' }, socket);
    expect(socket.last().error).toMatch(/must be a GM to pull players to a ping/);
    expect((global as any).canvas.ping).not.toHaveBeenCalled();
  });

  test('pull=true with a claimed GM user pings with pull and reports pulled', async () => {
    const socket = makeSocket();
    await triggerPing({ requestId: 'p6', x: 5, y: 5, pull: true, userId: 'gm-id' }, socket);
    expect((global as any).canvas.ping).toHaveBeenCalledWith({ x: 5, y: 5 }, { pull: true, style: 'chevron' });
    expect(socket.last()).toMatchObject({ type: 'trigger-ping-result', pulled: true });
  });

  test('non-GM claimed user can still ping without pull', async () => {
    const socket = makeSocket();
    await triggerPing({ requestId: 'p7', x: 5, y: 5, userId: 'player-id' }, socket);
    expect(socket.last().error).toBeUndefined();
    expect(socket.last().pulled).toBe(false);
  });

  test('invalid pingStyle is rejected when CONFIG lists ping types', async () => {
    const socket = makeSocket();
    await triggerPing({ requestId: 'p8', x: 5, y: 5, pingStyle: 'sparkle' }, socket);
    expect(socket.last().error).toMatch(/Invalid pingStyle 'sparkle'/);
    expect((global as any).canvas.ping).not.toHaveBeenCalled();
  });

  test('errors when the canvas is not ready', async () => {
    (global as any).canvas = undefined;
    const socket = makeSocket();
    await triggerPing({ requestId: 'p9', x: 5, y: 5 }, socket);
    expect(socket.last().error).toMatch(/Canvas is not ready/);

    (global as any).canvas = { ready: false, scene: { id: 'scene-1' } };
    await triggerPing({ requestId: 'p10', x: 5, y: 5 }, socket);
    expect(socket.last().error).toMatch(/Canvas is not ready/);
  });
});
