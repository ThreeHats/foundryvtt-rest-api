/**
 * A key bound to an Assistant GM (role 3) writes through the GM browser, where
 * Foundry applies no rule. The generic routes thus run the Foundry rules for
 * each claimed user below the Gamemaster role.
 */
import { getHandler, makeSocket, setupFoundryGlobals, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

const GAMEMASTER = 4;
const ASSISTANT = 3;

/** The rules of `BaseUser` (`common/documents/user.mjs`), the same on v12, v13 and v14. */
class FakeUser {
  static documentName = 'User';
  static create = jest.fn(async (data: any) => new FakeUser({ _id: 'new-id', ...data }));
  static rules = jest.fn();

  documentName = 'User';
  id: string;
  name: string;
  role: number;
  permissions: Record<string, boolean>;
  update = jest.fn().mockResolvedValue({});
  delete = jest.fn().mockResolvedValue({});

  constructor(data: any) {
    if (!data?.name) throw new Error('name: may not be undefined');
    this.id = data._id;
    this.name = data.name;
    this.role = data.role ?? 1;
    this.permissions = data.permissions ?? {};
  }

  get isGM() { return this.role >= ASSISTANT; }
  get uuid() { return `User.${this.id}`; }
  hasRole(role: any) { return typeof role === 'number' && this.role >= role; }
  can() { return this.isGM; }
  testUserPermission(user: any) { return user.isGM || user.id === this.id; }
  toObject() { return { _id: this.id, name: this.name, role: this.role, permissions: this.permissions }; }

  canUserModify(user: FakeUser, action: string, data: any = {}): boolean {
    FakeUser.rules(user.id, action, data);
    if (action === 'create') {
      if (!user.isGM) return false;
      if (Object.keys(this.permissions).length > 0) return user.hasRole(GAMEMASTER);
      return user.hasRole(this.role);
    }
    if (action === 'delete') return user.hasRole(Math.max(ASSISTANT, this.role));
    if (user.role === GAMEMASTER) return true;
    if (user.role === 0) return false;
    const restricted = ['permissions', 'passwordSalt'];
    if (user.role < ASSISTANT) restricted.push('name', 'role');
    if (this.role === GAMEMASTER) restricted.push('password');
    if (restricted.some(key => key in data)) return false;
    if ('role' in data && !user.hasRole(data.role)) return false;
    return user.isGM || user.id === this.id;
  }
}

const gm = new FakeUser({ _id: 'gm-id', name: 'GameMaster', role: GAMEMASTER });
const secondGm = new FakeUser({ _id: 'gm2-id', name: 'SecondGM', role: GAMEMASTER });
const assistant = new FakeUser({ _id: 'asst-id', name: 'Sam', role: ASSISTANT });
const player = new FakeUser({ _id: 'player-id', name: 'PlayerOne', role: 1 });
const users = [gm, secondGm, assistant, player];

const game = setupFoundryGlobals({
  game: {
    collections: { get: jest.fn() },
    users: { get: (id: string) => users.find(u => u.id === id), find: (fn: any) => users.find(fn), contents: users }
  },
  globals: { getDocumentClass: jest.fn(() => FakeUser) }
});

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: entityRouter } = require('../src/ts/network/routers/entity');
const { router: patchRouter } = require('../src/ts/network/routers/patch');
/* eslint-enable @typescript-eslint/no-var-requires */

/** The handler as `reflect` installs it, with the guard in front. */
function guarded(router: any, actionType: string) {
  const onMessageType = jest.fn();
  router.reflect({ send: jest.fn(), reserveMessageType: onMessageType });
  return onMessageType.mock.calls.find(c => c[0] === actionType)![1];
}

const update = guarded(entityRouter, 'update');
const create = guarded(entityRouter, 'create');
const remove = guarded(entityRouter, 'delete');
const patch = getHandler(patchRouter, 'apply-patch');

const SCOPES = ['entity:write', 'user:write'];
const asAssistant = { userId: 'asst-id', _scopes: SCOPES };

