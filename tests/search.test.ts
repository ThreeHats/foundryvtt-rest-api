/** search permission filtering: fail closed when a userId is claimed. */
import {
  getHandler,
  makeSocket,
  permFor,
  setupFoundryGlobals,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

// The real index builds itself from live Foundry collections.
jest.mock('../src/ts/utils/searchIndex', () => ({
  searchIndex: {
    isReady: true,
    build: jest.fn(),
    search: jest.fn(),
  },
}));

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: searchRouter } = require('../src/ts/network/routers/search');
const { searchIndex } = require('../src/ts/utils/searchIndex');
/* eslint-enable @typescript-eslint/no-var-requires */

function makeActor(overrides: any = {}) {
  return {
    uuid: 'Actor.abc',
    name: 'Hero',
    img: 'hero.png',
    documentName: 'Actor',
    // The GM owns everything. The player owns nothing by default.
    testUserPermission: permFor({ 'gm-id': 3 }),
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('search permission filtering', () => {
  const handler = getHandler(searchRouter, 'search');

  const entries = [
    { entry: { uuid: 'Actor.visible', id: '1', name: 'Visible', documentType: 'Actor' }, formattedMatch: '' },
    { entry: { uuid: 'Actor.denied', id: '2', name: 'Denied', documentType: 'Actor' }, formattedMatch: '' },
    { entry: { uuid: 'Actor.unresolvable', id: '3', name: 'Unresolvable', documentType: 'Actor' }, formattedMatch: '' },
    { entry: { uuid: 'Actor.throws', id: '4', name: 'Throws', documentType: 'Actor' }, formattedMatch: '' },
  ];

  beforeEach(() => {
    (searchIndex.search as jest.Mock).mockResolvedValue(entries);
    (global as any).fromUuid = jest.fn(async (uuid: string) => {
      if (uuid === 'Actor.visible') return makeActor({ uuid, testUserPermission: permFor({ 'gm-id': 3, 'player-id': 2 }) });
      if (uuid === 'Actor.denied') return makeActor({ uuid });
      if (uuid === 'Actor.unresolvable') return null;
      throw new Error('resolution failed');
    });
  });

  test('a claimed userId excludes denied and unresolvable entries', async () => {
    const { socketManager, last } = makeSocket();

    await handler({ requestId: 'r1', userId: 'player-id', query: 'a' }, { socketManager });

    const results = last().results;
    expect(results.map((r: any) => r.uuid)).toEqual(['Actor.visible']);
  });

  test('a request with no userId is not filtered', async () => {
    const { socketManager, last } = makeSocket();

    await handler({ requestId: 'r2', query: 'a' }, { socketManager });

    expect(last().results.length).toBe(entries.length);
  });

  test.each([
    [-1, 200],
    ['0', 200],
    ['abc', 200],
    [undefined, 200],
    ['50', 50],
    [9999, 500],
  ])('limit %p asks the index for %p hits', async (limit, expected) => {
    const { socketManager } = makeSocket();

    await handler({ requestId: 'r3', query: 'a', limit }, { socketManager });

    expect((searchIndex.search as jest.Mock).mock.calls[0][1].limit).toBe(expected);
  });

  test('an unknown ownedByUserId is an error, not a search with no owner filter', async () => {
    const { socketManager, last } = makeSocket();

    await handler({ requestId: 'r4', query: 'a', ownedByUserId: 'nobody' }, { socketManager });

    expect(last().error).toBe('User not found: nobody');
    expect(last().results).toEqual([]);
    expect(searchIndex.search).not.toHaveBeenCalled();
  });

  test('ownedByUserId keeps only the documents that the user owns', async () => {
    (global as any).fromUuid = jest.fn(async (uuid: string) => {
      if (uuid === 'Actor.visible') return makeActor({ uuid, testUserPermission: permFor({ 'gm-id': 3, 'player-id': 3 }) });
      if (uuid === 'Actor.denied') return makeActor({ uuid, testUserPermission: permFor({ 'gm-id': 3, 'player-id': 2 }) });
      return null;
    });
    const { socketManager, last } = makeSocket();

    await handler({ requestId: 'r5', query: 'a', ownedByUserId: 'player-id' }, { socketManager });

    expect(last().results.map((r: any) => r.uuid)).toEqual(['Actor.visible']);
  });

  test('a request with userId and ownedByUserId resolves each hit one time', async () => {
    const { socketManager } = makeSocket();

    await handler({ requestId: 'r6', userId: 'gm-id', query: 'a', ownedByUserId: 'gm-id' }, { socketManager });

    expect((global as any).fromUuid).toHaveBeenCalledTimes(entries.length);
  });
});
