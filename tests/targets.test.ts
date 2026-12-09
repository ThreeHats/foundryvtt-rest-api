/**
 * Token targeting endpoints: get-targets, set-targets, clear-targets.
 *
 * Foundry only broadcasts a target change made by the user's own client
 * (UserTargets checks user.isSelf), so a request for another user must be
 * delegated over the module socket, never applied through the GM's local
 * mirror of that user's targets.
 */
import {
  gmUser,
  playerUser,
  getHandler,
  makeSocket,
  setupFoundryGlobals,
  expectRoutes,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals({
  game: { socket: { on: jest.fn(), emit: jest.fn() } },
});

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: targetRouter, handleSetUserTargets } = require('../src/ts/network/routers/targets');
/* eslint-enable @typescript-eslint/no-var-requires */

// The ready hook runs at import time (the Hooks mock invokes callbacks), so the
// listener registration is checked here, before clearAllMocks wipes the record.
const socketListenerCall = ((global as any).game.socket.on as jest.Mock).mock.calls
  .find((c: any[]) => c[0] === 'module.foundry-rest-api');
const socketChannelRegistered = socketListenerCall !== undefined;
const targetsSocketListener = socketListenerCall?.[1];

/** The scene of each token. Token vision is off unless a test turns it on. */
const scene: any = { id: 's1', tokenVision: false, tokens: { contents: [] as any[] }, grid: { size: 100 } };

function makeToken(id: string, docFields: Record<string, any> = {}) {
  const actor = { uuid: `Actor.${id}`, testUserPermission: jest.fn((_user: any, _level: number) => false) };
  const document: any = {
    uuid: `Scene.s1.Token.${id}`,
    documentName: 'Token',
    hidden: false,
    disposition: 0,
    parent: scene,
    actor,
    x: 0,
    y: 0,
    testUserPermission: (user: any, level: number) => actor.testUserPermission(user, level),
    ...docFields,
  };
  const token = { id, name: `Token ${id}`, document, actor, setTarget: jest.fn() };
  document.object = token;
  return token;
}

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.user = { ...gmUser };
  (playerUser as any).active = true;
  delete (playerUser as any).viewedScene;
  scene.tokenVision = false;
  scene.tokens.contents = [];
  delete (global as any).canvas;
  delete (global as any).CONFIG;
});

afterEach(() => {
  delete (playerUser as any).targets;
});

test('registers all targeting routes', () => {
  expectRoutes(targetRouter, ['get-targets', 'set-targets', 'clear-targets']);
});

test('registers a listener on the module socket channel', () => {
  expect(socketChannelRegistered).toBe(true);
});

test('get-targets returns the GM user targets by default', async () => {
  const token = makeToken('t1');
  (global as any).game.user.targets = new Set([token]);
  const socket = makeSocket();

  await getHandler(targetRouter, 'get-targets')({ requestId: 'req-g1' }, socket);

  const msg = socket.last();
  expect(msg.type).toBe('get-targets-result');
  expect(msg.userId).toBe('gm-id');
  expect(msg.targets).toEqual([{
    tokenId: 't1',
    tokenUuid: 'Scene.s1.Token.t1',
    name: 'Token t1',
    actorUuid: 'Actor.t1',
  }]);
});

test('get-targets reads the claimed user mirror (kept in sync by broadcasts)', async () => {
  const token = makeToken('t2');
  (playerUser as any).targets = new Set([token]);
  const socket = makeSocket();

  await getHandler(targetRouter, 'get-targets')({ requestId: 'req-g2', userId: 'player-id' }, socket);

  const msg = socket.last();
  expect(msg.userId).toBe('player-id');
  expect(msg.targets).toHaveLength(1);
});

// Foundry does not release a target when the GM hides the token.
test('get-targets for a player leaves out a target that became hidden', async () => {
  const seen = makeToken('seen');
  const hidden = makeToken('nowHidden', { hidden: true });
  (playerUser as any).targets = new Set([seen, hidden]);
  const socket = makeSocket();

  await getHandler(targetRouter, 'get-targets')({ requestId: 'req-g7', userId: 'player-id' }, socket);

  expect(socket.last().targets.map((t: any) => t.tokenId)).toEqual(['seen']);
  expect(JSON.stringify(socket.last())).not.toContain('nowHidden');
});

