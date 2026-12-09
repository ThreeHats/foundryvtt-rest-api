/**
 * update-user is the supported way to write a User document: the relay asks for
 * the user:write scope, and the module asks for a GM. The privileged-document
 * rule on the generic write paths (update, patch) must leave this route alone.
 */
import {
  gmUser,
  playerUser,
  getHandler,
  makeSocket,
  setupFoundryGlobals,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: userRouter } = require('../src/ts/network/routers/user');
/* eslint-enable @typescript-eslint/no-var-requires */

const updateUser = getHandler(userRouter, 'update-user');
const createUser = getHandler(userRouter, 'create-user');
const deleteUser = getHandler(userRouter, 'delete-user');

let target: any;
let gm: any;
let secondGm: any;
let assistant: any;

beforeEach(() => {
  jest.clearAllMocks();
  target = {
    id: 'player-id',
    name: 'PlayerOne',
    role: 1,
    isGM: false,
    active: true,
    update: jest.fn().mockResolvedValue({}),
  };
  const doc = (fields: any) => ({
    isGM: true,
    active: true,
    update: jest.fn().mockResolvedValue({}),
    delete: jest.fn().mockResolvedValue({}),
    ...fields,
  });
  gm = doc({ ...gmUser });
  secondGm = doc({ id: 'gm2-id', name: 'SecondGM', role: 4 });
  assistant = doc({ id: 'asst-id', name: 'Sam', role: 3 });
  target.delete = jest.fn().mockResolvedValue({});
  (global as any).User = { create: jest.fn(async (d: any) => ({ id: 'new-id', ...d })) };
  const users = [gm, secondGm, assistant, { ...playerUser }, target];
  (global as any).game.users = {
    get: jest.fn((id: string) => users.find(u => u.id === id && u === target) ?? users.find(u => u.id === id)),
    find: jest.fn((fn: (u: any) => boolean) => users.find(fn)),
    filter: jest.fn((fn: (u: any) => boolean) => users.filter(fn)),
    contents: users,
  };
});

test('a GM-claimed key updates a user', async () => {
  const socket = makeSocket();

  await updateUser({ requestId: 'uu1', userId: 'gm-id', id: 'player-id', data: { role: 2 }, _scopes: ['user:write'] }, socket);

  expect(socket.last().error).toBeUndefined();
  expect(target.update).toHaveBeenCalledWith({ role: 2 });
});

test('a player-claimed key cannot update a user', async () => {
  const socket = makeSocket();

  await updateUser({ requestId: 'uu2', userId: 'player-id', id: 'player-id', data: { role: 4 }, _scopes: ['user:write'] }, socket);

  expect(socket.last().error).toMatch(/must be a GM/);
  expect(target.update).not.toHaveBeenCalled();
});

// A User document carries the role and the password, thus the class rule here
// is the same as a User write through /update.
test('a request without user:write cannot update a user', async () => {
  const socket = makeSocket();

  await updateUser({ requestId: 'uu3', id: 'player-id', data: { role: 4 }, _scopes: ['entity:write'] }, socket);

  expect(socket.last().error).toMatch(/user:write scope is required/);
  expect(target.update).not.toHaveBeenCalled();
});

test('a request with no scope list at all cannot update a user', async () => {
  const socket = makeSocket();

  await updateUser({ requestId: 'uu4', id: 'player-id', data: { role: 4 } }, socket);

  expect(socket.last().error).toMatch(/user:write scope is required/);
  expect(target.update).not.toHaveBeenCalled();
});

