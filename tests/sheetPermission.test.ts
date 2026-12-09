/**
 * The two sheet routes render the sheet in the GM browser. These tests cover
 * the rule for a request that claims a user who is not a GM.
 */
import {
  setupFoundryGlobals, makeSocket, getHandler, permFor, loggerMock,
  NONE, OBSERVER, OWNER,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());
jest.mock('html-to-image', () => ({ toPng: jest.fn(), toJpeg: jest.fn() }));
jest.mock('../src/ts/utils/sheetCompat', () => ({
  renderAndWaitForElement: jest.fn(),
  closeSheet: jest.fn(),
  expandForCapture: jest.fn(),
}));

const frame = { imageData: 'data:image/jpeg;base64,AA', width: 10, height: 20 };
const startSession = jest.fn(async (..._args: any[]) => frame);
const handleInput = jest.fn(async (..._args: any[]): Promise<any> => null);
const hasSession = jest.fn((..._args: any[]) => false);
jest.mock('../src/ts/network/streaming/interactiveSession', () => ({
  startSession: (...args: any[]) => startSession(...args),
  handleInput: (...args: any[]) => handleInput(...args),
  hasSession: (...args: any[]) => hasSession(...args),
  endSession: jest.fn(),
  // An open session lets the screenshot route capture with no DOM.
  getSessionForSheet: jest.fn(() => ({ quality: 0.9, scale: 1 })),
  captureFrame: jest.fn(async () => frame),
  getFullBoundingBox: jest.fn(),
  clampCaptureOptions: (quality: any, scale: any, fallback: number) => ({ quality: quality ?? fallback, scale: scale ?? 1 }),
}));

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const sessionRouter = require('../src/ts/network/routers/interactiveSession').router;
const screenshotRouter = require('../src/ts/network/routers/sheetScreenshot').router;
/* eslint-enable @typescript-eslint/no-var-requires */

const start = getHandler(sessionRouter, 'interactive-session-start');
const input = getHandler(sessionRouter, 'interactive-input');
const screenshot = getHandler(screenshotRouter, 'sheet-screenshot');

function makeActor(playerLevel: number) {
  return {
    uuid: 'Actor.a1',
    sheet: {},
    testUserPermission: permFor({ 'gm-id': OWNER, 'player-id': playerLevel }),
  };
}

function setActor(actor: any) {
  (global as any).fromUuid = jest.fn(async () => actor);
}

/** The GM selects one token of the actor. */
function selectToken(actor: any) {
  const document = { sheet: {}, testUserPermission: actor.testUserPermission };
  (global as any).canvas = { tokens: { controlled: [{ actor, document }] } };
}

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).canvas = { tokens: { controlled: [] } };
});

describe('interactive-session-start', () => {
  const request = { sessionId: 's1', uuid: 'Actor.a1' };

  test('a player with OBSERVER only gets the not found error', async () => {
    setActor(makeActor(OBSERVER));
    const socket = makeSocket();
    await start({ ...request, userId: 'player-id' }, socket);

    expect(startSession).not.toHaveBeenCalled();
    expect(socket.last()).toEqual({
      type: 'interactive-session-error', sessionId: 's1', error: 'Entity not found', fatal: true,
    });
  });

  test('a player with OWNER starts a session', async () => {
    setActor(makeActor(OWNER));
    const socket = makeSocket();
    await start({ ...request, userId: 'player-id' }, socket);

    expect(startSession).toHaveBeenCalledTimes(1);
    expect(socket.last().type).toBe('interactive-session-started');
  });

  test.each([{ actor: true }, {}])('a player cannot use the selected form %j', async (extra) => {
    selectToken(makeActor(OWNER));
    const socket = makeSocket();
    await start({ sessionId: 's1', ...extra, selected: true, userId: 'player-id' }, socket);

    expect(startSession).not.toHaveBeenCalled();
    expect(socket.last()).toEqual({
      type: 'interactive-session-error', sessionId: 's1', error: 'Entity not found', fatal: true,
    });
  });

  test('a GM user and a request with no user keep the selected form', async () => {
    selectToken(makeActor(NONE));
    for (const userId of ['gm-id', undefined]) {
      const socket = makeSocket();
      await start({ sessionId: 's1', selected: true, userId }, socket);
      expect(socket.last().type).toBe('interactive-session-started');
    }
  });

  test('a GM user and a request with no user start a session', async () => {
    setActor(makeActor(NONE));
    for (const userId of ['gm-id', undefined]) {
      const socket = makeSocket();
      await start({ ...request, userId }, socket);
      expect(socket.last().type).toBe('interactive-session-started');
    }
  });
});

// The relay finds a session by sessionId, and ends it only for fatal true.
describe('session errors that the relay can use', () => {
  test('an unknown userId gives a fatal error with the sessionId', async () => {
    setActor(makeActor(OWNER));
    const socket = makeSocket();
    await start({ sessionId: 's1', uuid: 'Actor.a1', userId: 'nobody' }, socket);

    expect(startSession).not.toHaveBeenCalled();
    expect(socket.last()).toEqual({
      type: 'interactive-session-error', sessionId: 's1', error: 'User not found: nobody', fatal: true,
    });
  });

  test('an input for an unknown session gives a fatal error', async () => {
    const socket = makeSocket();
    await input({ sessionId: 'gone', action: 'click' }, socket);

    expect(socket.last()).toEqual({
      type: 'interactive-session-error', sessionId: 'gone', error: 'Interactive session not found', fatal: true,
    });
  });

  test('an input for a session that prepares gives an error that is not fatal', async () => {
    hasSession.mockReturnValueOnce(true);
    const socket = makeSocket();
    await input({ sessionId: 's1', action: 'click' }, socket);

    expect(socket.last()).toMatchObject({ type: 'interactive-session-error', sessionId: 's1', fatal: false });
  });

  test('an input for an active session gives the frame', async () => {
    handleInput.mockResolvedValueOnce(frame);
    const socket = makeSocket();
    await input({ sessionId: 's1', action: 'click' }, socket);

    expect(socket.last()).toMatchObject({ type: 'interactive-frame', sessionId: 's1', trigger: 'input' });
  });
});

describe('sheet-screenshot', () => {
  const request = { requestId: 'r1', format: 'jpeg' };
  const notFound = { type: 'sheet-screenshot-result', requestId: 'r1', error: 'Entity not found', success: false };

  test('a player with OBSERVER gets the image', async () => {
    setActor(makeActor(OBSERVER));
    const socket = makeSocket();
    await screenshot({ ...request, uuid: 'Actor.a1', userId: 'player-id' }, socket);

    expect(socket.last()).toMatchObject({ success: true, imageData: frame.imageData });
  });

  test('a player with no permission gets the not found error', async () => {
    setActor(makeActor(NONE));
    const socket = makeSocket();
    await screenshot({ ...request, uuid: 'Actor.a1', userId: 'player-id' }, socket);

    expect(socket.last()).toEqual(notFound);
  });

  test.each([{ actor: true }, {}])('a player cannot use the selected form %j', async (extra) => {
    selectToken(makeActor(OWNER));
    const socket = makeSocket();
    await screenshot({ ...request, ...extra, selected: true, userId: 'player-id' }, socket);

    expect(socket.last()).toEqual(notFound);
  });

  test('a GM user and a request with no user keep the selected form', async () => {
    selectToken(makeActor(NONE));
    for (const userId of ['gm-id', undefined]) {
      const socket = makeSocket();
      await screenshot({ ...request, selected: true, userId }, socket);
      expect(socket.last()).toMatchObject({ success: true });
    }
  });
});