test('get-targets for a player keeps a target that went out of sight, and leaves out a secret target', async () => {
  const eye = makeToken('eye', { sight: { enabled: true, range: 60 }, detectionModes: [] });
  eye.actor.testUserPermission.mockReturnValue(true);
  const walled = makeToken('walled', { x: 200 });
  const secret = makeToken('nowSecret', { x: 200, disposition: -2 });
  scene.tokenVision = true;
  scene.tokens.contents = [eye.document, walled.document, secret.document];
  (global as any).canvas = { ready: true, scene: { id: 's1' }, effects: { testInsideLight: () => true } };
  (global as any).CONFIG = {
    Canvas: { polygonBackends: { sight: { testCollision: () => true } }, detectionModes: { basicSight: {}, lightPerception: {} } },
  };
  (playerUser as any).targets = new Set([walled, secret]);
  const socket = makeSocket();

  await getHandler(targetRouter, 'get-targets')({ requestId: 'req-g9', userId: 'player-id' }, socket);

  expect(socket.last().targets.map((t: any) => t.tokenId)).toEqual(['walled']);
});

test('get-targets for the GM keeps a hidden target', async () => {
  (global as any).game.user.targets = new Set([makeToken('nowHidden', { hidden: true })]);
  const socket = makeSocket();
  await getHandler(targetRouter, 'get-targets')({ requestId: 'req-g8' }, socket);
  expect(socket.last().targets).toHaveLength(1);
});

test('set-targets for the GM itself releases old targets then targets each uuid', async () => {
  const oldToken = makeToken('old');
  const gm = (global as any).game.user;
  gm.targets = new Set([oldToken]);

  const newToken = makeToken('new');
  (global as any).fromUuid.mockResolvedValue({ object: newToken });
  const socket = makeSocket();

  await getHandler(targetRouter, 'set-targets')({
    requestId: 'req-g3',
    uuids: ['Scene.s1.Token.new'],
  }, socket);

  expect(oldToken.setTarget).toHaveBeenCalledWith(false, { user: gm, releaseOthers: false });
  expect(newToken.setTarget).toHaveBeenCalledWith(true, { user: gm, releaseOthers: false });
  expect((global as any).game.socket.emit).not.toHaveBeenCalled();
  const msg = socket.last();
  expect(msg.targeted).toEqual(['Scene.s1.Token.new']);
  expect(msg.failed).toEqual([]);
});

test('set-targets reports unresolvable uuids as failed', async () => {
  (global as any).game.user.targets = new Set();
  (global as any).fromUuid.mockResolvedValue(null);
  const socket = makeSocket();

  await getHandler(targetRouter, 'set-targets')({
    requestId: 'req-g4',
    uuids: ['Scene.s1.Token.missing'],
  }, socket);

  const msg = socket.last();
  expect(msg.targeted).toEqual([]);
  expect(msg.failed).toHaveLength(1);
  expect(msg.failed[0].reason).toMatch(/not found/i);
});

test('set-targets requires a uuids array', async () => {
  const socket = makeSocket();
  await getHandler(targetRouter, 'set-targets')({ requestId: 'req-g5' }, socket);
  expect(socket.last().error).toMatch(/uuids/i);
});

test('set-targets for another user delegates over the socket, not the GM mirror', async () => {
  (playerUser as any).targets = new Set();
  const token = makeToken('pt');
  (global as any).fromUuid.mockResolvedValue(token.document);
  const socket = makeSocket();

  await getHandler(targetRouter, 'set-targets')({
    requestId: 'req-d1',
    userId: 'player-id',
    uuids: ['Scene.s1.Token.pt'],
  }, socket);

  // The GM client must not fake the change through its local mirror:
  // that mutation never reaches the player.
  expect(token.setTarget).not.toHaveBeenCalled();
  expect((global as any).game.socket.emit).toHaveBeenCalledWith('module.foundry-rest-api', {
    type: 'set-user-targets',
    userId: 'player-id',
    uuids: ['Scene.s1.Token.pt'],
  });
  const msg = socket.last();
  expect(msg.delegated).toBe(true);
  expect(msg.targeted).toEqual(['Scene.s1.Token.pt']);
  expect(msg.targets).toEqual([{
    tokenId: 'pt',
    tokenUuid: 'Scene.s1.Token.pt',
    name: 'Token pt',
    actorUuid: 'Actor.pt',
  }]);
});

