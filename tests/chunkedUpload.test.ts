/**
 * Chunked upload receive: the relay sends `upload-file` with
 * `transfer: "chunked"`, then `upload-file-chunk` messages in order. The module
 * checks each chunk, joins the parts into one Blob and posts it to Foundry once.
 */
import { getHandler, makeSocket, setupFoundryGlobals, loggerMock, playerUser } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals({ game: { world: { id: 'my-world' }, data: { files: { storages: ['data'] } } } });

(global as any).foundry.utils.getRoute = (path: string) => `/${String(path).replace(/(^\/+)|(\/+$)/g, '')}`;

/* eslint-disable @typescript-eslint/no-var-requires */
const { router } = require('../src/ts/network/routers/fileSystem');
const chunked = require('../src/ts/utils/chunkedUpload');
const { ModuleLogger } = require('../src/ts/utils/logger');
/* eslint-enable @typescript-eslint/no-var-requires */

const startHandler = getHandler(router, 'upload-file');
const chunkHandler = getHandler(router, 'upload-file-chunk');
const abortHandler = getHandler(router, 'upload-file-abort');

const CHUNK = 4;

function bytesOf(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 31 + 7) % 256;
  return bytes;
}

function startMessage(id: string, size: number, extra: Record<string, any> = {}) {
  return {
    type: 'upload-file',
    requestId: id,
    uploadId: id,
    transfer: 'chunked',
    path: 'assets',
    filename: 'file.bin',
    mimeType: 'application/octet-stream',
    size,
    chunkCount: Math.ceil(size / CHUNK),
    chunkBytes: CHUNK,
    ...extra,
  };
}

function chunkMessages(id: string, bytes: Uint8Array) {
  const total = Math.ceil(bytes.length / CHUNK);
  return Array.from({ length: total }, (_, index) => {
    const part = bytes.subarray(index * CHUNK, (index + 1) * CHUNK);
    return {
      type: 'upload-file-chunk',
      uploadId: id,
      index,
      total,
      final: index === total - 1,
      bytes: part.length,
      data: Buffer.from(part).toString('base64'),
    };
  });
}

async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
}

let posts: File[];
let socket: ReturnType<typeof makeSocket>;

beforeEach(() => {
  jest.clearAllMocks();
  chunked.dropChunkedUploads();
  posts = [];
  socket = makeSocket();
  (global as any).game.user = { id: 'gm-id', isGM: true };
  (global as any).FilePicker = {
    createDirectory: jest.fn(async () => {}),
    browse: jest.fn(async () => { throw new Error('not found'); }),
  };
  (global as any).fetch = jest.fn(async (_url: string, init?: { body: FormData }) => {
    posts.push(init?.body.get('upload') as File);
    return { ok: true, status: 200, json: async () => ({ path: 'assets/file.bin' }) };
  });
});

afterEach(() => {
  chunked.dropChunkedUploads();
  jest.useRealTimers();
});

function errorResult() {
  return expect.objectContaining({
    type: 'upload-file-result',
    requestId: 'up1',
    success: false,
    error: chunked.INCOMPLETE_ERROR,
  });
}