// The rules of BaseUser (#canCreate, #canUpdate, #canDelete) for an Assistant GM.
describe('a key bound to an Assistant GM', () => {
  const asst = { userId: 'asst-id', _scopes: ['user:write'] };

  test('cannot raise a role above its own role', async () => {
    const socket = makeSocket();

    await updateUser({ requestId: 'a1', ...asst, id: 'asst-id', data: { role: 4 } }, socket);

    expect(socket.last().error).toBe("User 'Sam' has the role 3 and cannot set a role above 3");
    expect(assistant.update).not.toHaveBeenCalled();
  });

  test('can set a role up to its own role', async () => {
    const socket = makeSocket();

    await updateUser({ requestId: 'a2', ...asst, id: 'player-id', data: { role: 3 } }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(target.update).toHaveBeenCalledWith({ role: 3 });
  });

  test.each([
    ['permissions', { permissions: { SETTINGS_MODIFY: true } }],
    ['permissions', { 'permissions.SETTINGS_MODIFY': true }],
    ['permissions', { '-=permissions': null }],
    ['permissions', { '==permissions': {} }],
    ['passwordSalt', { passwordSalt: 'abc' }],
  ])('cannot write %s with %j', async (field, changes) => {
    const socket = makeSocket();

    await updateUser({ requestId: 'a3', ...asst, id: 'player-id', data: changes }, socket);

    expect(socket.last().error).toBe(`User 'Sam' has the role 3. Only a Gamemaster (role 4) can change '${field}'`);
    expect(target.update).not.toHaveBeenCalled();
  });

  test('cannot set the password of a Gamemaster', async () => {
    const socket = makeSocket();

    await updateUser({ requestId: 'a4', ...asst, id: 'gm-id', data: { password: 'x' } }, socket);

    expect(socket.last().error).toBe(
      "User 'Sam' has the role 3. Only a Gamemaster (role 4) can change the password of a Gamemaster");
    expect(gm.update).not.toHaveBeenCalled();
  });

  test('can set the password of a user below the Gamemaster role', async () => {
    const socket = makeSocket();

    await updateUser({ requestId: 'a5', ...asst, id: 'player-id', data: { password: 'x' } }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(target.update).toHaveBeenCalledWith({ password: 'x' });
  });

  // BaseUser lets an Assistant change the other fields of a Gamemaster.
  test('can change a field of a Gamemaster that Foundry permits', async () => {
    const socket = makeSocket();

    await updateUser({ requestId: 'a6', ...asst, id: 'gm-id', data: { color: '#ff0000' } }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(gm.update).toHaveBeenCalledWith({ color: '#ff0000' });
  });

  test('cannot create a user with a role above its own role', async () => {
    const socket = makeSocket();

    await createUser({ requestId: 'a7', ...asst, name: 'Backdoor', role: 4, password: 'x' }, socket);

    expect(socket.last().error).toBe("User 'Sam' has the role 3 and cannot create a user with a role above 3");
    expect((global as any).User.create).not.toHaveBeenCalled();
  });

  test('can create a user with its own role', async () => {
    const socket = makeSocket();

    await createUser({ requestId: 'a8', ...asst, name: 'Helper', role: 3 }, socket);

    expect(socket.last().error).toBeUndefined();
    expect((global as any).User.create).toHaveBeenCalledWith({ name: 'Helper', role: 3 });
  });

  test('cannot delete a Gamemaster', async () => {
    const socket = makeSocket();

    await deleteUser({ requestId: 'a9', ...asst, id: 'gm2-id' }, socket);

    expect(socket.last().error).toBe("User 'Sam' has the role 3 and cannot delete a user with a role above 3");
    expect(secondGm.delete).not.toHaveBeenCalled();
  });

  test('can delete a player', async () => {
    const socket = makeSocket();

    await deleteUser({ requestId: 'a10', ...asst, id: 'player-id' }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(target.delete).toHaveBeenCalled();
  });
});

describe('a full GM key and an unclaimed request keep each write', () => {
  test.each([
    ['a full GM key', { userId: 'gm-id' }],
    ['an unclaimed request', {}],
  ])('%s', async (_label, claim) => {
    const base = { ...claim, _scopes: ['user:write'] };
    const socket = makeSocket();

    await updateUser({ requestId: 'g1', ...base, id: 'gm2-id', data: { password: 'x', permissions: {}, role: 4 } }, socket);
    expect(socket.last().error).toBeUndefined();
    expect(secondGm.update).toHaveBeenCalledWith({ password: 'x', permissions: {}, role: 4 });

    await createUser({ requestId: 'g2', ...base, name: 'NewGM', role: 4 }, socket);
    expect(socket.last().error).toBeUndefined();
    expect((global as any).User.create).toHaveBeenCalledWith({ name: 'NewGM', role: 4 });

    await deleteUser({ requestId: 'g3', ...base, id: 'gm2-id' }, socket);
    expect(socket.last().error).toBeUndefined();
    expect(secondGm.delete).toHaveBeenCalled();
  });
});
