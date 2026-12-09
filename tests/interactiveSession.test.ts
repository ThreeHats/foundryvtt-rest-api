/**
 * The session store of the interactive sheet sessions. The DOM work
 * (render, style inline, capture) is mocked: the Jest environment has no DOM.
 */
import { loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

const toJpeg = jest.fn(async (..._args: any[]) => 'data:image/jpeg;base64,AA');
jest.mock('html-to-image', () => ({ toJpeg: (...args: any[]) => toJpeg(...args) }));

const renderAndWaitForElement = jest.fn();
const closeSheet = jest.fn();
jest.mock('../src/ts/utils/sheetCompat', () => ({
  renderAndWaitForElement: (...args: any[]) => renderAndWaitForElement(...args),
  closeSheet: (...args: any[]) => closeSheet(...args),
  getSheetElement: (sheet: any) => sheet.element ?? null,
}));

const removeStyles = jest.fn();
jest.mock('../src/ts/utils/inlineStyles', () => ({
  inlineDocumentStyles: jest.fn(async () => removeStyles),
}));
jest.mock('../src/ts/network/streaming/inputDispatcher', () => ({ dispatchInput: jest.fn() }));

const disconnect = jest.fn();
(global as any).MutationObserver = class {
  observe() { /* no DOM */ }
  disconnect() { disconnect(); }
};

/* eslint-disable @typescript-eslint/no-var-requires */
const {
  startSession, endSession, endAllSessions, getSessionForSheet, isSheetInSession, handleInput, captureFrame,
  clampCaptureOptions, leaveSheetToSessions,
} = require('../src/ts/network/streaming/interactiveSession');
/* eslint-enable @typescript-eslint/no-var-requires */

function makeElement(): any {
  return {
    style: {} as Record<string, string>,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 50 }),
    offsetWidth: 100, offsetHeight: 50, scrollWidth: 100, scrollHeight: 50,
  };
}

/** A sheet that renders at once. `rendered` is true when the GM had it open. */
function makeSheet(rendered = false): any {
  return { element: makeElement(), rendered };
}

/** A render that waits until the test calls `finish`. */
function slowRender() {
  let finish: () => void = () => undefined;
  renderAndWaitForElement.mockImplementationOnce((sheet: any) =>
    new Promise(resolve => { finish = () => resolve(sheet.element); }));
  return () => finish();
}

const noSend = () => undefined;
let nextId = 0;
const newId = () => `is_${++nextId}`;

beforeEach(() => {
  endAllSessions();
  jest.clearAllMocks();
  renderAndWaitForElement.mockImplementation(async (sheet: any) => sheet.element);
});

describe('endAllSessions', () => {
  test('is safe with no session', () => {
    expect(() => endAllSessions()).not.toThrow();
    expect(closeSheet).not.toHaveBeenCalled();
  });

  test('closes the sheet of each session and removes each session', async () => {
    const sheets = [makeSheet(), makeSheet()];
    const ids = [newId(), newId()];
    await startSession(ids[0], { sheet: sheets[0] }, {}, noSend);
    await startSession(ids[1], { sheet: sheets[1] }, {}, noSend);

    endAllSessions();

    expect(closeSheet).toHaveBeenCalledWith(sheets[0]);
    expect(closeSheet).toHaveBeenCalledWith(sheets[1]);
    expect(removeStyles).toHaveBeenCalledTimes(2);
    expect(disconnect).toHaveBeenCalledTimes(2);
    for (const sheet of sheets) expect(getSessionForSheet(sheet)).toBeUndefined();
    for (const id of ids) expect(endSession(id)).toBe(false);
  });
});

describe('clampCaptureOptions', () => {
  test.each([
    [undefined, undefined, { quality: 0.7, scale: 1 }],
    [null, null, { quality: 0.7, scale: 1 }],
    [0.5, 2, { quality: 0.5, scale: 2 }],
    [7, 50, { quality: 1, scale: 4 }],
    [0, 0.01, { quality: 0, scale: 0.01 }],
    [0.05, 0.1, { quality: 0.05, scale: 0.1 }],
    [-1, 0.25, { quality: 0, scale: 0.25 }],
    ['x', 'y', { quality: 0.7, scale: 1 }],
    [0.9, 0, { quality: 0.9, scale: 1 }],
    [0.9, -3, { quality: 0.9, scale: 1 }],
  ])('quality %p and scale %p', (quality, scale, expected) => {
    expect(clampCaptureOptions(quality, scale, 0.7)).toEqual(expected);
  });

  test('a session start uses the limits', async () => {
    const sheet = makeSheet();
    const frame = await startSession(newId(), { sheet }, { quality: 7, scale: 50 }, noSend);
    expect(toJpeg.mock.calls[0][1]).toMatchObject({ quality: 1, pixelRatio: 4 });
    expect(frame).toMatchObject({ width: 400, height: 200 });
  });
});