describe('a complete transfer', () => {
  test.each([
    ['three chunks', 10],
    ['one chunk', 3],
  ])('%s join to the same bytes and post once', async (_name, size) => {
    const bytes = bytesOf(size);
    await startHandler(startMessage('up1', size), socket);
    for (const message of chunkMessages('up1', bytes)) chunkHandler(message, socket);
    await flush();

    expect((global as any).fetch).toHaveBeenCalledTimes(1);
    expect(posts).toHaveLength(1);
    expect(posts[0].name).toBe('file.bin');
    expect(posts[0].type).toBe('application/octet-stream');
    expect(new Uint8Array(await posts[0].arrayBuffer())).toEqual(bytes);
    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(socket.last()).toEqual({
      type: 'upload-file-result',
      requestId: 'up1',
      success: true,
      path: 'assets/file.bin',
    });
    expect(chunked.openChunkedUploadCount()).toBe(0);
  });

  test('the start message sends nothing and posts nothing', async () => {
    await startHandler(startMessage('up1', 10), socket);

    expect(socket.send).not.toHaveBeenCalled();
    expect((global as any).fetch).not.toHaveBeenCalled();
    expect(chunked.openChunkedUploadCount()).toBe(1);
  });

  test('no log call receives the chunk data', async () => {
    const bytes = bytesOf(10);
    const messages = chunkMessages('up1', bytes);
    await startHandler(startMessage('up1', 10), socket);
    for (const message of messages) chunkHandler(message, socket);
    await flush();

    const logged = JSON.stringify(
      ['debug', 'info', 'warn', 'error'].flatMap(level => (ModuleLogger[level] as jest.Mock).mock.calls)
    );
    for (const message of messages) expect(logged).not.toContain(message.data);
    expect(logged).toContain('size=10');
  });
});

describe('chunk checks', () => {
  async function runWith(mutate: (messages: any[]) => any[]) {
    await startHandler(startMessage('up1', 10), socket);
    for (const message of mutate(chunkMessages('up1', bytesOf(10)))) chunkHandler(message, socket);
    await flush();
  }

  test.each<[string, (m: any[]) => any[]]>([
    ['a chunk out of order', m => [m[1], m[0], m[2]]],
    ['a repeated chunk', m => [m[0], m[0], m[1], m[2]]],
    ['a wrong bytes value', m => [m[0], { ...m[1], bytes: 3 }, m[2]]],
    ['final on the wrong chunk', m => [m[0], { ...m[1], final: true }, m[2]]],
    ['a missing final flag', m => [m[0], m[1], { ...m[2], final: false }]],
    ['a wrong total', m => [{ ...m[0], total: 4 }, m[1], m[2]]],
    ['data that is not base64', m => [m[0], { ...m[1], data: '!!!!' }, m[2]]],
  ])('%s gives the contract error and drops the entry', async (_name, mutate) => {
    await runWith(mutate);

    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(socket.last()).toEqual(errorResult());
    expect((global as any).fetch).not.toHaveBeenCalled();
    expect(chunked.openChunkedUploadCount()).toBe(0);
  });

  test('a wrong total size gives the contract error', async () => {
    // 3 chunks of 4 bytes give 12 bytes, and the start message said 10.
    await startHandler(startMessage('up1', 10), socket);
    const messages = chunkMessages('up1', bytesOf(12));
    for (const message of messages) chunkHandler(message, socket);
    await flush();

    expect(socket.last()).toEqual(errorResult());
    expect((global as any).fetch).not.toHaveBeenCalled();
  });

  test('a chunk before the start is ignored', async () => {
    chunkHandler(chunkMessages('up1', bytesOf(10))[0], socket);
    await flush();

    expect(socket.send).not.toHaveBeenCalled();
    expect(chunked.openChunkedUploadCount()).toBe(0);
  });

  test('a chunk for an unknown id is ignored', async () => {
    await startHandler(startMessage('up1', 10), socket);
    chunkHandler(chunkMessages('other', bytesOf(10))[0], socket);
    await flush();

    expect(socket.send).not.toHaveBeenCalled();
    expect(chunked.openChunkedUploadCount()).toBe(1);
  });
});

