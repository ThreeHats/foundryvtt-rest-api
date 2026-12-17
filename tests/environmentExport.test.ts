/**
 * environment-export returns every world setting, so it is the one endpoint that
 * redacts by key name. A third-party module keeps its credentials in an object
 * under one plain key, thus the redaction goes into nested values as well.
 */
import { getHandler, makeSocket, setupFoundryGlobals, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

const game = setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router } = require('../src/ts/network/routers/environment');
/* eslint-enable @typescript-eslint/no-var-requires */

const handler = getHandler(router, 'environment-export');

/** Foundry keeps a world setting as a JSON string. */
function worldStorage(values: Record<string, unknown>) {
  return {
    get: (scope: string) =>
      scope === 'world'
        ? Object.entries(values).map(([key, value]) => ({ key, value: JSON.stringify(value) }))
        : null,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  game.modules = { map: () => [] };
  game.system = { id: 'dnd5e', version: '4.0.0', manifest: 'https://example.com/system.json' };
  game.world = { id: 'w1', title: 'World' };
  (game.settings as any).settings = new Map();
});

async function exportEnvironment() {
  const socket = makeSocket();
  await handler({ requestId: 'e1' }, socket);
  return socket.last().data;
}

test('a credential nested under a plain key is redacted', async () => {
  (game.settings as any).storage = worldStorage({
    'some-module.config': {
      enabled: true,
      webhookUrl: 'https://discord.com/api/webhooks/1/abc',
      nested: { apiKey: 'plain-looking-value' },
    },
  });

  const settings = (await exportEnvironment()).settings.world['some-module.config'];

  expect(settings.enabled).toBe(true);
  expect(settings.webhookUrl).toBe('[redacted]');
  expect(settings.nested.apiKey).toBe('[redacted]');
});

test('a credential inside an array is redacted', async () => {
  (game.settings as any).storage = worldStorage({
    'some-module.accounts': [{ name: 'one', token: 'abc' }, { name: 'two', token: 'def' }],
  });

  const accounts = (await exportEnvironment()).settings.world['some-module.accounts'];

  expect(accounts).toEqual([
    { name: 'one', token: '[redacted]' },
    { name: 'two', token: '[redacted]' },
  ]);
});

test('a value that looks like a key is redacted wherever it sits', async () => {
  (game.settings as any).storage = worldStorage({
    'some-module.settings': { model: 'sk-abcdefgh', label: 'ordinary text' },
  });

  const settings = (await exportEnvironment()).settings.world['some-module.settings'];

  expect(settings.model).toBe('[redacted]');
  expect(settings.label).toBe('ordinary text');
});

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';

async function exportWorld(values: Record<string, unknown>) {
  (game.settings as any).storage = worldStorage(values);
  return (await exportEnvironment()).settings.world;
}