test('set-targets for a disconnected user is a structured error', async () => {
  (playerUser as any).active = false;
  const token = makeToken('pt2');
  (global as any).fromUuid.mockResolvedValue(token.document);
  const socket = makeSocket();

  await getHandler(targetRouter, 'set-targets')({
    requestId: 'req-d2',
    userId: 'player-id',
    uuids: ['Scene.s1.Token.pt2'],
  }, socket);

  expect(socket.last().error).toMatch(/not connected/);
  expect((global as any).game.socket.emit).not.toHaveBeenCalled();
});

test('the addressed client applies a delegated change as itself', async () => {
  (global as any).game.user = { ...playerUser, targets: new Set() };
  const token = makeToken('mine');
  (global as any).fromUuid.mockResolvedValue({ object: token });

  await handleSetUserTargets({
    type: 'set-user-targets',
    userId: 'player-id',
    uuids: ['Scene.s1.Token.mine'],
  }, 'gm-id');

  expect(token.setTarget).toHaveBeenCalledWith(true, {
    user: (global as any).game.user,
    releaseOthers: false,
  });
});

test('a client ignores a delegated change addressed to someone else', async () => {
  const token = makeToken('other');
  (global as any).fromUuid.mockResolvedValue({ object: token });

  await handleSetUserTargets({
    type: 'set-user-targets',
    userId: 'player-id', // game.user is the GM here
    uuids: ['Scene.s1.Token.other'],
  }, 'gm-id');

  expect(token.setTarget).not.toHaveBeenCalled();
});

// The sender id is stamped by the Foundry server, so a player cannot forge it.
// `userId` in the payload is the address, not the authorization.
test('a delegated change from a player is ignored', async () => {
  (global as any).game.user = { ...playerUser, targets: new Set() };
  const token = makeToken('forged');
  (global as any).fromUuid.mockResolvedValue({ object: token });

  await handleSetUserTargets({
    type: 'set-user-targets',
    userId: 'player-id',
    uuids: ['Scene.s1.Token.forged'],
  }, 'player-id');

  expect(token.setTarget).not.toHaveBeenCalled();
});

test('a delegated change with no sender is ignored', async () => {
  (global as any).game.user = { ...playerUser, targets: new Set() };
  const token = makeToken('unsigned');
  (global as any).fromUuid.mockResolvedValue({ object: token });

  await handleSetUserTargets({
    type: 'set-user-targets',
    userId: 'player-id',
    uuids: ['Scene.s1.Token.unsigned'],
  });

  expect(token.setTarget).not.toHaveBeenCalled();
});

test('the targets socket listener passes the server-stamped sender through', async () => {
  (global as any).game.user = { ...playerUser, targets: new Set() };
  const token = makeToken('via-socket');
  (global as any).fromUuid.mockResolvedValue({ object: token });
  expect(targetsSocketListener).toBeDefined();

  targetsSocketListener({
    type: 'set-user-targets',
    userId: 'player-id',
    uuids: ['Scene.s1.Token.via-socket'],
  }, 'player-id');
  await Promise.resolve();
  expect(token.setTarget).not.toHaveBeenCalled();

  targetsSocketListener({
    type: 'set-user-targets',
    userId: 'player-id',
    uuids: ['Scene.s1.Token.via-socket'],
  }, 'gm-id');
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(token.setTarget).toHaveBeenCalledWith(true, {
    user: (global as any).game.user,
    releaseOthers: false,
  });
});

test('clear-targets for the GM itself releases every current target', async () => {
  const t1 = makeToken('t1');
  const t2 = makeToken('t2');
  const gm = (global as any).game.user;
  gm.targets = new Set([t1, t2]);
  const socket = makeSocket();

  await getHandler(targetRouter, 'clear-targets')({ requestId: 'req-g6' }, socket);

  expect(t1.setTarget).toHaveBeenCalledWith(false, { user: gm, releaseOthers: false });
  expect(t2.setTarget).toHaveBeenCalledWith(false, { user: gm, releaseOthers: false });
  expect(socket.last()).toMatchObject({ type: 'clear-targets-result', cleared: 2 });
});