async function run(handler: any, data: Record<string, any>) {
  const socket = makeSocket();
  await handler({ requestId: 'r1', ...data }, socket);
  return socket.last();
}

function target(doc: any) {
  (global as any).fromUuid = jest.fn().mockResolvedValue(doc);
  return doc;
}

beforeEach(() => {
  jest.clearAllMocks();
  game.collections.get = jest.fn();
  (global as any).getDocumentClass = jest.fn(() => FakeUser);
});

describe('an Assistant GM key cannot gain the Gamemaster role', () => {
  const OP = '__$OPERATOR$__';

  test.each([
    ['a plain role key', { role: 4 }],
    ['a == role key', { '==role': 4 }],
    ['a v14 operator object', { role: { [OP]: 'ForcedReplacement', value: 4 } }],
    ['its own permissions', { permissions: { SETTINGS_MODIFY: true } }],
    ['a dotted permissions key', { 'permissions.SETTINGS_MODIFY': true }],
    ['a -= key for the password salt', { '-=passwordSalt': null }]
  ])('update refuses %s on its own User', async (_name, data) => {
    const self = target(assistant);

    const reply = await run(update, { ...asAssistant, uuid: 'User.asst-id', data });

    expect(reply.error).toMatch(/User 'Sam' does not have permission to update/);
    expect(self.update).not.toHaveBeenCalled();
  });

  test.each([
    ['two role keys', { role: 1, '==role': 4 }, 'role'],
    ['a dotted key before its parent key', { 'system.a.b': 5, system: { a: { c: 3 } } }, 'system'],
    ['a key below a value', { 'a.b': 1, 'a.b.c': 2 }, 'b']
  ])('update refuses %s, and the reply names the field', async (_name, data, field) => {
    const self = target(assistant);

    const reply = await run(update, { ...asAssistant, uuid: 'User.asst-id', data });

    expect(reply.error).toBe(`Two keys name the field '${field}'`);
    expect(self.update).not.toHaveBeenCalled();
  });

  test('update refuses a new password for a Gamemaster', async () => {
    target(gm);

    const reply = await run(update, { ...asAssistant, uuid: 'User.gm-id', data: { password: 'x' } });

    expect(reply.error).toMatch(/does not have permission to update/);
    expect(gm.update).not.toHaveBeenCalled();
  });

  test('apply-patch refuses role 4 on its own User', async () => {
    const self = target(assistant);

    const reply = await run(patch, {
      ...asAssistant, uuid: 'User.asst-id', operations: [{ op: 'replace', path: '/role', value: 4 }]
    });

    expect(reply.error).toMatch(/User 'Sam' does not have permission to patch/);
    expect(self.update).not.toHaveBeenCalled();
  });

  test.each([
    ['a role 4 user', { name: 'Backdoor', role: 4, password: 'x' }],
    ['a user with permissions', { name: 'Backdoor', role: 1, permissions: { SETTINGS_MODIFY: true } }]
  ])('create refuses %s', async (_name, data) => {
    const reply = await run(create, { ...asAssistant, entityType: 'User', data });

    expect(reply.error).toMatch(/User 'Sam' does not have permission to create this User/);
    expect(FakeUser.create).not.toHaveBeenCalled();
  });

  test('create refuses data that Foundry cannot read as a User', async () => {
    const reply = await run(create, { ...asAssistant, entityType: 'User', data: { role: 1 } });

    expect(reply.error).toMatch(/Foundry cannot check if 'Sam' can create this User: name: may not be undefined/);
    expect(FakeUser.create).not.toHaveBeenCalled();
  });

  test('create with override refuses role 4 for a stored User', async () => {
    game.collections.get = jest.fn(() => ({ get: () => player }));

    const reply = await run(create, {
      ...asAssistant, entityType: 'User', override: true, data: { _id: 'player-id', role: 4 }
    });

    expect(reply.error).toMatch(/User 'Sam' does not have permission to override/);
    expect(player.update).not.toHaveBeenCalled();
  });

  test('delete refuses a Gamemaster', async () => {
    target(secondGm);

    const reply = await run(remove, { ...asAssistant, uuid: 'User.gm2-id' });

    expect(reply.error).toMatch(/User 'Sam' does not have permission to delete/);
    expect(secondGm.delete).not.toHaveBeenCalled();
  });
});

