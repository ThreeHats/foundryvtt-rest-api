/**
 * fileSystem router policy: the download host allowlist, the download path
 * rules, and the upload path rules.
 *
 * The fetch runs in the browser of the GM, on the network of the GM and with the
 * Foundry session cookies of the GM. A caller-supplied host would therefore make
 * the endpoint a request-forgery proxy into that network, so only the Foundry
 * origin and the configured S3 endpoint are allowed. On the Foundry origin, the
 * files of another world, the world database and Foundry views are refused.
 */
import { getHandler, makeSocket, setupFoundryGlobals, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

const FOUNDRY_ORIGIN = 'https://foundry.example';

setupFoundryGlobals({ game: { world: { id: 'my-world' } } });

const realFetch = (global as any).fetch;

(global as any).window = {
  ...(global as any).window,
  location: { origin: FOUNDRY_ORIGIN, href: `${FOUNDRY_ORIGIN}/game` },
};
(global as any).foundry.utils.getRoute = (path: string) => `/${String(path).replace(/(^\/+)|(\/+$)/g, '')}`;

let matchS3URL: jest.Mock;

/* eslint-disable @typescript-eslint/no-var-requires */
const { router } = require('../src/ts/network/routers/fileSystem');
/* eslint-enable @typescript-eslint/no-var-requires */

const handler = getHandler(router, 'download-file');
const uploadHandler = getHandler(router, 'upload-file');

function fetchedUrl(): string {
  return ((global as any).fetch as jest.Mock).mock.calls[0][0];
}

beforeEach(() => {
  jest.clearAllMocks();
  matchS3URL = jest.fn(() => null);
  (global as any).FilePicker = { browse: jest.fn(), matchS3URL };
  (global as any).fetch = jest.fn(async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    blob: async () => ({ type: 'image/webp' }),
  }));
  (global as any).FileReader = class {
    result = 'data:image/webp;base64,AAAA';
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL() { this.onload?.(); }
  };
});

async function download(path: any) {
  const socket = makeSocket();
  await handler({ requestId: 'r1', path }, socket);
  return socket.last();
}

describe('cross-origin targets are refused', () => {
  test.each([
    ['http://169.254.169.254/latest/meta-data/', 'cloud metadata'],
    ['http://127.0.0.1:8080/admin', 'a localhost service'],
    ['http://192.168.1.1/', 'a LAN host'],
    ['https://attacker.example/collect', 'an internet host'],
  ])('%s (%s) is refused and never fetched', async (url) => {
    const result = await download(url);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Refused to download from/);
    expect((global as any).fetch).not.toHaveBeenCalled();
  });

  test('a scheme that is not http(s) is refused', async () => {
    const result = await download('file:///etc/passwd');

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Refused download scheme/);
    expect((global as any).fetch).not.toHaveBeenCalled();
  });

  test('a protocol-relative path stays on the Foundry origin', async () => {
    await download('//attacker.example/x.png');

    expect(fetchedUrl()).toBe(`${FOUNDRY_ORIGIN}/attacker.example/x.png`);
  });
});

describe('allowed targets', () => {
  test('a relative data path resolves against the Foundry origin', async () => {
    const result = await download('worlds/my-world/assets/map.webp');

    expect(result.success).toBe(true);
    expect(fetchedUrl()).toBe(`${FOUNDRY_ORIGIN}/worlds/my-world/assets/map.webp`);
  });

  test('an absolute URL on the Foundry origin is allowed', async () => {
    const result = await download(`${FOUNDRY_ORIGIN}/worlds/my-world/map.webp`);

    expect(result.success).toBe(true);
    expect(fetchedUrl()).toBe(`${FOUNDRY_ORIGIN}/worlds/my-world/map.webp`);
  });

  test('the configured S3 endpoint is allowed, and only through FilePicker.matchS3URL', async () => {
    matchS3URL.mockImplementation((url: string) =>
      url.startsWith('https://bucket.s3.example/') ? [url] : null);

    const allowed = await download('https://bucket.s3.example/assets/map.webp');
    expect(allowed.success).toBe(true);

    (global as any).fetch.mockClear();
    const refused = await download('https://other.s3.example/assets/map.webp');
    expect(refused.success).toBe(false);
    expect((global as any).fetch).not.toHaveBeenCalled();
  });
});

