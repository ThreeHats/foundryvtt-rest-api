/**
 * upload-file decode and timer: the browser decodes the data URL, and the abort
 * timer of the Foundry POST grows with the file size.
 */
import { getHandler, makeSocket, setupFoundryGlobals, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals({ game: { world: { id: 'my-world' }, data: { files: { storages: ['data'] } } } });

(global as any).foundry.utils.getRoute = (path: string) => `/${String(path).replace(/(^\/+)|(\/+$)/g, '')}`;

const realFetch = (global as any).fetch;
const MB = 1024 * 1024;

/* eslint-disable @typescript-eslint/no-var-requires */
const { router, uploadTimeoutMs } = require('../src/ts/network/routers/fileSystem');
const { ModuleLogger } = require('../src/ts/utils/logger');
/* eslint-enable @typescript-eslint/no-var-requires */

const uploadHandler = getHandler(router, 'upload-file');

describe('uploadTimeoutMs', () => {
  test.each([
    [0, 10_000],
    [1, 11_000],
    [50 * MB, 60_000],
    [250 * MB, 260_000],
    [500 * MB, 510_000],
    [2000 * MB, 600_000],
  ])('%d bytes give %d ms', (bytes, expected) => {
    expect(uploadTimeoutMs(bytes)).toBe(expected);
  });
});

describe('upload-file', () => {
  let uploaded: File | undefined;
  let foundryReply: any;

  beforeEach(() => {
    jest.clearAllMocks();
    uploaded = undefined;
    foundryReply = { ok: true, status: 200, json: async () => ({ path: 'assets/file.bin' }) };
    (global as any).FilePicker = {
      createDirectory: jest.fn(async () => {}),
      browse: jest.fn(async () => { throw new Error('not found'); }),
    };
    (global as any).fetch = jest.fn(async (url: string, init?: { body: FormData }) => {
      if (String(url).startsWith('data:')) return realFetch(url);
      uploaded = init?.body.get('upload') as File;
      return foundryReply;
    });
  });

  async function upload(data: Record<string, any>) {
    const socket = makeSocket();
    await uploadHandler({ requestId: 'u1', path: 'assets', filename: 'file.bin', ...data }, socket);
    return socket.last();
  }

  test('a data URL decodes to the same bytes through fetch', async () => {
    const bytes = new Uint8Array(1024);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7) % 256;
    const fileData = `data:application/octet-stream;base64,${Buffer.from(bytes).toString('base64')}`;

    const result = await upload({ fileData, mimeType: 'application/octet-stream' });

    expect(result.success).toBe(true);
    expect((global as any).fetch).toHaveBeenCalledWith(fileData);
    expect(uploaded).toBeDefined();
    expect(new Uint8Array(await uploaded!.arrayBuffer())).toEqual(bytes);
    expect(uploaded!.type).toBe('application/octet-stream');
  });

  test.each([
    'data:text/plain,aGVsbG8=',
    'data:text/plain;charset=utf-8,aGVsbG8=',
    'data:text/plain;BASE64,aGVsbG8=',
  ])('%s stores the decoded bytes', async (fileData) => {
    const result = await upload({ fileData });

    expect(result.success).toBe(true);
    expect(await uploaded!.text()).toBe('hello');
  });

  test.each([
    [{ error: 'User [abc] does not have permission to upload files.' }, 'Upload failed: User [abc] does not have permission to upload files.'],
    [{ error: 'You may not upload to this location', path: 'assets/file.bin' }, 'Upload failed: You may not upload to this location'],
    [{ status: 'success' }, 'Upload failed: Foundry did not report the path of the file'],
    [null, 'Upload failed: Foundry did not report the path of the file'],
  ])('a 200 reply with the body %j gives a failed result', async (body, error) => {
    foundryReply = { ok: true, status: 200, json: async () => body };

    const result = await upload({ fileData: 'data:text/plain;base64,aGVsbG8=' });

    expect(result).toEqual({ type: 'upload-file-result', requestId: 'u1', success: false, error });
  });

  test('the result has the path that Foundry reports', async () => {
    foundryReply = { ok: true, status: 200, json: async () => ({ status: 'success', path: 'assets/stored.bin' }) };

    const result = await upload({ fileData: 'data:text/plain;base64,aGVsbG8=' });

    expect(result).toEqual({ type: 'upload-file-result', requestId: 'u1', success: true, path: 'assets/stored.bin' });
  });

  describe('the exists probe', () => {
    const FILE_DATA = 'data:text/plain;base64,aGVsbG8=';

    function listed(...files: string[]) {
      (global as any).FilePicker.browse = jest.fn(async () => ({ files }));
    }

    test.each([
      [['assets/a.png'], 'a.png'],
      [['assets/my%20map.png'], 'my map.png'],
      [['assets/50%off.png', 'assets/a.png'], 'a.png'],
      [['assets/50%off.png'], '50%off.png'],
    ])('case %#: a listed name is refused with no overwrite', async (files, filename) => {
      listed(...files);

      const result = await upload({ filename, fileData: FILE_DATA });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/already exists/);
      expect(uploaded).toBeUndefined();
    });

    test('a listed file is replaced with overwrite', async () => {
      listed('assets/a.png');

      const result = await upload({ filename: 'a.png', overwrite: true, fileData: FILE_DATA });

      expect(result.success).toBe(true);
      expect(uploaded).toBeDefined();
    });

    test('a name that is not listed uploads', async () => {
      listed('assets/50%off.png', 'assets/a.png');

      const result = await upload({ filename: 'b.png', fileData: FILE_DATA });

      expect(result.success).toBe(true);
      expect(uploaded).toBeDefined();
    });
  });

  test('the abort timer follows the file size', async () => {
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    const bytes = Buffer.alloc(3 * MB, 1);
    const fileData = `data:application/octet-stream;base64,${bytes.toString('base64')}`;

    const result = await upload({ fileData });

    expect(result.success).toBe(true);
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 13_000);
    setTimeoutSpy.mockRestore();
  });

  test('the abort of the Foundry POST gives the time limit in the error', async () => {
    // A real fetch rejects with the reason of the abort signal.
    (global as any).fetch = jest.fn((url: string, init?: any) => {
      if (String(url).startsWith('data:')) return realFetch(url);
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      });
    });
    const realSetTimeout = global.setTimeout;
    // A file of 5 bytes has a limit of 11 s. The spy makes that timer 5 ms.
    const spy = jest.spyOn(global, 'setTimeout').mockImplementation(((fn: any, ms?: number, ...rest: any[]) =>
      realSetTimeout(fn, ms === 11_000 ? 5 : ms, ...rest)) as any);

    const result = await upload({ fileData: 'data:text/plain;base64,aGVsbG8=' });
    spy.mockRestore();

    expect(result).toEqual({
      type: 'upload-file-result',
      requestId: 'u1',
      success: false,
      error: 'Foundry did not complete the upload in 11 s',
    });
  });

  test('no log call receives the file data', async () => {
    const fileData = `data:application/octet-stream;base64,${Buffer.from('a secret payload').toString('base64')}`;

    const result = await upload({ fileData });

    expect(result.success).toBe(true);
    const logged = JSON.stringify(
      ['debug', 'info', 'warn', 'error'].flatMap(level => (ModuleLogger[level] as jest.Mock).mock.calls)
    );
    expect(logged).not.toContain(fileData.split(',')[1]);
    expect(logged).toContain('path=assets filename=file.bin');
  });

  test.each([
    ['text/plain;base64,aGVsbG8=', /must be a data URL/],
    ['data:text/plain;base64,', /empty/],
  ])('%s is refused', async (fileData, reason) => {
    const result = await upload({ fileData });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(reason);
    expect(uploaded).toBeUndefined();
  });

  test.each([
    'modules./x/scripts', 'modules /x', 'worlds./w', 'Systems . /dnd5e', 'modules',
    'worlds', 'worlds/my-world', 'worlds/my-world./', 'worlds/other-world/assets',
    'worlds/my-world/data', 'worlds/my-world/Data ./actors', 'worlds/My-World/packs/x', 'worlds/my-world/PACKS.',
  ])(
    'the protected folder in %s is refused',
    async (path) => {
      const result = await upload({ path, fileData: 'data:text/plain;base64,aGVsbG8=' });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/does not write into/);
      expect(uploaded).toBeUndefined();
    }
  );

  test.each([
    'worlds/my-world/assets', 'worlds/my-world/assets/maps', 'Worlds/My-World/scenes',
    'worlds/my-world/database', 'worlds/my-world/assets/data',
  ])(
    'the folder %s of the current world is permitted',
    async (path) => {
      const result = await upload({ path, fileData: 'data:text/plain;base64,aGVsbG8=' });

      expect(result.error).toBeUndefined();
      expect(result.success).toBe(true);
      expect(uploaded).toBeDefined();
    }
  );

  test('a world path is refused when the world has no id', async () => {
    const world = (global as any).game.world;
    (global as any).game.world = undefined;
    try {
      const result = await upload({ path: 'worlds/undefined/assets', fileData: 'data:text/plain;base64,aGVsbG8=' });

      expect(result.error).toMatch(/does not write into/);
      expect(uploaded).toBeUndefined();
    } finally {
      (global as any).game.world = world;
    }
  });

  test.each([
    [{ path: 'assets/.../x' }, /path segment cannot be only dots and spaces/],
    [{ path: 'assets/ . /x' }, /path segment cannot be only dots and spaces/],
    [{ path: 'assets/a:b' }, /cannot hold a colon, a backslash or a control character/],
    [{ path: 'assets\\x' }, /cannot hold a colon, a backslash or a control character/],
    [{ filename: 'file.bin::$DATA' }, /file name/],
    [{ filename: 'a\u0007.bin' }, /a path separator, a colon or a control character/],
    [{ filename: '. .' }, /file name/],
  ])('%j is refused', async (target, reason) => {
    const result = await upload({ ...target, fileData: 'data:text/plain;base64,aGVsbG8=' });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(reason);
    expect(uploaded).toBeUndefined();
  });
});