describe('an Assistant GM key keeps each write that Foundry permits', () => {
  test('update of a world Actor that the Assistant does not own', async () => {
    // The v13 Actor rule: OWNER, which Foundry gives to each GM user.
    const actor = target({
      documentName: 'Actor', uuid: 'Actor.a1', name: 'Hero', ownership: { default: 0 },
      testUserPermission: (user: any) => user.isGM,
      canUserModify(user: any) { return this.testUserPermission(user); },
      update: jest.fn().mockResolvedValue({}), toObject: () => ({})
    });

    const reply = await run(update, { ...asAssistant, uuid: 'Actor.a1', data: { name: 'New' } });

    expect(reply.error).toBeUndefined();
    expect(actor.update).toHaveBeenCalledWith({ name: 'New' });
  });

  test('update of an Actor with no canUserModify method', async () => {
    const actor = target({
      documentName: 'Actor', uuid: 'Actor.a1', name: 'Hero', testUserPermission: (user: any) => user.isGM,
      update: jest.fn().mockResolvedValue({}), toObject: () => ({})
    });

    const reply = await run(update, { ...asAssistant, uuid: 'Actor.a1', data: { name: 'New' } });

    expect(reply.error).toBeUndefined();
    expect(actor.update).toHaveBeenCalledTimes(1);
  });

  test('update of the name and the role of a player, to a role at or below its own', async () => {
    target(player);

    const reply = await run(update, { ...asAssistant, uuid: 'User.player-id', data: { name: 'P', role: 2 } });

    expect(reply.error).toBeUndefined();
    expect(player.update).toHaveBeenCalledWith({ name: 'P', role: 2 });
  });

  test('apply-patch of the name of a player', async () => {
    target(player);

    const reply = await run(patch, {
      ...asAssistant, uuid: 'User.player-id', operations: [{ op: 'replace', path: '/name', value: 'P' }]
    });

    expect(reply.error).toBeUndefined();
    expect(player.update).toHaveBeenCalledTimes(1);
  });

  test('create of a player, and delete of a player', async () => {
    const created = await run(create, { ...asAssistant, entityType: 'User', data: { name: 'New', role: 1 } });
    target(player);
    const removed = await run(remove, { ...asAssistant, uuid: 'User.player-id' });

    expect(created.error).toBeUndefined();
    expect(FakeUser.create).toHaveBeenCalledWith({ name: 'New', role: 1, folder: null }, {});
    expect(removed.error).toBeUndefined();
    expect(player.delete).toHaveBeenCalledTimes(1);
  });
});

describe('a Gamemaster key and a request with no user do not change', () => {
  test.each([
    ['a Gamemaster', { userId: 'gm-id' }],
    ['no user', {}]
  ])('%s: update, apply-patch, create and delete of a role 4 user', async (_name, claim) => {
    const request = { ...claim, _scopes: SCOPES };
    target(assistant);
    const updated = await run(update, { ...request, uuid: 'User.asst-id', data: { role: 4, permissions: { X: true } } });
    const patched = await run(patch, { ...request, uuid: 'User.asst-id', operations: [{ op: 'replace', path: '/role', value: 4 }] });
    const created = await run(create, { ...request, entityType: 'User', data: { name: 'G', role: 4 } });
    target(secondGm);
    const removed = await run(remove, { ...request, uuid: 'User.gm2-id' });

    expect([updated.error, patched.error, created.error, removed.error]).toEqual([undefined, undefined, undefined, undefined]);
    expect(assistant.update).toHaveBeenCalledTimes(2);
    expect(FakeUser.create).toHaveBeenCalledTimes(1);
    expect(secondGm.delete).toHaveBeenCalledTimes(1);
    expect(FakeUser.rules).not.toHaveBeenCalled();
  });
});