describe('same-origin path rules', () => {
  test.each([
    ['worlds/other/world.json', /another world/],
    ['%77orlds/other/x.webp', /another world/],
    ['WORLDS/other/x.png', /another world/],
    [`${FOUNDRY_ORIGIN}/worlds/other/x.png`, /another world/],
    ['worlds/my-world/data/actors/000005.ldb', /world database/],
    ['Worlds/My-World/DATA/actors/000005.ldb', /world database/],
    ['worlds/my-world/data/actors/CURRENT', /extension/],
    ['worlds/my-world/data./actors/000005.ldb', /database/],
    ['worlds/my-world/data%20/actors/x.ldb', /world database/],
    ['worlds/other./x.png', /another world/],
    ['worlds/my-world/packs/items/000005.ldb', /database file/],
    ['systems/dnd5e/packs/spells/000123.ldb', /database file/],
    ['systems/dnd5e/packs/spells/000123.ldb::$DATA', /colon/],
    ['systems/dnd5e/packs/spells/000123.ldb%3A%3A%24DATA', /colon/],
    ['worlds/my-world/data::$INDEX_ALLOCATION/actors/x.ldb', /colon/],
    ['modules/some-module/packs/items/000007.log', /database file/],
    ['systems/dnd5e/packs/spells/LOG.old', /database file/],
    ['assets/.../x.png', /only dots and spaces/],
    ['assets/..%2Fworlds%2Fother%2Fx.png', /only dots and spaces/],
    ['game', /extension/],
    ['api/status', /extension/],
    ['assets/maps/', /extension/],
    ['assets/%E0%A4%A.png', /encoding/],
  ])('%s is refused and never fetched', async (path, reason) => {
    const result = await download(path);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Refused to download '/);
    expect(result.error).toMatch(reason);
    expect((global as any).fetch).not.toHaveBeenCalled();
  });

  test.each(['worlds/my-world/map.webp', 'icons/x.svg', 'assets/my%20map.png'])('%s passes', async (path) => {
    const result = await download(path);

    expect(result.success).toBe(true);
    expect((global as any).fetch).toHaveBeenCalledTimes(1);
  });

  describe('with a route prefix', () => {
    const plainGetRoute = (global as any).foundry.utils.getRoute;

    beforeEach(() => {
      (global as any).foundry.utils.getRoute = (path: string) =>
        ['', 'vtt', String(path).replace(/(^\/+)|(\/+$)/g, '')].join('/');
    });
    afterEach(() => {
      (global as any).foundry.utils.getRoute = plainGetRoute;
    });

    test('the prefix is removed before the world check', async () => {
      const refused = await download('worlds/other/x.png');
      expect(refused.success).toBe(false);
      expect(refused.error).toMatch(/another world/);

      const allowed = await download('worlds/my-world/map.webp');
      expect(allowed.success).toBe(true);
      expect(fetchedUrl()).toBe(`${FOUNDRY_ORIGIN}/vtt/worlds/my-world/map.webp`);
    });
  });
});

describe('a redirect', () => {
  function redirectTo(url: string) {
    (global as any).fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      redirected: true,
      url,
      blob: async () => ({ type: 'image/webp' }),
    }));
  }

  test.each([
    ['http://169.254.169.254/latest/meta-data/x.png', /Refused to download from/],
    [`${FOUNDRY_ORIGIN}/worlds/other/map.webp`, /another world/],
    [`${FOUNDRY_ORIGIN}/worlds/my-world/data/actors/000005.ldb`, /world database/],
    [`${FOUNDRY_ORIGIN}/game`, /extension/],
  ])('to %s is refused and its body is not returned', async (url, reason) => {
    redirectTo(url);

    const result = await download('assets/redirect.png');

    expect(result.success).toBe(false);
    expect(result.error).toMatch(reason);
    expect(result.fileData).toBeUndefined();
  });

  test('to a permitted file of the Foundry origin passes', async () => {
    redirectTo(`${FOUNDRY_ORIGIN}/assets/moved/map.webp`);

    const result = await download('assets/map.webp');

    expect(result.success).toBe(true);
  });
});

