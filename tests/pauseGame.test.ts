/** Game pause/resume endpoints on the utility router. */
import {
  gmUser,
  getHandler,
  makeSocket,
  setupFoundryGlobals,
  expectRoutes,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: utilityRouter } = require('../src/ts/network/routers/utility');
/* eslint-enable @typescript-eslint/no-var-requires */

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.user = { ...gmUser };
  (global as any).game.paused = false;
  (global as any).game.togglePause = jest.fn((paused: boolean) => {
    (global as any).game.paused = paused;
  });
});

test('registers pause-game and resume-game routes', () => {
  expectRoutes(utilityRouter, ['pause-game', 'resume-game']);
});

test('pause-game toggles pause on with broadcast', async () => {
  const socket = makeSocket();

  await getHandler(utilityRouter, 'pause-game')({ requestId: 'req-p1' }, socket);

  expect((global as any).game.togglePause).toHaveBeenCalledWith(true, true);
  expect(socket.last()).toMatchObject({ type: 'pause-game-result', paused: true });
});

test('resume-game toggles pause off with broadcast', async () => {
  (global as any).game.paused = true;
  const socket = makeSocket();

  await getHandler(utilityRouter, 'resume-game')({ requestId: 'req-p2' }, socket);

  expect((global as any).game.togglePause).toHaveBeenCalledWith(false, true);
  expect(socket.last()).toMatchObject({ type: 'resume-game-result', paused: false });
});

test('pause-game requires GM when a non-GM userId is claimed', async () => {
  const socket = makeSocket();
  await getHandler(utilityRouter, 'pause-game')({ requestId: 'req-p3', userId: 'player-id' }, socket);
  expect(socket.last().error).toMatch(/must be a GM/i);
  expect((global as any).game.togglePause).not.toHaveBeenCalled();
});

test('resume-game requires GM when a non-GM userId is claimed', async () => {
  const socket = makeSocket();
  await getHandler(utilityRouter, 'resume-game')({ requestId: 'req-p4', userId: 'player-id' }, socket);
  expect(socket.last().error).toMatch(/must be a GM/i);
  expect((global as any).game.togglePause).not.toHaveBeenCalled();
});