describe('secret shapes under a neutral key', () => {
  test('the user and password of a URL are redacted, the URL stays', async () => {
    const w = await exportWorld({
      'mod.db': { url: 'https://admin:hunter2@example.com/db', uri: 'postgres://u:p4ss@db.example.com/world' },
      'mod.repo': 'clone https://ghp_abcdef@github.com/a/b.git now',
      'mod.plain': 'https://example.com/a?mail=me@example.com',
    });

    expect(w['mod.db']).toEqual({
      url: 'https://[redacted]@example.com/db',
      uri: 'postgres://[redacted]@db.example.com/world',
    });
    expect(w['mod.repo']).toBe('clone https://[redacted]@github.com/a/b.git now');
    expect(w['mod.plain']).toBe('https://example.com/a?mail=me@example.com');
  });

  test('a webhook URL is redacted', async () => {
    const w = await exportWorld({
      'mod.alerts': { name: 'alerts', url: 'https://discord.com/api/webhooks/123/AbCdEf' },
      'mod.slack': { url: 'https://hooks.slack.com/services/T0/B0/xyz' },
      'mod.site': { url: 'https://discord.com/invite/abc' },
    });

    expect(w['mod.alerts']).toEqual({ name: 'alerts', url: '[redacted]' });
    expect(w['mod.slack'].url).toBe('[redacted]');
    expect(w['mod.site'].url).toBe('https://discord.com/invite/abc');
  });

  test('a JWT that is not at the start of the text is redacted', async () => {
    const w = await exportWorld({
      'mod.note': { text: `use ${JWT} for the bot`, sid: `sid=${JWT}` },
    });

    expect(w['mod.note']).toEqual({ text: '[redacted]', sid: '[redacted]' });
  });

  test('GitHub, AWS and Basic credentials are redacted, plain text is not', async () => {
    const w = await exportWorld({
      'mod.values': {
        a: 'github_pat_11ABCDEFG0abcdefghijkl',
        b: 'AKIAIOSFODNN7EXAMPLE',
        c: 'Basic dXNlcjpwYXNz',
        d: 'Basic rules',
        e: 'Basic adventures',
      },
    });

    expect(w['mod.values']).toEqual({
      a: '[redacted]', b: '[redacted]', c: '[redacted]', d: 'Basic rules', e: 'Basic adventures',
    });
  });

  test('a String setting that holds JSON text is walked, and stays a string', async () => {
    const w = await exportWorld({
      'mod.blob': JSON.stringify({ password: 'hunter2', nested: [{ apiKey: 'abc' }], label: 'x' }),
      'mod.clean': '{"label": "x"}',
      'mod.notJson': '{braces} in text',
    });

    expect(JSON.parse(w['mod.blob'])).toEqual({ password: '[redacted]', nested: [{ apiKey: '[redacted]' }], label: 'x' });
    expect(w['mod.clean']).toBe('{"label": "x"}');
    expect(w['mod.notJson']).toBe('{braces} in text');
  });
});

describe('short credential names count as a full word only', () => {
  test('pass, pwd, pin, key, cookie and dsn are redacted', async () => {
    const w = await exportWorld({
      'mod.short': { pass: 'hunter2', pwd: 'hunter2', pin: '1234', dsn: 'x', cookie: 'sid=1' },
      'mod.aws': { accessKeyId: 'not-a-known-shape', key: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'x-key': 'k' },
    });

    expect(w['mod.short']).toEqual({
      pass: '[redacted]', pwd: '[redacted]', pin: '[redacted]', dsn: '[redacted]', cookie: '[redacted]',
    });
    expect(w['mod.aws']).toEqual({ accessKeyId: '[redacted]', key: '[redacted]', 'x-key': '[redacted]' });
  });

  test('token, key, pin and pass before the last word do not redact a plain setting', async () => {
    const values = {
      'core.tokenAutoRotate': true,
      'core.tokenDragPreview': false,
      'core.dynamicTokenRing': 'coreSteel',
      'core.dynamicTokenRingFitMode': 'subject',
      'core.prototypeTokenOverrides': { base: { displayName: 20 } },
      'core.keybindings': { a: 1 },
      'some-module.keyBindings': { open: 'KeyK' },
      'some-module.pinSize': 40,
      'some-module.passTurn': 'auto',
      'some-module.tokenBarPosition': 'left',
    };
    (game.settings as any).storage = worldStorage(values);

    const data = await exportEnvironment();

    expect(data.settings.world).toEqual(values);
    expect(data.warnings.filter((w: string) => w.includes('redacted'))).toEqual([]);
  });

  test('a boolean is kept under each name', async () => {
    const values = { 'some-module.showPin': true, 'some-module.passTurn': true, 'some-module.useToken': false };

    expect(await exportWorld(values)).toEqual(values);
  });

  test('the credential forms are redacted at each position', async () => {
    const w = await exportWorld({
      'mod.forms': {
        accessKeyId: 'a', apiKeyValue: 'a', privateKeyPem: 'a', keyId: 'a', refreshTokenValue: 'a',
        botTokenOld: 'a', passWord: 'a', passPhraseHint: 'a', pinCodeAdmin: 1234,
      },
      'mod.last': { apiKey: 'a', gmPin: 1234, userPass: 'a', connectionToken: 'a', 'x-key': 'a', token: 'a' },
    });

    for (const value of [...Object.values(w['mod.forms']), ...Object.values(w['mod.last'])]) {
      expect(value).toBe('[redacted]');
    }
  });

  test('a longer word that contains one of them is kept', async () => {
    const values = { keyboard: 'qwerty', passive: 12, spinner: true, monkey: 'x', bypass: false, pinned: [1] };

    const w = await exportWorld({ 'mod.words': values });

    expect(w['mod.words']).toEqual(values);
  });
});