describe('captureFrame', () => {
  test('an override sets the quality and scale of one capture only', async () => {
    const sheet = makeSheet();
    await startSession(newId(), { sheet }, { quality: 0.7, scale: 1 }, noSend);
    const session = getSessionForSheet(sheet);
    toJpeg.mockClear();

    const frame = await captureFrame(session, false, { quality: 0.5, scale: 2 });

    expect(toJpeg.mock.calls[0][1]).toMatchObject({ quality: 0.5, pixelRatio: 2 });
    expect(frame).toMatchObject({ width: 200, height: 100 });
    expect(session).toMatchObject({ quality: 0.7, scale: 1 });

    await captureFrame(session);
    expect(toJpeg.mock.calls[1][1]).toMatchObject({ quality: 0.7, pixelRatio: 1 });
  });
});

describe('one sheet, two sessions', () => {
  test('a second start does not end the first, and the last end closes the sheet', async () => {
    const sheet = makeSheet();
    const first = newId();
    const second = newId();
    await startSession(first, { sheet }, {}, noSend);
    const send = jest.fn();

    await expect(startSession(second, { sheet }, {}, send)).resolves.not.toBeNull();

    expect(send).not.toHaveBeenCalled();
    expect(closeSheet).not.toHaveBeenCalled();
    expect(await handleInput(first, {})).not.toBeNull();
    expect(await handleInput(second, {})).not.toBeNull();

    expect(endSession(first)).toBe(true);
    expect(closeSheet).not.toHaveBeenCalled();
    expect(sheet.element.style.position).toBe('absolute');
    expect(isSheetInSession(sheet)).toBe(true);
    expect(await handleInput(first, {})).toBeNull();
    expect(await handleInput(second, {})).not.toBeNull();

    expect(endSession(second)).toBe(true);
    expect(closeSheet).toHaveBeenCalledTimes(1);
    expect(isSheetInSession(sheet)).toBe(false);
  });

  test('each session captures frames with its own quality and scale', async () => {
    const sheet = makeSheet();
    const first = newId();
    const second = newId();
    await startSession(first, { sheet }, { quality: 0.5, scale: 1 }, noSend);
    await startSession(second, { sheet }, { quality: 0.9, scale: 2 }, noSend);
    toJpeg.mockClear();

    expect(await handleInput(first, {})).toMatchObject({ width: 100, height: 50 });
    expect(await handleInput(second, {})).toMatchObject({ width: 200, height: 100 });

    expect(toJpeg.mock.calls[0][1]).toMatchObject({ quality: 0.5, pixelRatio: 1 });
    expect(toJpeg.mock.calls[1][1]).toMatchObject({ quality: 0.9, pixelRatio: 2 });
  });

  test.each([['first'], ['second']])('a sheet that the GM had open stays open when the %s session ends last', async (last) => {
    const sheet = makeSheet(true);
    sheet.element.style.left = '300px';
    const ids = [newId(), newId()];
    await startSession(ids[0], { sheet }, {}, noSend);
    await startSession(ids[1], { sheet }, {}, noSend);
    const order = last === 'first' ? [ids[1], ids[0]] : ids;

    endSession(order[0]);
    expect(sheet.element.style).toMatchObject({ position: 'absolute', left: '0' });

    endSession(order[1]);
    expect(closeSheet).not.toHaveBeenCalled();
    expect(sheet.element.style).toMatchObject({ position: '', left: '300px' });
    expect(removeStyles).toHaveBeenCalledTimes(2);
  });

  test('a second start does not stop a session that prepares', async () => {
    const sheet = makeSheet();
    const finishRender = slowRender();
    const firstId = newId();
    const first = startSession(firstId, { sheet }, {}, noSend);
    const second = newId();

    await expect(startSession(second, { sheet }, {}, noSend)).resolves.not.toBeNull();
    finishRender();

    await expect(first).resolves.not.toBeNull();
    expect(closeSheet).not.toHaveBeenCalled();
    expect(await handleInput(firstId, {})).not.toBeNull();
    endSession(firstId);
    endSession(second);
    expect(closeSheet).toHaveBeenCalledTimes(1);
  });

  test('a session that ends while it prepares leaves the sheet to the other session', async () => {
    const sheet = makeSheet();
    const finishRender = slowRender();
    const firstId = newId();
    const first = startSession(firstId, { sheet }, {}, noSend);
    const second = newId();
    await startSession(second, { sheet }, {}, noSend);

    endSession(firstId);
    finishRender();

    await expect(first).rejects.toThrow(/ended before it started/);
    expect(closeSheet).not.toHaveBeenCalled();
    expect(sheet.element.style.position).toBe('absolute');
    expect(await handleInput(second, {})).not.toBeNull();
    endSession(second);
    expect(closeSheet).toHaveBeenCalledTimes(1);
  });

  test('a second start that fails leaves the sheet to the first session', async () => {
    const sheet = makeSheet();
    const first = newId();
    await startSession(first, { sheet }, {}, noSend);
    renderAndWaitForElement.mockRejectedValueOnce(new Error('Sheet element did not appear'));

    await expect(startSession(newId(), { sheet }, {}, noSend)).rejects.toThrow(/did not appear/);

    expect(closeSheet).not.toHaveBeenCalled();
    expect(await handleInput(first, {})).not.toBeNull();
  });

  test('a session that the relay dropped does not block a new session', async () => {
    const sheet = makeSheet();
    await startSession(newId(), { sheet }, {}, noSend);
    const second = newId();

    await expect(startSession(second, { sheet }, {}, noSend)).resolves.not.toBeNull();
    expect(await handleInput(second, {})).not.toBeNull();
    endSession(second);
    expect(closeSheet).not.toHaveBeenCalled();

    endAllSessions();
    expect(closeSheet).toHaveBeenCalledTimes(1);
    expect(isSheetInSession(sheet)).toBe(false);
  });

  test('leaveSheetToSessions gives the close of the sheet to the last session', async () => {
    const sheet = makeSheet(true);
    expect(leaveSheetToSessions(sheet)).toBe(false);
    const id = newId();
    await startSession(id, { sheet }, {}, noSend);

    expect(leaveSheetToSessions(sheet)).toBe(true);
    expect(closeSheet).not.toHaveBeenCalled();

    endSession(id);
    expect(closeSheet).toHaveBeenCalledWith(sheet);
  });

  test('the sheet is free again after the session ends', async () => {
    const sheet = makeSheet();
    const id = newId();
    await startSession(id, { sheet }, {}, noSend);
    endSession(id);
    expect(isSheetInSession(sheet)).toBe(false);
    await expect(startSession(newId(), { sheet }, {}, noSend)).resolves.not.toBeNull();
  });

  test('a sheet that the GM had open stays open, with its styles put back', async () => {
    const sheet = makeSheet(true);
    sheet.element.style.left = '300px';
    sheet.element.style.width = '600px';
    const id = newId();
    await startSession(id, { sheet }, {}, noSend);
    expect(sheet.element.style).toMatchObject({ position: 'absolute', left: '0', width: 'auto' });

    endSession(id);

    expect(closeSheet).not.toHaveBeenCalled();
    expect(sheet.element.style).toMatchObject({ position: '', left: '300px', width: '600px' });
    expect(removeStyles).toHaveBeenCalledTimes(1);
  });

  test('a sheet that the session opened is closed at the end', async () => {
    const sheet = makeSheet(false);
    const id = newId();
    await startSession(id, { sheet }, {}, noSend);
    endSession(id);
    expect(closeSheet).toHaveBeenCalledWith(sheet);
  });
});

