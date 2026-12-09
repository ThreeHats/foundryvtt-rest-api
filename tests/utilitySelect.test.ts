/**
 * The `select` route's `data` matcher (utility router). Foundry v14 removed
 * the bare getProperty global, so the matcher must go through readPath
 * (foundry.utils.getProperty). This file defines no bare getProperty global,
 * so a regression back to the bare call fails these tests.
 */
import { getHandler, makeSocket, setupFoundryGlobals, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: utilityRouter } = require('../src/ts/network/routers/utility');
/* eslint-enable @typescript-eslint/no-var-requires */

function makeTokenDoc(id: string, overrides: any = {}) {
  return {
    id,
    uuid: `Scene.s1.Token.${id}`,
    name: `Token ${id}`,
    actor: null,
    toObject() { return { name: `Token ${id}`, hidden: false }; },
    ...overrides,
  };
}

let tokens: any[];
let placeables: Record<string, any>;

beforeEach(() => {
  jest.clearAllMocks();
  tokens = [
    makeTokenDoc('t1', { actor: { system: { attributes: { hp: { value: 10 } } } } }),
    makeTokenDoc('t2', {
      actor: { system: { attributes: { hp: { value: 3 } } } },
      toObject() { return { name: 'Token t2', hidden: true }; },
    }),
  ];
  // The active scene is not the viewed scene. Its token has no placeable on the canvas.
  const otherToken = makeTokenDoc('other', { uuid: 'Scene.active.Token.other' });
  (global as any).game.scenes.active = {
    id: 'active',
    tokens: { contents: [otherToken], filter: (fn: (t: any) => boolean) => [otherToken].filter(fn) },
  };
  placeables = { t1: { control: jest.fn() }, t2: { control: jest.fn() } };
  (global as any).canvas = {
    scene: {
      id: 's1',
      tokens: {
        contents: tokens,
        filter: (fn: (t: any) => boolean) => tokens.filter(fn),
      },
    },
    tokens: {
      get: jest.fn((id: string) => placeables[id]),
      releaseAll: jest.fn(),
      controlled: [],
    },
  };
});

test('select with all uses the tokens of the viewed scene, not of the active scene', async () => {
  const socket = makeSocket();
  await getHandler(utilityRouter, 'select')({ requestId: 'sel-4', all: true, overwrite: true }, socket);

  expect(socket.last()).toMatchObject({
    success: true, count: 2, selected: ['Scene.s1.Token.t1', 'Scene.s1.Token.t2'],
  });
  expect(placeables.t1.control).toHaveBeenCalled();
  expect(placeables.t2.control).toHaveBeenCalled();
});

test('select counts only the tokens that the canvas has', async () => {
  delete placeables.t2;
  const socket = makeSocket();
  await getHandler(utilityRouter, 'select')({ requestId: 'sel-5', all: true }, socket);

  expect(socket.last()).toMatchObject({ success: true, count: 1, selected: ['Scene.s1.Token.t1'] });
  expect(socket.last().message).toBe('1 entities selected');
});

test('selected works when no scene is active but the canvas shows a scene', async () => {
  (global as any).game.scenes.active = null;
  const socket = makeSocket();
  await getHandler(utilityRouter, 'selected')({ requestId: 'sel-6' }, socket);

  expect(socket.last()).toMatchObject({ success: true, selected: [] });
});

test('select matches on an actor.* dotted path', async () => {
  const socket = makeSocket();
  await getHandler(utilityRouter, 'select')({
    requestId: 'sel-1',
    data: { 'actor.system.attributes.hp.value': 10 },
  }, socket);

  const msg = socket.last();
  expect(msg.success).toBe(true);
  expect(msg.selected).toEqual(['Scene.s1.Token.t1']);
});

test('select matches on a token-data dotted path', async () => {
  const socket = makeSocket();
  await getHandler(utilityRouter, 'select')({
    requestId: 'sel-2',
    data: { hidden: true },
  }, socket);

  expect(socket.last().selected).toEqual(['Scene.s1.Token.t2']);
});

test('select errors when nothing matches', async () => {
  const socket = makeSocket();
  await getHandler(utilityRouter, 'select')({
    requestId: 'sel-3',
    data: { 'actor.system.attributes.hp.value': 999 },
  }, socket);

  expect(socket.last().error).toMatch(/No matching entities/);
});
