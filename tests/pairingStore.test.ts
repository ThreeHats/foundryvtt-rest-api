/**
 * One browser, more than one world. Client settings are shared by every world at
 * one Foundry address, and the relay accepts a token for its own world only.
 */
import { loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

const settings: Record<string, any> = {};

beforeEach(() => {
  for (const key of Object.keys(settings)) delete settings[key];
  (global as any).game = {
    world: { id: 'world-1' },
    settings: {
      get: (_m: string, key: string) => settings[key] ?? '',
      set: async (_m: string, key: string, value: any) => { settings[key] = value; },
    },
  };
});

import { readPairing, writePairing, rejectPairing, removePairing } from '../src/ts/utils/pairingStore';

const A = { token: 'tok-a', relayUrl: 'wss://relay.example.com' };
const B = { token: 'tok-b', relayUrl: 'wss://other.example.com' };
const NONE = { token: '', relayUrl: '' };

test('a second pairing keeps the first, with its own relay', async () => {
  await writePairing('world-a', A);
  await writePairing('world-b', B);

  expect(readPairing('world-a')).toEqual(A);
  expect(readPairing('world-b')).toEqual(B);
});

test('a world cannot use the pairing of another world that has the same clientId', async () => {
  await writePairing('cid', A);
  (global as any).game.world.id = 'copy';
  expect(readPairing('cid')).toEqual(NONE);

  await writePairing('cid', B);
  expect(readPairing('cid')).toEqual(B);
  (global as any).game.world.id = 'world-1';
  expect(readPairing('cid')).toEqual(A);
});

test('a write does not change the object that Foundry returned', async () => {
  const registeredDefault = {};
  settings.worldPairings = registeredDefault;
  await writePairing('world-a', A);
  expect(registeredDefault).toEqual({});
});

test('a late refusal of an old token keeps the newer token of the world', async () => {
  await writePairing('world-a', A);
  await rejectPairing('world-a', 'older-token');
  expect(readPairing('world-a')).toEqual(A);
});

test.each([['reject', (id: string) => rejectPairing(id, A.token)], ['remove', removePairing]])(
  '%s clears one world and keeps the other', async (_name, clear) => {
    await writePairing('world-a', A);
    await writePairing('world-b', B);
    await clear('world-a');

    expect(readPairing('world-a')).toEqual(NONE);
    expect(readPairing('world-b')).toEqual(B);
  });

describe('the single slot of 4.0.0 and of a headless session', () => {
  beforeEach(() => {
    settings.connectionToken = 'old';
    settings.tokenRelayUrl = 'wss://relay.example.com';
  });

  test('applies to a world with no entry', () => {
    expect(readPairing('world-a')).toEqual({ token: 'old', relayUrl: 'wss://relay.example.com' });
  });

  test('does not apply to a world that was never paired', () => {
    expect(readPairing('')).toEqual(NONE);
  });

  test('a rejection in one world keeps the slot for the world that owns it', async () => {
    await rejectPairing('world-a', 'old');
    expect(readPairing('world-a')).toEqual(NONE);
    expect(readPairing('world-b').token).toBe('old');
  });

  test('a new pairing of one world keeps the slot for the other', async () => {
    await writePairing('world-a', A);
    expect(readPairing('world-a')).toEqual(A);
    expect(readPairing('world-b').token).toBe('old');
  });

  test('a removal empties the slot that the world used', async () => {
    await removePairing('world-a');
    expect(settings.connectionToken).toBe('');
    expect(settings.tokenRelayUrl).toBe('');
  });

  test('a removal of a world with its own entry keeps the slot', async () => {
    await writePairing('world-a', A);
    await removePairing('world-a');
    expect(settings.connectionToken).toBe('old');
  });
});
