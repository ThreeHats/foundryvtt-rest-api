/**
 * Size guard for the module's cache-like world settings. Foundry loads every
 * world setting at world init, so an unbounded one is paid for on every load
 * by every client: these writes must refuse to grow without limit.
 */
import { setupFoundryGlobals, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const {
  setBoundedSetting,
  measureSettingBytes,
  MAX_SETTING_BYTES,
} = require('../src/ts/utils/boundedSetting');
/* eslint-enable @typescript-eslint/no-var-requires */

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.settings = { get: jest.fn(), set: jest.fn().mockResolvedValue(undefined) };
});

test('measures the serialized UTF-8 size', () => {
  expect(measureSettingBytes({ a: 1 })).toBe(JSON.stringify({ a: 1 }).length);
  // Multi-byte characters count as their encoded length, not their code points.
  expect(measureSettingBytes('é')).toBeGreaterThan(3);
});

test('writes a payload under the cap and reports its size', async () => {
  const value = { entries: ['a', 'b'] };
  const bytes = await setBoundedSetting('compendiumIndex', value, { label: 'Index', hint: 'Narrow it.' });

  expect((global as any).game.settings.set).toHaveBeenCalledWith(
    'foundry-rest-api', 'compendiumIndex', value
  );
  expect(bytes).toBe(measureSettingBytes(value));
});

test('refuses a payload over the cap and never writes it', async () => {
  const huge = { entries: [ 'x'.repeat(MAX_SETTING_BYTES + 1) ] };

  await expect(
    setBoundedSetting('compendiumIndex', huge, {
      label: 'Compendium index (99999 entries)',
      hint: "Pass 'packs' with just the compendiums you need.",
    })
  ).rejects.toThrow(/over the 2\.0 MB limit/);

  expect((global as any).game.settings.set).not.toHaveBeenCalled();
});

test('the rejection explains why and how to shrink it', async () => {
  const huge = { blob: 'x'.repeat(MAX_SETTING_BYTES + 1) };

  await expect(
    setBoundedSetting('compendiumIndex', huge, { label: 'Compendium index (99999 entries)', hint: 'Narrow the packs.' })
  ).rejects.toThrow(/Compendium index \(99999 entries\).*on every world load.*Narrow the packs\./s);
});

test('a custom cap is honored', async () => {
  await expect(
    setBoundedSetting('compendiumIndex', { a: 'x'.repeat(200) }, {
      label: 'Index', hint: 'Narrow it.', maxBytes: 64,
    })
  ).rejects.toThrow(/over the 64 B limit/);
});
