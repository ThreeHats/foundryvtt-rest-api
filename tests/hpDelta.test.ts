/** The system-agnostic hp delta handler: modify-hp. */
import {
  mockUsers,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => ({
  ModuleLogger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));


(global as any).Hooks = { once: jest.fn(), on: jest.fn(), callAll: jest.fn() };
(global as any).game = {
  system: { id: 'dnd5e' },
  users: {
    get: jest.fn((id: string) => mockUsers.find(u => u.id === id)),
    find: jest.fn((fn: (u: any) => boolean) => mockUsers.find(fn)),
  },
};

/* eslint-disable @typescript-eslint/no-var-requires */
const { router } = require('../src/ts/network/routers/hp');
/* eslint-enable @typescript-eslint/no-var-requires */

function handler() {
  return router.routes.find((r: any) => r.actionType === 'modify-hp').handler;
}
function makeSocket() {
  const send = jest.fn();
  return { socketManager: { send }, last: () => send.mock.calls[send.mock.calls.length - 1][0] };
}

/** Actor whose update() applies dotted `system.attributes.hp.*` keys. */
function makeActor(hp: any) {
  const actor: any = {
    documentName: 'Actor',
    uuid: 'Actor.a1',
    system: { attributes: { hp } },
    testUserPermission: jest.fn(() => true),
  };
  actor.update = jest.fn(async (changes: any) => {
    for (const [key, val] of Object.entries(changes)) {
      if (key === 'system.attributes.hp.value') actor.system.attributes.hp.value = val;
      if (key === 'system.attributes.hp.temp') actor.system.attributes.hp.temp = val;
    }
  });
  return actor;
}

let actor: any;
beforeEach(() => {
  jest.clearAllMocks();
  actor = makeActor({ value: 20, max: 30, temp: 0 });
  (global as any).fromUuid = jest.fn(async (uuid: string) => (uuid === 'Actor.a1' ? actor : null));
});

test('damage lowers value', async () => {
  const socket = makeSocket();
  await handler()({ requestId: '1', uuid: 'Actor.a1', delta: -5 }, socket);
  expect(socket.last().hp).toEqual({ value: 15, max: 30, temp: 0 });
});

test('damage clamps at zero', async () => {
  const socket = makeSocket();
  await handler()({ requestId: '2', uuid: 'Actor.a1', delta: -100 }, socket);
  expect(socket.last().hp.value).toBe(0);
});

test('healing clamps to max by default', async () => {
  const socket = makeSocket();
  await handler()({ requestId: '3', uuid: 'Actor.a1', delta: 50 }, socket);
  expect(socket.last().hp.value).toBe(30);
});

test('clampToMax=false lets value exceed max', async () => {
  const socket = makeSocket();
  await handler()({ requestId: '4', uuid: 'Actor.a1', delta: 50, clampToMax: false }, socket);
  expect(socket.last().hp.value).toBe(70);
});

test('temp=true adjusts temp hp and leaves value untouched', async () => {
  const socket = makeSocket();
  await handler()({ requestId: '5', uuid: 'Actor.a1', delta: 8, temp: true }, socket);
  expect(socket.last().hp).toEqual({ value: 20, max: 30, temp: 8 });
});

test('the temp repair writes only hp.value, with no update options', async () => {
  actor = makeActor({ value: 20, max: null, temp: 0 });
  const apply = actor.update.getMockImplementation();
  let first = true;
  actor.update = jest.fn(async (changes: any) => {
    await apply(changes);
    // The fault that the repair is for: the temp write sets value to 0.
    if (first) { first = false; actor.system.attributes.hp.value = 0; }
  });
  const socket = makeSocket();
  await handler()({ requestId: '5b', uuid: 'Actor.a1', delta: 5, temp: true }, socket);
  expect(actor.update.mock.calls).toEqual([
    [{ 'system.attributes.hp.temp': 5 }],
    [{ 'system.attributes.hp.value': 20 }],
  ]);
  expect(socket.last().hp).toEqual({ value: 20, max: null, temp: 5 });
});

test('resolves a token uuid to its actor', async () => {
  const socket = makeSocket();
  (global as any).fromUuid = jest.fn(async () => ({ documentName: 'Token', actor }));
  await handler()({ requestId: '6', uuid: 'Scene.s.Token.t', delta: -3 }, socket);
  expect(socket.last().hp.value).toBe(17);
});

test('refuses the uuid of an item on an actor', async () => {
  const socket = makeSocket();
  (global as any).fromUuid = jest.fn(async () => ({ documentName: 'Item', actor }));
  await handler()({ requestId: '6b', uuid: 'Actor.a1.Item.i1', delta: -3 }, socket);
  expect(socket.last().error).toBe("'uuid' must be an actor or token uuid, got Item");
  expect(actor.update).not.toHaveBeenCalled();
});

test('requires a numeric delta and an existing actor', async () => {
  const socket = makeSocket();
  await handler()({ requestId: '7', uuid: 'Actor.a1' }, socket);
  expect(socket.last().error).toMatch(/'delta' is required/);

  (global as any).fromUuid = jest.fn(async () => null);
  await handler()({ requestId: '8', uuid: 'Actor.missing', delta: 1 }, socket);
  expect(socket.last().error).toMatch(/not found/);
});

test('a claimed user who sees the actor but does not own it is rejected', async () => {
  const socket = makeSocket();
  actor.name = 'Lord Varn';
  actor.testUserPermission = jest.fn((_user: any, level: number) => level <= 1); // LIMITED
  await handler()({ requestId: '9', uuid: 'Actor.a1', delta: -5, userId: 'player-id' }, socket);
  expect(socket.last().error).toBe("User 'PlayerOne' does not have permission to modify hp of 'Lord Varn'");
  expect(actor.update).not.toHaveBeenCalled();
});

test('a claimed user who cannot see the actor gets the error of an absent uuid', async () => {
  const socket = makeSocket();
  actor.name = 'Lord Varn';
  actor.testUserPermission = jest.fn(() => false);
  await handler()({ requestId: '10', uuid: 'Actor.a1', delta: -5, userId: 'player-id' }, socket);
  expect(socket.last().error).toBe('Entity not found: Actor.a1');
  expect(actor.update).not.toHaveBeenCalled();
});
