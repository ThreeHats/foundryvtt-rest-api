/**
 * sheet-screenshot with no open session: the route renders the sheet itself.
 * The DOM work is mocked: the Jest environment has no DOM.
 */
import { setupFoundryGlobals, makeSocket, getHandler, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

const toPng = jest.fn(async (..._args: any[]) => 'data:image/png;base64,AA');
const toJpeg = jest.fn(async (..._args: any[]) => 'data:image/jpeg;base64,AA');
jest.mock('html-to-image', () => ({
  toPng: (...args: any[]) => toPng(...args),
  toJpeg: (...args: any[]) => toJpeg(...args),
}));

const renderAndWaitForElement = jest.fn();
const closeSheet = jest.fn();
const restoreSize = jest.fn();
jest.mock('../src/ts/utils/sheetCompat', () => ({
  renderAndWaitForElement: (...args: any[]) => renderAndWaitForElement(...args),
  closeSheet: (...args: any[]) => closeSheet(...args),
  expandForCapture: () => restoreSize,
}));

const getSessionForSheet = jest.fn();
const isSheetInSession = jest.fn();
const leaveSheetToSessions = jest.fn();
const captureFrame = jest.fn();
jest.mock('../src/ts/network/streaming/interactiveSession', () => ({
  getSessionForSheet: (...args: any[]) => getSessionForSheet(...args),
  isSheetInSession: (...args: any[]) => isSheetInSession(...args),
  leaveSheetToSessions: (...args: any[]) => leaveSheetToSessions(...args),
  captureFrame: (...args: any[]) => captureFrame(...args),
  getFullBoundingBox: () => ({ width: 100, height: 50 }),
  clampCaptureOptions: (...args: any[]) =>
    jest.requireActual('../src/ts/network/streaming/interactiveSession').clampCaptureOptions(...args),
}));

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router } = require('../src/ts/network/routers/sheetScreenshot');
/* eslint-enable @typescript-eslint/no-var-requires */
const screenshot = getHandler(router, 'sheet-screenshot');

const element = { offsetWidth: 100, offsetHeight: 50, scrollWidth: 100, scrollHeight: 50 };
const failed = { type: 'sheet-screenshot-result', requestId: 'r1', success: false };

function useSheet(rendered: boolean) {
  const sheet = { rendered };
  (global as any).fromUuid = jest.fn(async () => ({ sheet }));
  return sheet;
}

async function request(extra: Record<string, any> = {}) {
  const socket = makeSocket();
  await screenshot({ requestId: 'r1', uuid: 'Actor.a1', ...extra }, socket);
  return socket.last();
}

beforeEach(() => {
  jest.clearAllMocks();
  getSessionForSheet.mockReturnValue(undefined);
  isSheetInSession.mockReturnValue(false);
  leaveSheetToSessions.mockReturnValue(false);
  renderAndWaitForElement.mockResolvedValue(element);
});

// A capture of the session that runs at the same time must not read the screenshot values.
test('an open session gives the capture, and its quality and scale do not change', async () => {
  useSheet(true);
  const session = { quality: 0.7, scale: 1 };
  getSessionForSheet.mockReturnValue(session);
  let seenDuringCapture: any;
  captureFrame.mockImplementation(async () => {
    seenDuringCapture = { ...session };
    throw new Error('capture failed');
  });

  expect(await request({ format: 'jpeg', quality: 0.5, scale: 2 })).toMatchObject({ success: false });

  expect(captureFrame).toHaveBeenCalledWith(session, false, { quality: 0.5, scale: 2 });
  expect(seenDuringCapture).toEqual({ quality: 0.7, scale: 1 });
  expect(session).toEqual({ quality: 0.7, scale: 1 });
});

test('the scale and the quality have a limit', async () => {
  useSheet(false);
  expect(await request({ format: 'jpeg', scale: 50, quality: 7 })).toMatchObject({ success: true, width: 400, height: 200 });
  expect(toJpeg.mock.calls[0][1]).toMatchObject({ pixelRatio: 4, quality: 1 });
});

test('a sheet that the request opened is closed after the capture', async () => {
  const sheet = useSheet(false);
  expect(await request()).toMatchObject({ success: true, width: 100, height: 50 });
  expect(restoreSize).toHaveBeenCalledTimes(1);
  expect(closeSheet).toHaveBeenCalledWith(sheet);
});

test('a sheet that the GM had open stays open, with its size put back', async () => {
  useSheet(true);
  expect(await request()).toMatchObject({ success: true });
  expect(restoreSize).toHaveBeenCalledTimes(1);
  expect(closeSheet).not.toHaveBeenCalled();
});

test('a capture that fails puts the size back and keeps a sheet that the GM had open', async () => {
  useSheet(true);
  toPng.mockRejectedValueOnce(new Error('tainted canvas'));
  expect(await request()).toEqual({ ...failed, error: 'Failed to capture sheet screenshot' });
  expect(restoreSize).toHaveBeenCalledTimes(1);
  expect(closeSheet).not.toHaveBeenCalled();
});

// The element can still appear after the wait.
test('a render that fails closes a sheet that the request opened', async () => {
  const sheet = useSheet(false);
  renderAndWaitForElement.mockRejectedValueOnce(new Error('Sheet element did not appear'));
  expect(await request()).toEqual({ ...failed, error: 'Failed to capture sheet screenshot' });
  expect(closeSheet).toHaveBeenCalledWith(sheet);
});

test('a session that prepares on the sheet: no render, no close', async () => {
  useSheet(false);
  isSheetInSession.mockReturnValue(true);
  expect(await request()).toEqual({
    ...failed, error: 'An interactive session for this sheet is starting. Try again.',
  });
  expect(renderAndWaitForElement).not.toHaveBeenCalled();
  expect(closeSheet).not.toHaveBeenCalled();
});

describe('a session that starts on the sheet during the capture', () => {
  test('the request does not close the sheet: the last session closes it', async () => {
    const sheet = useSheet(false);
    leaveSheetToSessions.mockReturnValue(true);
    expect(await request()).toMatchObject({ success: true });
    expect(leaveSheetToSessions).toHaveBeenCalledWith(sheet);
    expect(closeSheet).not.toHaveBeenCalled();
  });

  test('a capture that fails does not close the sheet', async () => {
    useSheet(false);
    leaveSheetToSessions.mockReturnValue(true);
    toPng.mockRejectedValueOnce(new Error('tainted canvas'));
    expect(await request()).toMatchObject({ success: false });
    expect(closeSheet).not.toHaveBeenCalled();
  });

  test('a sheet that the GM had open is not given to the sessions', async () => {
    useSheet(true);
    expect(await request()).toMatchObject({ success: true });
    expect(leaveSheetToSessions).not.toHaveBeenCalled();
  });
});