describe('an end request while the session prepares', () => {
  test('the end is found, and the start stops and closes the sheet', async () => {
    const sheet = makeSheet();
    const id = newId();
    const finishRender = slowRender();
    const started = startSession(id, { sheet }, {}, noSend);

    expect(endSession(id)).toBe(true);
    finishRender();

    await expect(started).rejects.toThrow(/ended before it started/);
    expect(closeSheet).toHaveBeenCalledWith(sheet);
    expect(toJpeg).not.toHaveBeenCalled();
    expect(getSessionForSheet(sheet)).toBeUndefined();
    expect(await handleInput(id, {})).toBeNull();
  });

  test('endAllSessions stops a session that prepares', async () => {
    const sheet = makeSheet();
    const finishRender = slowRender();
    const started = startSession(newId(), { sheet }, {}, noSend);

    endAllSessions();
    finishRender();

    await expect(started).rejects.toThrow(/ended before it started/);
    expect(closeSheet).toHaveBeenCalledWith(sheet);
  });

  test('a render that fails removes the session and closes the sheet', async () => {
    const sheet = makeSheet();
    const id = newId();
    renderAndWaitForElement.mockRejectedValueOnce(new Error('Sheet element did not appear'));

    await expect(startSession(id, { sheet }, {}, noSend)).rejects.toThrow(/did not appear/);

    expect(closeSheet).toHaveBeenCalledWith(sheet);
    expect(endSession(id)).toBe(false);
    // The id is free again.
    expect(await startSession(id, { sheet: makeSheet() }, {}, noSend)).not.toBeNull();
  });
});