describe('values that are not credentials stay in the export', () => {
  test('a module id, Foundry token data and a longer word do not redact a value', async () => {
    const values = {
      'core.defaultToken': { displayName: 20 },
      'token-action-hud-core.enable': true,
      'monks-tokenbar.show-xp-dialog': false,
      'mod.author': 'Alex',
      'dnd5e.sessionLength': 4,
      'mod.config': { prototypeToken: { width: 2 }, authorName: 'x', tokens: [1, 2] },
    };

    const data = await (async () => {
      (game.settings as any).storage = worldStorage(values);
      return exportEnvironment();
    })();

    expect(data.settings.world).toEqual(values);
    expect(data.warnings.filter((w: string) => w.includes('redacted'))).toEqual([]);
  });

  test('a credential name as a full word is still redacted', async () => {
    const w = await exportWorld({
      'mod.a': { botToken: 't', 'access-token': 't', auth: 'a', Authorization: 'a', sessionId: 's', session: 's', licenseKey: 'l' },
      'auth-module.token': 'abc',
    });

    expect(w['mod.a']).toEqual({
      botToken: '[redacted]', 'access-token': '[redacted]', auth: '[redacted]', Authorization: '[redacted]',
      sessionId: '[redacted]', session: '[redacted]', licenseKey: '[redacted]',
    });
    expect(w['auth-module.token']).toBe('[redacted]');
  });

  test('one warning names each redacted value', async () => {
    (game.settings as any).storage = worldStorage({
      'mod.config': { nested: { apiKey: 'k' }, accounts: [{ token: 'a' }, { token: 'b' }], label: 'x' },
      'mod.db': 'https://admin:hunter2@example.com/db',
      'mod.clean': 1,
    });

    const data = await exportEnvironment();

    expect(data.warnings).toContain(
      'The export redacted 3 world setting value(s): mod.config > nested > apiKey, mod.config > accounts > token, mod.db'
    );
  });
});

test('a user-scope setting of Foundry v13 goes under its user, not over the world value', async () => {
  (game.settings as any).storage = {
    get: () => [
      { key: 'mod.pref', value: JSON.stringify('world value') },
      { key: 'mod.pref', user: 'gm-id', value: JSON.stringify('gm value') },
      { key: 'mod.pref', user: 'player-id', value: JSON.stringify('player value') },
      { key: 'mod.token', user: 'player-id', value: JSON.stringify('abc') },
    ],
  };

  const settings = (await exportEnvironment()).settings;

  expect(settings.world).toEqual({ 'mod.pref': 'world value' });
  expect(settings.user).toEqual({
    'gm-id': { 'mod.pref': 'gm value' },
    'player-id': { 'mod.pref': 'player value', 'mod.token': '[redacted]' },
  });
});

test('an export with no user-scope setting has no user block', async () => {
  (game.settings as any).storage = worldStorage({ 'mod.a': 1 });

  expect((await exportEnvironment()).settings).toEqual({ world: { 'mod.a': 1 }, client: {} });
});

test('a top-level credential key is redacted, ordinary data is not', async () => {
  (game.settings as any).storage = worldStorage({
    'foundry-rest-api.connectionToken': 'secret',
    'core.moduleConfiguration': { 'some-module': true },
  });

  const world = (await exportEnvironment()).settings.world;

  expect(world['foundry-rest-api.connectionToken']).toBe('[redacted]');
  expect(world['core.moduleConfiguration']).toEqual({ 'some-module': true });
});

test('the token of each world pairing is redacted', async () => {
  (game.settings as any).storage = worldStorage({
    'foundry-rest-api.worldPairings': { 'fvtt_abc/my-world': { token: 'secret', relayUrl: 'wss://relay.example.com' } },
  });

  const world = (await exportEnvironment()).settings.world;

  expect(world['foundry-rest-api.worldPairings']).toEqual({
    'fvtt_abc/my-world': { token: '[redacted]', relayUrl: 'wss://relay.example.com' },
  });
});
