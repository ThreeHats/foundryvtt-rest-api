/** update-scene: an error of scene.update is a success only when the scene source changed. */
import { getHandler, makeSocket, setupFoundryGlobals, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: sceneRouter } = require('../src/ts/network/routers/scene');
/* eslint-enable @typescript-eslint/no-var-requires */

class DataModelValidationError extends Error {}

/** Foundry keeps an array as one value. */
function flattenObject(obj: any, prefix = ''): Record<string, any> {
  const flat: Record<string, any> = {};
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length) {
      Object.assign(flat, flattenObject(value, path));
    } else {
      flat[path] = value;
    }
  }
  return flat;
}

let scene: any;

/** A scene whose update throws `error`. With `stores`, the write is in the source before the throw. */
function setScene(error: Error | null, stores: boolean) {
  scene = {
    id: 'scene-1',
    name: 'Keep',
    _source: { _id: 'scene-1', width: 4000, grid: { size: 100 }, flags: { mod: { old: 1 } } },
    update: jest.fn(async (data: any) => {
      if (stores) {
        for (const [key, value] of Object.entries(flattenObject(data))) {
          if (key.includes('-=')) continue;
          const parts = key.split('.');
          let node = scene._source;
          for (const part of parts.slice(0, -1)) node = node[part] ??= {};
          node[parts[parts.length - 1]] = value;
        }
      }
      if (error) throw error;
    }),
    toObject: () => JSON.parse(JSON.stringify(scene._source)),
  };
  (global as any).game.scenes = { get: jest.fn((id: string) => (id === 'scene-1' ? scene : undefined)), find: jest.fn() };
}

async function update(data: Record<string, any>) {
  const socket = makeSocket();
  await getHandler(sceneRouter, 'update-scene')({ requestId: 'u', sceneId: 'scene-1', data }, socket);
  return socket.last();
}

beforeAll(() => {
  const f = (global as any).foundry;
  f.utils.flattenObject = flattenObject;
  f.data = { validation: { DataModelValidationError } };
});

describe('update-scene error of scene.update', () => {
  test('an error with no write in the scene source is an error reply', async () => {
    setScene(new Error('Scene validation errors: width: must be a positive number'), false);
    const msg = await update({ width: -5 });
    expect(msg.error).toBe('Scene validation errors: width: must be a positive number');
    expect(msg.data).toBeUndefined();
  });

  test('a nested value that is not in the source is an error reply', async () => {
    setScene(new Error('permission refused'), false);
    expect((await update({ grid: { size: 50 } })).error).toBe('permission refused');
    setScene(new Error('permission refused'), false);
    expect((await update({ 'grid.size': 50 })).error).toBe('permission refused');
  });

  test('a validation error is an error reply, also when the source changed', async () => {
    setScene(new DataModelValidationError('width: not valid'), true);
    const msg = await update({ width: 5000 });
    expect(msg.error).toBe('width: not valid');
  });

  test('an error for a request that asks for the stored values is an error reply', async () => {
    setScene(new Error('hook refused'), true);
    expect((await update({ width: 4000 })).error).toBe('hook refused');
  });

  test.each([
    ['a color in upper case', { backgroundColor: '#FF0000' }, { backgroundColor: '#ff0000' }],
    ['a number as a string', { width: '5000' }, { width: 5000 }],
    ['a name with a space at the end', { name: 'Cave ' }, { name: 'Cave' }],
    ['an embedded array', { tokens: [{ _id: 'a', x: 5 }] }, { tokens: [{ _id: 'a', x: 5, y: 0, name: 'Orc' }] }],
  ])('a render error after the write of %s, which Foundry stores in a clean form, is a success', async (_name, request, clean) => {
    setScene(null, false);
    scene.update.mockImplementation(async () => {
      Object.assign(scene._source, clean);
      throw new Error('Cannot read properties of null (reading "render")');
    });
    const msg = await update(request);
    expect(msg.error).toBeUndefined();
    expect(msg.data).toMatchObject(clean);
  });

  test('a render error after the write is a success with the new data', async () => {
    setScene(new Error('Cannot read properties of null (reading "render")'), true);
    const msg = await update({ width: 5000, grid: { size: 50 }, 'flags.mod.-=old': null });
    expect(msg.error).toBeUndefined();
    expect(msg.data).toMatchObject({ width: 5000, grid: { size: 50 } });
  });

  test('an update with no error is a success', async () => {
    setScene(null, true);
    const msg = await update({ width: 5000 });
    expect(msg.error).toBeUndefined();
    expect(msg.data.width).toBe(5000);
  });

  test('a scene that the update removed is an error reply', async () => {
    setScene(new Error('gone'), true);
    scene.update.mockImplementation(async () => {
      (global as any).game.scenes.get = jest.fn(() => undefined);
      throw new Error('gone');
    });
    expect((await update({ width: 5000 })).error).toBe('gone');
  });
});
