/**
 * delete-folder with deleteAll deletes the contents of the folder. A Macro
 * folder therefore needs what a direct Macro delete needs: the world setting
 * "Allow Macro Creation/Editing" and the macro:write scope.
 */
import { getHandler, makeSocket, setupFoundryGlobals, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

const game = setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router } = require('../src/ts/network/routers/structure');
/* eslint-enable @typescript-eslint/no-var-requires */

const handler = getHandler(router, 'delete-folder');

let macro: any;
let folder: any;

function makeFolder(type: string, contents: any[]) {
  return {
    id: 'folder-1',
    name: `${type} folder`,
    type,
    contents,
    folder: null,
    delete: jest.fn().mockResolvedValue({}),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  macro = { id: 'macro-1', documentName: 'Macro', name: 'pwn', delete: jest.fn().mockResolvedValue({}) };
  folder = makeFolder('Macro', [macro]);
  game.folders = { get: jest.fn((id: string) => (id === folder.id ? folder : null)), contents: [folder] };
  game.settings.get = jest.fn().mockReturnValue(true); // macro writes allowed
});

async function deleteFolder(data: Record<string, any>) {
  const socket = makeSocket();
  await handler({ requestId: 'd1', folderId: 'folder-1', ...data }, socket);
  return socket.last();
}

test('a Macro folder without macro:write deletes nothing', async () => {
  const result = await deleteFolder({ deleteAll: true, _scopes: ['structure:write'] });

  expect(result.error).toMatch(/macro:write scope is required/);
  expect(macro.delete).not.toHaveBeenCalled();
  expect(folder.delete).not.toHaveBeenCalled();
});

test('a request with no scope list deletes nothing either', async () => {
  const result = await deleteFolder({ deleteAll: true });

  expect(result.error).toMatch(/macro:write scope is required/);
  expect(macro.delete).not.toHaveBeenCalled();
});

test('the world setting alone is not enough, and the scope alone is not enough', async () => {
  game.settings.get = jest.fn().mockReturnValue(false);

  const result = await deleteFolder({ deleteAll: true, _scopes: ['structure:write', 'macro:write'] });

  expect(result.error).toMatch(/Macro deletion is disabled/);
  expect(macro.delete).not.toHaveBeenCalled();
});

test('both gates open: the folder and its macros go', async () => {
  const result = await deleteFolder({ deleteAll: true, _scopes: ['structure:write', 'macro:write'] });

  expect(result.error).toBeUndefined();
  expect(macro.delete).toHaveBeenCalled();
  expect(folder.delete).toHaveBeenCalled();
  expect(result.data).toMatchObject({ deleted: true, entitiesDeleted: 1, foldersDeleted: 1 });
});

test('an Actor folder is unaffected by the macro rule', async () => {
  const actor = { id: 'a1', documentName: 'Actor', delete: jest.fn().mockResolvedValue({}) };
  folder = makeFolder('Actor', [actor]);
  game.folders = { get: jest.fn(() => folder), contents: [folder] };

  const result = await deleteFolder({ deleteAll: true, _scopes: ['structure:write'] });

  expect(result.error).toBeUndefined();
  expect(actor.delete).toHaveBeenCalled();
});

test('an empty folder whose delete a hook refuses is an error', async () => {
  folder = makeFolder('Actor', []);
  folder.delete = jest.fn().mockResolvedValue(undefined);
  game.folders = { get: jest.fn(() => folder), contents: [folder] };

  const result = await deleteFolder({ _scopes: ['structure:write'] });

  expect(result.error).toBe('Foundry refused the delete of the folder');
});

/**
 * Foundry has no rule that a child folder holds the class of its parent. The
 * sidebar refuses such a drag, but Folder has no _preUpdate and validateJoint
 * refuses self-containment only, so update can move a Macro folder anywhere.
 */
describe('a Macro folder under an Actor folder', () => {
  let actor: any;
  let parent: any;
  let child: any;

  beforeEach(() => {
    actor = { id: 'a1', documentName: 'Actor', delete: jest.fn().mockResolvedValue({}) };
    parent = makeFolder('Actor', [actor]);
    child = {
      id: 'folder-2',
      name: 'macros',
      type: 'Macro',
      contents: [macro],
      folder: parent,
      delete: jest.fn().mockResolvedValue({}),
    };
    game.folders = {
      get: jest.fn((id: string) => (id === parent.id ? parent : id === child.id ? child : null)),
      contents: [parent, child],
    };
  });

  test('structure:write alone deletes nothing, not even the Actor parent', async () => {
    const result = await deleteFolder({ deleteAll: true, _scopes: ['structure:write'] });

    expect(result.error).toMatch(/macro:write scope is required/);
    expect(macro.delete).not.toHaveBeenCalled();
    expect(actor.delete).not.toHaveBeenCalled();
    expect(child.delete).not.toHaveBeenCalled();
    expect(parent.delete).not.toHaveBeenCalled();
  });

  test('the world setting applies to the subfolder too', async () => {
    game.settings.get = jest.fn().mockReturnValue(false);

    const result = await deleteFolder({ deleteAll: true, _scopes: ['structure:write', 'macro:write'] });

    expect(result.error).toMatch(/Macro deletion is disabled/);
    expect(macro.delete).not.toHaveBeenCalled();
    expect(actor.delete).not.toHaveBeenCalled();
  });

  test('both gates open: the tree goes, children before their parent', async () => {
    const result = await deleteFolder({ deleteAll: true, _scopes: ['structure:write', 'macro:write'] });

    expect(result.error).toBeUndefined();
    expect(macro.delete).toHaveBeenCalled();
    expect(actor.delete).toHaveBeenCalled();
    expect(result.data).toMatchObject({ entitiesDeleted: 2, foldersDeleted: 2 });
    expect(child.delete.mock.invocationCallOrder[0])
      .toBeLessThan(parent.delete.mock.invocationCallOrder[0]);
  });

  test('a delete that a hook refuses keeps the folders above the document', async () => {
    macro.delete = jest.fn().mockResolvedValue(undefined); // a preDelete hook gave false

    const result = await deleteFolder({ deleteAll: true, _scopes: ['structure:write', 'macro:write'] });

    expect(result.error).toBe(
      'Foundry refused a delete. 1 entities and 0 folders are deleted. 1 entities and 2 folders stay.');
    expect(actor.delete).toHaveBeenCalled();
    expect(child.delete).not.toHaveBeenCalled();
    expect(parent.delete).not.toHaveBeenCalled();
  });

  test('a folder delete that a hook refuses keeps the parent folder', async () => {
    child.delete = jest.fn().mockResolvedValue(undefined);

    const result = await deleteFolder({ deleteAll: true, _scopes: ['structure:write', 'macro:write'] });

    expect(result.error).toBe(
      'Foundry refused a delete. 2 entities and 0 folders are deleted. 0 entities and 2 folders stay.');
    expect(parent.delete).not.toHaveBeenCalled();
  });

  test('a parent loop does not recurse forever', async () => {
    parent.folder = child; // only update can make this shape

    const result = await deleteFolder({ deleteAll: true, _scopes: ['structure:write', 'macro:write'] });

    expect(result.error).toBeUndefined();
    expect(result.data).toMatchObject({ foldersDeleted: 2 });
  });
});