describe('start checks', () => {
  test('a failed permission check sends the failed result and keeps no entry', async () => {
    const player = { ...playerUser, can: jest.fn(() => false) };
    (global as any).game.users.get.mockImplementationOnce((id: string) => (id === player.id ? player : undefined));

    await startHandler(startMessage('up1', 10, { userId: player.id }), socket);

    expect(socket.last()).toEqual(expect.objectContaining({ requestId: 'up1', success: false }));
    expect(chunked.openChunkedUploadCount()).toBe(0);
  });

  test('a refused path sends the failed result and keeps no entry', async () => {
    await startHandler(startMessage('up1', 10, { path: 'modules/x' }), socket);

    expect(socket.last()).toEqual(expect.objectContaining({ requestId: 'up1', success: false }));
    expect(chunked.openChunkedUploadCount()).toBe(0);
  });

  test.each([
    ['a chunkCount that does not fit the size', { chunkCount: 2 }],
    ['a size of 0', { size: 0, chunkCount: 1 }],
    ['a size that is not an integer', { size: 2.5 }],
    ['an uploadId that is not the request ID', { uploadId: 'other' }],
  ])('%s is refused', async (_name, extra) => {
    await startHandler(startMessage('up1', 10, extra), socket);

    expect(socket.last()).toEqual(expect.objectContaining({ requestId: 'up1', success: false }));
    expect(chunked.openChunkedUploadCount()).toBe(0);
  });

  test('a start that repeats an open id gets a failed result and frees the slot', async () => {
    await startHandler(startMessage('up1', 10), socket);
    await startHandler(startMessage('up1', 10), socket);

    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(socket.last()).toEqual(expect.objectContaining({
      requestId: 'up1',
      success: false,
      error: 'Upload up1 is already open',
    }));
    expect(chunked.openChunkedUploadCount()).toBe(0);

    // No later chunk of that id reaches Foundry.
    for (const message of chunkMessages('up1', bytesOf(10))) chunkHandler(message, socket);
    await flush();
    expect((global as any).fetch).not.toHaveBeenCalled();
    expect(socket.send).toHaveBeenCalledTimes(1);
  });

  test('the third open upload gets a failed result', async () => {
    await startHandler(startMessage('a', 10), socket);
    await startHandler(startMessage('b', 10), socket);
    await startHandler(startMessage('c', 10), socket);

    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(socket.last()).toEqual(expect.objectContaining({
      requestId: 'c',
      success: false,
      error: 'Too many uploads to this world. Try again later.',
    }));
    expect(chunked.openChunkedUploadCount()).toBe(2);
  });
});

describe('cleanup', () => {
  test('the abort message drops the entry and sends nothing', async () => {
    await startHandler(startMessage('up1', 10), socket);
    const messages = chunkMessages('up1', bytesOf(10));
    chunkHandler(messages[0], socket);
    abortHandler({ type: 'upload-file-abort', uploadId: 'up1', reason: 'caller left' }, socket);
    chunkHandler(messages[1], socket);
    chunkHandler(messages[2], socket);
    await flush();

    expect(socket.send).not.toHaveBeenCalled();
    expect((global as any).fetch).not.toHaveBeenCalled();
    expect(chunked.openChunkedUploadCount()).toBe(0);
  });

  test('dropChunkedUploads drops every open entry', async () => {
    await startHandler(startMessage('a', 10), socket);
    await startHandler(startMessage('b', 10), socket);

    chunked.dropChunkedUploads();

    expect(chunked.openChunkedUploadCount()).toBe(0);
    expect(socket.send).not.toHaveBeenCalled();
  });

  test('60 s with no chunk sends the timeout result', async () => {
    jest.useFakeTimers();
    await startHandler(startMessage('up1', 10), socket);
    chunkHandler(chunkMessages('up1', bytesOf(10))[0], socket);

    jest.advanceTimersByTime(59_999);
    expect(socket.send).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    expect(socket.last()).toEqual({
      type: 'upload-file-result',
      requestId: 'up1',
      success: false,
      error: chunked.IDLE_ERROR,
    });
    expect(chunked.openChunkedUploadCount()).toBe(0);
  });

  test('each chunk resets the 60 s timer', async () => {
    jest.useFakeTimers();
    await startHandler(startMessage('up1', 10), socket);
    const messages = chunkMessages('up1', bytesOf(10));

    jest.advanceTimersByTime(50_000);
    chunkHandler(messages[0], socket);
    jest.advanceTimersByTime(50_000);

    expect(socket.send).not.toHaveBeenCalled();
    expect(chunked.openChunkedUploadCount()).toBe(1);
  });
});