test('a missing path is refused', async () => {
  const result = await download(undefined);

  expect(result.success).toBe(false);
  expect(result.error).toMatch(/Missing required parameter/);
});

/**
 * upload-file hands a path, a file name and a source to the Foundry server. A
 * path that leaves the source root, or that writes over code, is refused here.
 */
describe('upload-file target policy', () => {
  const FILE_DATA = 'data:text/plain;base64,aGVsbG8=';

  beforeEach(() => {
    (global as any).game.data = { files: { storages: ['data', 's3'] } };
    (global as any).File = class { constructor(public parts: any[], public name: string, public opts: any) {} };
    (global as any).Blob = class { constructor(public parts: any[], public opts: any) {} };
    (global as any).FormData = class {
      entries: Record<string, any> = {};
      append(key: string, value: any) { this.entries[key] = value; }
    };
    (global as any).FilePicker.createDirectory = jest.fn(async () => {});
    (global as any).FilePicker.browse = jest.fn(async () => { throw new Error('not found'); });
    (global as any).fetch = jest.fn(async (url: string) => String(url).startsWith('data:')
      ? realFetch(url)
      : { ok: true, status: 200, json: async () => ({ path: 'ok/file.txt' }) });
  });

  async function upload(data: Record<string, any>) {
    const socket = makeSocket();
    await uploadHandler({ requestId: 'u1', filename: 'file.txt', fileData: FILE_DATA, ...data }, socket);
    return socket.last();
  }

  test.each([
    ['../../../etc', 'a path that climbs out'],
    ['assets/../../secret', 'a climb in the middle'],
    ['assets/./x', 'a dot segment'],
  ])('%s (%s) is refused and never uploaded', async (path) => {
    const result = await upload({ path });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Refused the upload path/);
    expect((global as any).fetch).not.toHaveBeenCalled();
    expect((global as any).FilePicker.createDirectory).not.toHaveBeenCalled();
  });

  test.each(['modules/some-module/templates', 'systems/dnd5e', 'worlds/my-world'])(
    '%s is refused: it holds code or the world database',
    async (path) => {
      const result = await upload({ path });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/does not write into/);
      expect((global as any).fetch).not.toHaveBeenCalled();
    }
  );

  test('a file name that holds a path separator is refused', async () => {
    const result = await upload({ path: 'assets', filename: '../evil.js' });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Refused the file name/);
    expect((global as any).fetch).not.toHaveBeenCalled();
  });

  test('a source the server does not offer is refused', async () => {
    const result = await upload({ path: 'assets', source: 'public/../..' });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Refused the upload source/);
    expect((global as any).fetch).not.toHaveBeenCalled();
  });

  test('the public source is refused, also when the server lists it', async () => {
    // Foundry v12 to v14 list `public` in the storages of a GM.
    (global as any).game.data = { files: { storages: ['public', 'data', 's3'] } };

    const result = await upload({ path: 'scripts', source: 'public', overwrite: true });

    expect(result.success).toBe(false);
    expect(result.error).toBe("Refused the upload source 'public'. Permitted sources: data, s3");
    expect((global as any).fetch).not.toHaveBeenCalled();
    expect((global as any).FilePicker.createDirectory).not.toHaveBeenCalled();
  });

  test('an ordinary path uploads, with the directories created in order', async () => {
    const result = await upload({ path: 'rest-api-tests/sub', source: 'data' });

    expect(result.success).toBe(true);
    expect((global as any).FilePicker.createDirectory.mock.calls).toEqual([
      ['data', 'rest-api-tests'],
      ['data', 'rest-api-tests/sub'],
    ]);
    expect((global as any).fetch).toHaveBeenCalledWith('/upload', expect.anything());
  });
});