test('clear-targets for another user delegates an empty target list', async () => {
  const t = makeToken('t9');
  (playerUser as any).targets = new Set([t]);
  const socket = makeSocket();

  await getHandler(targetRouter, 'clear-targets')({ requestId: 'req-d3', userId: 'player-id' }, socket);

  expect(t.setTarget).not.toHaveBeenCalled();
  expect((global as any).game.socket.emit).toHaveBeenCalledWith('module.foundry-rest-api', {
    type: 'set-user-targets',
    userId: 'player-id',
    uuids: [],
  });
  expect(socket.last()).toMatchObject({ cleared: 1, delegated: true });
});

test('a player-bound set-targets treats a hidden token as not found', async () => {
  (playerUser as any).targets = new Set();
  const token = makeToken('hid', { hidden: true });
  (global as any).fromUuid.mockResolvedValue(token.document);
  const socket = makeSocket();

  await getHandler(targetRouter, 'set-targets')({
    requestId: 'req-h1',
    userId: 'player-id',
    uuids: ['Scene.s1.Token.hid'],
  }, socket);

  const msg = socket.last();
  expect(msg.failed).toEqual([{ uuid: 'Scene.s1.Token.hid', reason: 'Token not found' }]);
  expect(msg.targets).toEqual([]);
  expect(JSON.stringify(msg)).not.toContain('Token hid');
});

test('the GM can still target a hidden token', async () => {
  (global as any).game.user = { ...gmUser, targets: new Set() };
  const token = makeToken('hid');
  (global as any).fromUuid.mockResolvedValue({ object: token, hidden: true });
  const socket = makeSocket();

  await getHandler(targetRouter, 'set-targets')({ requestId: 'req-h2', uuids: ['Scene.s1.Token.hid'] }, socket);

  expect(token.setTarget).toHaveBeenCalledWith(true, expect.anything());
  expect(socket.last().targeted).toEqual(['Scene.s1.Token.hid']);
});

describe('a player-bound set-targets and a token that the player cannot see', () => {
  async function setTargetsAsPlayer(doc: any) {
    (playerUser as any).targets = new Set();
    (global as any).fromUuid.mockResolvedValue(doc);
    const socket = makeSocket();
    await getHandler(targetRouter, 'set-targets')({
      requestId: 'req-v',
      userId: 'player-id',
      uuids: ['Scene.s1.Token.x'],
    }, socket);
    return socket.last();
  }

  function expectNotFound(msg: any, name: string) {
    expect(msg.failed).toEqual([{ uuid: 'Scene.s1.Token.x', reason: 'Token not found' }]);
    expect(msg.targeted).toEqual([]);
    expect(JSON.stringify(msg)).not.toContain(name);
    const sent = ((global as any).game.socket.emit as jest.Mock).mock.calls[0]?.[1];
    expect(sent?.uuids ?? []).toEqual([]);
  }

  /** A token-vision scene with one token of the player and a wall test. */
  function useTokenVision(wallBlocks: boolean) {
    const eye = makeToken('eye', { x: 0, y: 0, sight: { enabled: true, range: 60 }, detectionModes: [] });
    eye.actor.testUserPermission.mockReturnValue(true);
    scene.tokenVision = true;
    (playerUser as any).viewedScene = 's1';
    scene.tokens.contents = [eye.document];
    (global as any).canvas = { ready: true, scene: { id: 's1' }, effects: { testInsideLight: () => true } };
    (global as any).CONFIG = {
      Canvas: { polygonBackends: { sight: { testCollision: jest.fn(() => wallBlocks) } }, detectionModes: { basicSight: {}, lightPerception: {} } },
    };
  }

  test('a token behind a wall reads as not found', async () => {
    useTokenVision(true);
    const token = makeToken('wall', { x: 200, y: 0 });
    scene.tokens.contents.push(token.document);
    expectNotFound(await setTargetsAsPlayer(token.document), 'Token wall');
  });

  test('a token in sight is targeted', async () => {
    useTokenVision(false);
    const token = makeToken('seen', { x: 200, y: 0 });
    scene.tokens.contents.push(token.document);
    const msg = await setTargetsAsPlayer(token.document);
    expect(msg.targeted).toEqual(['Scene.s1.Token.x']);
    expect(msg.targets).toHaveLength(1);
  });

  test('a token with the secret disposition is targeted by a player with OBSERVER', async () => {
    const token = makeToken('watched', { disposition: -2 });
    token.actor.testUserPermission.mockImplementation((_user: any, level: number) => level <= 2);
    expect((await setTargetsAsPlayer(token.document)).targeted).toEqual(['Scene.s1.Token.x']);
  });

  test('a token with the secret disposition reads as not found for a player with LIMITED', async () => {
    const token = makeToken('secret', { disposition: -2 });
    token.actor.testUserPermission.mockImplementation((_user: any, level: number) => level <= 1);
    expectNotFound(await setTargetsAsPlayer(token.document), 'Token secret');
  });

  test('a token with the secret disposition reads as not found for a player who does not own it', async () => {
    const token = makeToken('secret', { disposition: -2 });
    expectNotFound(await setTargetsAsPlayer(token.document), 'Token secret');
  });

  test('a token with the secret disposition is targeted by its owner', async () => {
    const token = makeToken('mine', { disposition: -2 });
    token.actor.testUserPermission.mockReturnValue(true);
    expect((await setTargetsAsPlayer(token.document)).targeted).toEqual(['Scene.s1.Token.x']);
  });

  test('a vision test that throws reads as not found', async () => {
    useTokenVision(false);
    const token = makeToken('broken', { x: 200, y: 0 });
    scene.tokens = null;
    const msg = await setTargetsAsPlayer(token.document);
    scene.tokens = { contents: [] };
    expectNotFound(msg, 'Token broken');
  });

  // The reason must not tell a document that exists from one that does not.
  test('a document that is not a token reads as not found', async () => {
    const journal = { id: 'gmOnly', documentName: 'JournalEntry', object: null };
    expectNotFound(await setTargetsAsPlayer(journal), 'gmOnly');
    const tile = { id: 'tile1', documentName: 'Tile', hidden: false, parent: scene, object: {} };
    expectNotFound(await setTargetsAsPlayer(tile), 'tile1');
  });
});

