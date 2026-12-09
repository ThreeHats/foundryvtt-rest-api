/**
 * show-image: pops a handout on players' screens. Targeting goes over the
 * module's own socket channel so v12 and v13+ behave identically: core's
 * ImagePopout#shareImage only honors a `users` list on v13+.
 */
import { mockUsers, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

(global as any).Hooks = { once: jest.fn(), on: jest.fn(), callAll: jest.fn() };

/* eslint-disable @typescript-eslint/no-var-requires */
const { router, handleShowImage } = require('../src/ts/network/routers/showImage');
/* eslint-enable @typescript-eslint/no-var-requires */

function handler() {
  return router.routes.find((r: any) => r.actionType === 'show-image').handler;
}
function makeSocket() {
  const send = jest.fn();
  return { socketManager: { send }, last: () => send.mock.calls[send.mock.calls.length - 1][0] };
}

let render: jest.Mock;
let ctor: jest.Mock;
let emit: jest.Mock;
let fetchMock: jest.Mock;

function setVersion(version: string) {
  (global as any).game = {
    version,
    user: { id: 'gm-id', isGM: true },
    users: { get: (id: string) => mockUsers.find(u => u.id === id), find: (fn: any) => mockUsers.find(fn) },
    socket: { emit, on: jest.fn() },
  };
}

/** The show-image payload broadcast on the module channel. */
function lastEmit() {
  return emit.mock.calls[emit.mock.calls.length - 1];
}

beforeEach(() => {
  jest.clearAllMocks();
  emit = jest.fn();
  render = jest.fn(async () => {});
  ctor = jest.fn().mockImplementation(() => ({ render }));
  setVersion('13.338');
  (global as any).foundry = { applications: { apps: { ImagePopout: ctor } } };
  delete (global as any).ImagePopout;
  // The handler HEADs the source to catch a path Foundry cannot serve. Node has no
  // page origin, so a relative path has no real URL to fetch.
  fetchMock = jest.fn(async () => ({ ok: true, status: 200, type: 'basic' }));
  (global as any).fetch = fetchMock;
  delete (globalThis as any).ROUTE_PREFIX;
});

test('v13 constructs an ImagePopout and targets users resolved by name', async () => {
  const socket = makeSocket();
  await handler()({ requestId: '1', src: 'worlds/x/handout.webp', title: 'Map', users: ['PlayerOne'] }, socket);

  expect(socket.last().error).toBeUndefined();
  expect(ctor).toHaveBeenCalledWith('worlds/x/handout.webp', { window: { title: 'Map' } });
  expect(render).toHaveBeenCalledWith(true);

  const [channel, payload] = lastEmit();
  expect(channel).toBe('module.foundry-rest-api');
  expect(payload).toEqual({
    type: 'show-image',
    src: 'worlds/x/handout.webp',
    title: 'Map',
    users: ['player-id'],
  });
  expect(socket.last()).toMatchObject({ shared: true, users: ['player-id'], failed: [] });
});

test('omitting users targets everyone (users null)', async () => {
  const socket = makeSocket();
  await handler()({ requestId: '2', src: 'a.webp' }, socket);
  expect(lastEmit()[1]).toEqual({ type: 'show-image', src: 'a.webp', title: '', users: null });
});

test('popout=false skips the local render but still shares', async () => {
  const socket = makeSocket();
  await handler()({ requestId: '2b', src: 'a.webp', popout: false }, socket);
  expect(render).not.toHaveBeenCalled();
  expect(emit).toHaveBeenCalled();
});

test('v12 targets the same users as v13 via the module socket', async () => {
  const socket = makeSocket();
  setVersion('12.331');
  (global as any).foundry = {};
  const v12render = jest.fn(async () => {});
  (global as any).ImagePopout = jest.fn().mockImplementation(() => ({ render: v12render }));

  await handler()({ requestId: '3', src: 'b.webp', title: 'T', users: ['PlayerOne'] }, socket);

  // v12 takes the flat title option on the bare global class.
  expect((global as any).ImagePopout).toHaveBeenCalledWith('b.webp', { title: 'T', shareable: true });
  expect(v12render).toHaveBeenCalledWith(true);
  // The audience is scoped exactly as on v13, not broadcast to everyone.
  expect(lastEmit()[1]).toEqual({ type: 'show-image', src: 'b.webp', title: 'T', users: ['player-id'] });
});

test('unresolvable users are reported instead of silently widening the audience', async () => {
  const socket = makeSocket();
  await handler()({ requestId: '3b', src: 'a.webp', users: ['PlayerOne', 'Nobody'] }, socket);

  expect(lastEmit()[1].users).toEqual(['player-id']);
  expect(socket.last().failed).toEqual([
    { identifier: 'Nobody', error: 'User not found: Nobody' },
  ]);
});

test('a local render failure does not abort the share', async () => {
  const socket = makeSocket();
  render.mockRejectedValueOnce(new Error('headless client'));

  await handler()({ requestId: '3c', src: 'a.webp' }, socket);

  expect(emit).toHaveBeenCalled();
  expect(socket.last().shared).toBe(true);
});

test('requires src and rejects a non-GM', async () => {
  const socket = makeSocket();
  await handler()({ requestId: '4' }, socket);
  expect(socket.last().error).toMatch(/'src' is required/);

  await handler()({ requestId: '5', src: 'a.webp', userId: 'player-id' }, socket);
  expect(socket.last().error).toMatch(/must be a GM/);
});

test('every user resolving to nothing is an error, not a broadcast', async () => {
  const socket = makeSocket();
  await handler()({ requestId: '6', src: 'a.webp', users: ['Nobody'] }, socket);
  expect(socket.last().error).toMatch(/No users resolved/);
  expect(emit).not.toHaveBeenCalled();
});

/**
 * The share arrives on the module socket channel, which every player can write
 * to. Foundry's server stamps the sender's user id as the second listener
 * argument, so the client gate reads that, never the payload.
 */
describe('socket gate', () => {
  test('a GM share opens the popout on a targeted client', () => {
    (global as any).game.user = { id: 'player-id', isGM: false };

    handleShowImage({ type: 'show-image', src: 'a.webp', title: 'T', users: ['player-id'] }, 'gm-id');

    expect(ctor).toHaveBeenCalledWith('a.webp', { window: { title: 'T' } });
    expect(render).toHaveBeenCalledWith(true);
  });

  test('a share from a player is ignored', () => {
    (global as any).game.user = { id: 'player-id', isGM: false };

    handleShowImage({ type: 'show-image', src: 'a.webp', title: 'T', users: null }, 'player-id');

    expect(ctor).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();
  });

  test('a share with no sender is ignored', () => {
    handleShowImage({ type: 'show-image', src: 'a.webp', title: 'T', users: null });

    expect(ctor).not.toHaveBeenCalled();
  });

  test('a share for another user is ignored', () => {
    (global as any).game.user = { id: 'player-id', isGM: false };

    handleShowImage({ type: 'show-image', src: 'a.webp', users: ['someone-else'] }, 'gm-id');

    expect(ctor).not.toHaveBeenCalled();
  });
});

describe('src scheme', () => {
  test.each([
    'javascript:alert(1)',
    'data:text/html;base64,PHNjcmlwdD4=',
    'file:///etc/passwd',
    'blob:https://example.com/1234',
  ])('the socket path refuses %s', (src) => {
    handleShowImage({ type: 'show-image', src, users: null }, 'gm-id');
    expect(ctor).not.toHaveBeenCalled();
  });

  test('the socket path accepts a relative path and an https URL', () => {
    handleShowImage({ type: 'show-image', src: 'worlds/x/map.webp', users: null }, 'gm-id');
    handleShowImage({ type: 'show-image', src: 'https://example.com/map.webp', users: null }, 'gm-id');
    expect(ctor).toHaveBeenCalledTimes(2);
  });

  test('the request path refuses a src that is not a path or an http(s) URL', async () => {
    const socket = makeSocket();
    await handler()({ requestId: '7', src: 'javascript:alert(1)' }, socket);

    expect(socket.last().error).toMatch(/http\(s\) URL/);
    expect(emit).not.toHaveBeenCalled();
    expect(ctor).not.toHaveBeenCalled();
  });

  // The HEAD check asks "/modules/x/art.png". A browser loads "https://modules/x/art.png".
  test.each(['//modules/x/art.png', '/\\modules/x/art.png', '\\\\modules\\x\\art.png'])(
    'a src that a browser reads as a different origin is refused: %s',
    async (src) => {
      const socket = makeSocket();
      await handler()({ requestId: '8', src }, socket);

      expect(socket.last().error).toMatch(/http\(s\) URL/);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();

      handleShowImage({ type: 'show-image', src, users: null }, 'gm-id');
      expect(ctor).not.toHaveBeenCalled();
    }
  );

  test('a path with one leading slash is accepted', async () => {
    const socket = makeSocket();
    await handler()({ requestId: '9', src: '/modules/x/art.png' }, socket);
    expect(socket.last()).toMatchObject({ shared: true, srcVerified: true });
  });
});

// A path this Foundry cannot serve must not report a working share.
describe('source check', () => {
  test('a path Foundry cannot serve is refused, and nothing is shared', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404, type: 'basic' });
    const socket = makeSocket();
    await handler()({ requestId: '8', src: 'worlds/x/typo.webp' }, socket);

    expect(socket.last().error).toMatch(/does not resolve to an image/);
    expect(emit).not.toHaveBeenCalled();
    expect(ctor).not.toHaveBeenCalled();
  });

  test('the check asks the route this Foundry serves files from', async () => {
    (globalThis as any).ROUTE_PREFIX = 'vtt';
    const socket = makeSocket();
    await handler()({ requestId: '9', src: 'worlds/x/map.webp' }, socket);

    expect(fetchMock).toHaveBeenCalledWith('/vtt/worlds/x/map.webp', { method: 'HEAD' });
    expect(socket.last()).toMatchObject({ shared: true, srcVerified: true });
  });

  test('an absolute URL gets no request, and is shared unverified', async () => {
    const socket = makeSocket();
    await handler()({ requestId: '10', src: 'https://example.com/map.webp' }, socket);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(socket.last()).toMatchObject({ shared: true, srcVerified: false });
  });

  test('a relative path that the check cannot reach is refused', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const socket = makeSocket();
    await handler()({ requestId: '11', src: 'worlds/x/map.webp' }, socket);

    expect(socket.last().error).toMatch(/does not resolve to an image/);
    expect(emit).not.toHaveBeenCalled();
  });
});