describe('the GM client and the player view different scenes', () => {
  beforeEach(() => {
    (global as any).canvas = { ready: true, scene: { id: 's1' } };
    (playerUser as any).viewedScene = 's2';
    (playerUser as any).targets = new Set();
  });

  test('a delegated set-targets is an error and sends no message', async () => {
    const token = makeToken('a1');
    (global as any).fromUuid.mockResolvedValue(token.document);
    const socket = makeSocket();

    await getHandler(targetRouter, 'set-targets')({
      requestId: 'req-s1', userId: 'player-id', uuids: ['Scene.s1.Token.a1'],
    }, socket);

    expect(socket.last().error).toMatch(/views a different scene/);
    expect(socket.last().targeted).toBeUndefined();
    expect((global as any).game.socket.emit).not.toHaveBeenCalled();
  });

  test('get-targets says that the list is not valid', async () => {
    const socket = makeSocket();
    await getHandler(targetRouter, 'get-targets')({ requestId: 'req-s2', userId: 'player-id' }, socket);
    expect(socket.last()).toMatchObject({ targets: [], sceneMismatch: true });
  });

  test('clear-targets still tells the client to release, and says that the count is not valid', async () => {
    const socket = makeSocket();
    await getHandler(targetRouter, 'clear-targets')({ requestId: 'req-s3', userId: 'player-id' }, socket);
    expect((global as any).game.socket.emit).toHaveBeenCalledTimes(1);
    expect(socket.last()).toMatchObject({ cleared: 0, delegated: true, sceneMismatch: true });
  });

  test('the same scene gives no flag and no error', async () => {
    (playerUser as any).viewedScene = 's1';
    const token = makeToken('a2');
    (global as any).fromUuid.mockResolvedValue(token.document);

    const set = makeSocket();
    await getHandler(targetRouter, 'set-targets')({
      requestId: 'req-s4', userId: 'player-id', uuids: ['Scene.s1.Token.a2'],
    }, set);
    expect(set.last().targeted).toEqual(['Scene.s1.Token.a2']);

    const get = makeSocket();
    await getHandler(targetRouter, 'get-targets')({ requestId: 'req-s5', userId: 'player-id' }, get);
    expect(get.last()).not.toHaveProperty('sceneMismatch');
  });

  test('the GM reads its own targets with no flag', async () => {
    const socket = makeSocket();
    await getHandler(targetRouter, 'get-targets')({ requestId: 'req-s6' }, socket);
    expect(socket.last()).not.toHaveProperty('sceneMismatch');
  });
});
