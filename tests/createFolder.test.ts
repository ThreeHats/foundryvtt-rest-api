/** entity router: the folder of a `create` request, with and without `override`. */
import {
  getHandler,
  makeSocket,
  permFor,
  setupFoundryGlobals,
  loggerMock,
  docCollection,
  OWNER,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

jest.mock('../src/ts/utils/searchIndex', () => ({
  searchIndex: { isReady: true, build: jest.fn(), search: jest.fn() },
}));

setupFoundryGlobals({
  game: { collections: { get: jest.fn() } },
  globals: { CONFIG: { statusEffects: [] }, getDocumentClass: jest.fn() },
});

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: entityRouter } = require('../src/ts/network/routers/entity');
/* eslint-enable @typescript-eslint/no-var-requires */

const create = getHandler(entityRouter, 'create');
const game = (global as any).game;
const usersGet = game.users.get;

const WARNING = (id: string) => `The folder '${id}' of 'data' is not in this world. The document has no folder.`;

let documentCreate: jest.Mock;
let existing: any;

beforeEach(() => {
  jest.clearAllMocks();
  game.users.get = usersGet;
  game.folders = docCollection([
    { id: 'actorFolder', type: 'Actor' },
    { id: 'otherActorFolder', type: 'Actor' },
    { id: 'itemFolder', type: 'Item' },
  ]);
  documentCreate = jest.fn(async (data: any) => ({ uuid: 'Actor.new', toObject: () => ({ ...data }) }));
  (global as any).getDocumentClass = jest.fn().mockReturnValue({ create: documentCreate });

  existing = {
    documentName: 'Actor',
    id: 'a1',
    uuid: 'Actor.a1',
    name: 'Hero',
    folder: 'actorFolder',
    constructor: { metadata: { embedded: {} } },
    testUserPermission: permFor({ 'gm-id': OWNER, 'player-id': OWNER }),
    canUserModify: jest.fn(() => true),
    update: jest.fn(async () => existing),
    toObject: () => ({ _id: 'a1', name: 'Hero', folder: 'actorFolder' }),
  };
  game.collections.get = jest.fn((name: string) =>
    name === 'Actor' ? { get: (id: string) => (id === 'a1' ? existing : undefined) } : undefined);
});

async function run(request: Record<string, any>) {
  const socket = makeSocket();
  await create({ requestId: 'c1', entityType: 'Actor', _scopes: ['entity:write'], ...request }, socket);
  expect(socket.send).toHaveBeenCalledTimes(1);
  return socket.last();
}

/** The `folder` that Foundry got for a new document. */
const createdFolder = () => documentCreate.mock.calls[0][0].folder;

describe('create: the folder of a new document', () => {
  test('the folder parameter applies', async () => {
    const msg = await run({ folder: 'actorFolder', data: { name: 'New' } });

    expect(msg.error).toBeUndefined();
    expect(msg.warning).toBeUndefined();
    expect(createdFolder()).toBe('actorFolder');
  });

  test('the folder of data applies when the request has no folder parameter', async () => {
    const msg = await run({ data: { name: 'New', folder: 'actorFolder' } });

    expect(msg.error).toBeUndefined();
    expect(msg.warning).toBeUndefined();
    expect(createdFolder()).toBe('actorFolder');
    expect(msg.entity.folder).toBe('actorFolder');
  });

  test('the folder parameter wins against the folder of data', async () => {
    const msg = await run({ folder: 'otherActorFolder', data: { name: 'New', folder: 'actorFolder' } });

    expect(msg.warning).toBeUndefined();
    expect(createdFolder()).toBe('otherActorFolder');
  });

  test('the folder parameter wins against a folder of data that is not in this world, with no warning', async () => {
    const msg = await run({ folder: 'actorFolder', data: { name: 'New', folder: 'otherWorldFolder' } });

    expect(msg.warning).toBeUndefined();
    expect(createdFolder()).toBe('actorFolder');
  });

  test('a Folder. prefix of the folder parameter is removed', async () => {
    await run({ folder: 'Folder.actorFolder', data: { name: 'New' } });

    expect(createdFolder()).toBe('actorFolder');
  });

  test('a Folder. prefix of the folder of data is removed', async () => {
    const msg = await run({ data: { name: 'New', folder: 'Folder.actorFolder' } });

    expect(msg.warning).toBeUndefined();
    expect(createdFolder()).toBe('actorFolder');
  });

  test('a folder UUID of data for a different document class gives the warning with the value of the request', async () => {
    const msg = await run({ data: { name: 'New', folder: 'Folder.itemFolder' } });

    expect(createdFolder()).toBeNull();
    expect(msg.warning).toBe(WARNING('Folder.itemFolder'));
  });

  test('a folder of data that is only the prefix puts the document in the root, with a warning', async () => {
    const msg = await run({ data: { name: 'New', folder: 'Folder.' } });

    expect(createdFolder()).toBeNull();
    expect(msg.warning).toBe(WARNING('Folder.'));
  });

  test('a request that names no folder puts the document in the root', async () => {
    const msg = await run({ data: { name: 'New' } });

    expect(msg.warning).toBeUndefined();
    expect(createdFolder()).toBeNull();
  });

  test.each([['null', null], ['an empty string', '']])(
    'a folder parameter that is %s is the same as no folder parameter', async (_label, folder) => {
      await run({ folder, data: { name: 'New', folder: 'actorFolder' } });

      expect(createdFolder()).toBe('actorFolder');
    });

  test.each([['null', null], ['an empty string', ''], ['undefined', undefined]])(
    'a folder of data that is %s puts the document in the root, with no warning', async (_label, folder) => {
      const msg = await run({ data: { name: 'New', folder } });

      expect(msg.warning).toBeUndefined();
      expect(createdFolder()).toBeNull();
    });

  test('a folder of data that is not in this world puts the document in the root, with a warning', async () => {
    const msg = await run({ data: { name: 'New', folder: 'otherWorldFolder' } });

    expect(msg.error).toBeUndefined();
    expect(msg.uuid).toBe('Actor.new');
    expect(createdFolder()).toBeNull();
    expect(msg.warning).toBe(WARNING('otherWorldFolder'));
  });

  test('a folder of data for a different document class puts the document in the root, with a warning', async () => {
    const msg = await run({ data: { name: 'New', folder: 'itemFolder' } });

    expect(createdFolder()).toBeNull();
    expect(msg.warning).toBe(WARNING('itemFolder'));
  });

  test('a folder of data that is not a string puts the document in the root, with a warning', async () => {
    const msg = await run({ data: { name: 'New', folder: { _id: 'actorFolder' } } });

    expect(createdFolder()).toBeNull();
    expect(msg.warning).toBe(WARNING('{"_id":"actorFolder"}'));
  });

  test('the name of an inherited key is not a folder ID', async () => {
    const msg = await run({ data: { name: 'New', folder: 'constructor' } });

    expect(createdFolder()).toBeNull();
    expect(msg.warning).toBe(WARNING('constructor'));
  });

  test('the request data does not change', async () => {
    const data = { name: 'New', folder: 'otherWorldFolder' };

    await run({ data });

    expect(data).toEqual({ name: 'New', folder: 'otherWorldFolder' });
  });
});

describe('create: the folder and the create permission of a claimed user', () => {
  function claim(granted: string[]) {
    const player = { id: 'player-id', name: 'PlayerOne', isGM: false, can: (name: string) => granted.includes(name) };
    game.users.get = jest.fn((id: string) => (id === 'player-id' ? player : undefined));
  }

  test('a user with no create permission is refused, also with a folder in data', async () => {
    claim([]);

    const msg = await run({ userId: 'player-id', data: { name: 'New', folder: 'actorFolder' } });

    expect(msg.error).toMatch(/does not have permission to create Actor documents/);
    expect(documentCreate).not.toHaveBeenCalled();
  });

  test('a user with the create permission gets the folder of data', async () => {
    claim(['ACTOR_CREATE']);

    const msg = await run({ userId: 'player-id', data: { name: 'New', folder: 'actorFolder' } });

    expect(msg.error).toBeUndefined();
    expect(createdFolder()).toBe('actorFolder');
  });

  test('an error of Foundry on create goes to the caller', async () => {
    documentCreate.mockRejectedValueOnce(new Error('Folder validation failed'));

    const msg = await run({ data: { name: 'New', folder: 'actorFolder' } });

    expect(msg.error).toBe('Folder validation failed');
    expect(msg.warning).toBeUndefined();
  });
});

describe('create with override: the folder of the stored document', () => {
  /** The data of the first update of the stored document. */
  const updated = () => existing.update.mock.calls[0][0];

  test('a request that names no folder does not write folder, thus the document stays', async () => {
    const msg = await run({ override: true, data: { _id: 'a1', name: 'Renamed' } });

    expect(msg.error).toBeUndefined();
    expect(msg.warning).toBeUndefined();
    expect(existing.update).toHaveBeenCalledTimes(1);
    expect(updated()).toEqual({ name: 'Renamed' });
    expect('folder' in updated()).toBe(false);
    expect(documentCreate).not.toHaveBeenCalled();
  });

  test('the folder of data moves the document', async () => {
    await run({ override: true, data: { _id: 'a1', name: 'Hero', folder: 'otherActorFolder' } });

    expect(updated().folder).toBe('otherActorFolder');
  });

  test('the folder parameter wins against the folder of data', async () => {
    await run({ override: true, folder: 'otherActorFolder', data: { _id: 'a1', name: 'Hero', folder: 'actorFolder' } });

    expect(updated().folder).toBe('otherActorFolder');
  });

  test('the folder parameter applies when data has no folder', async () => {
    await run({ override: true, folder: 'Folder.otherActorFolder', data: { _id: 'a1', name: 'Hero' } });

    expect(updated().folder).toBe('otherActorFolder');
  });

  test('a null folder in data names the root', async () => {
    const msg = await run({ override: true, data: { _id: 'a1', name: 'Hero', folder: null } });

    expect(msg.warning).toBeUndefined();
    expect(updated().folder).toBeNull();
  });

  test('a folder of data that is not in this world gives the root and a warning', async () => {
    const msg = await run({ override: true, data: { _id: 'a1', name: 'Hero', folder: 'otherWorldFolder' } });

    expect(msg.error).toBeUndefined();
    expect(updated().folder).toBeNull();
    expect(msg.warning).toBe(WARNING('otherWorldFolder'));
  });

  test('a claimed user who cannot modify the stored document is refused before the write', async () => {
    const player = { id: 'player-id', name: 'PlayerOne', isGM: false, can: () => true };
    game.users.get = jest.fn((id: string) => (id === 'player-id' ? player : undefined));
    existing.canUserModify = jest.fn(() => false);

    const msg = await run({ override: true, userId: 'player-id', data: { _id: 'a1', name: 'Hero', folder: 'otherActorFolder' } });

    expect(msg.error).toMatch(/does not have permission to modify Actor 'a1'/);
    expect(existing.update).not.toHaveBeenCalled();
  });

  test('the Foundry modify rule of a claimed user gets the folder of the write', async () => {
    const player = { id: 'player-id', name: 'PlayerOne', isGM: false, role: 1, can: () => true };
    game.users.get = jest.fn((id: string) => (id === 'player-id' ? player : undefined));

    await run({ override: true, userId: 'player-id', data: { _id: 'a1', name: 'Hero', folder: 'otherActorFolder' } });

    const writes = existing.canUserModify.mock.calls.map((call: any[]) => call[2]).filter(Boolean);
    expect(writes.some((write: any) => write.folder === 'otherActorFolder')).toBe(true);
  });

  test('an existing id with no override is refused, with a folder in data', async () => {
    const msg = await run({ data: { _id: 'a1', name: 'Hero', folder: 'otherActorFolder' } });

    expect(msg.error).toMatch(/already exists. Set override=true to replace it./);
    expect(existing.update).not.toHaveBeenCalled();
  });
});

describe('create: the parent folder of a new Folder document', () => {
  const PARENT_WARNING = (id: string) =>
    `The folder '${id}' of 'data' is not a folder of this world with the type of the new folder. The new folder has no parent folder.`;

  test('the folder of data is the parent when it has the type of the new folder', async () => {
    const msg = await run({ entityType: 'Folder', data: { name: 'Sub', type: 'Actor', folder: 'actorFolder' } });

    expect(msg.error).toBeUndefined();
    expect(msg.warning).toBeUndefined();
    expect(createdFolder()).toBe('actorFolder');
  });

  test('a folder UUID is the parent also', async () => {
    const msg = await run({ entityType: 'Folder', data: { name: 'Sub', type: 'Item', folder: 'Folder.itemFolder' } });

    expect(msg.warning).toBeUndefined();
    expect(createdFolder()).toBe('itemFolder');
  });

  test('a parent of a different type puts the new folder in the root, with a warning', async () => {
    const msg = await run({ entityType: 'Folder', data: { name: 'Sub', type: 'Actor', folder: 'itemFolder' } });

    expect(msg.error).toBeUndefined();
    expect(createdFolder()).toBeNull();
    expect(msg.warning).toBe(PARENT_WARNING('itemFolder'));
  });

  test.each([['absent', undefined], ['not a string', 5], ['Folder', 'Folder']])(
    'a new folder with a type that is %s gets no parent, with a warning', async (_label, type) => {
      const msg = await run({ entityType: 'Folder', data: { name: 'Sub', type, folder: 'actorFolder' } });

      expect(createdFolder()).toBeNull();
      expect(msg.warning).toBe(PARENT_WARNING('actorFolder'));
    });

  test('a parent that is not in this world puts the new folder in the root, with a warning', async () => {
    const msg = await run({ entityType: 'Folder', data: { name: 'Sub', type: 'Actor', folder: 'otherWorldFolder' } });

    expect(createdFolder()).toBeNull();
    expect(msg.warning).toBe(PARENT_WARNING('otherWorldFolder'));
  });

  test('the folder parameter is the parent as before', async () => {
    const msg = await run({ entityType: 'Folder', folder: 'actorFolder', data: { name: 'Sub', type: 'Actor' } });

    expect(msg.warning).toBeUndefined();
    expect(createdFolder()).toBe('actorFolder');
  });

  test('a new folder with no folder in the request goes to the root with no warning', async () => {
    const msg = await run({ entityType: 'Folder', data: { name: 'Top', type: 'Actor' } });

    expect(msg.warning).toBeUndefined();
    expect(createdFolder()).toBeNull();
  });

  test('override: a folder does not move into itself or into a folder below it, and it stays where it is', async () => {
    const top: any = { id: 'top', uuid: 'Folder.top', type: 'Actor', folder: null };
    const child: any = { id: 'child', uuid: 'Folder.child', type: 'Actor', folder: top };
    const grandchild: any = { id: 'grandchild', uuid: 'Folder.grandchild', type: 'Actor', folder: child };
    game.folders = docCollection([top, child, grandchild]);
    const stored: any = {
      ...existing, documentName: 'Folder', id: 'top', uuid: 'Folder.top', folder: null,
      update: jest.fn(async () => stored), toObject: () => ({ _id: 'top', name: 'Top', type: 'Actor', folder: null }),
    };
    game.collections.get = jest.fn((name: string) => (name === 'Folder' ? { get: (id: string) => (id === 'top' ? stored : undefined) } : undefined));

    for (const folder of ['top', 'grandchild', 'Folder.child']) {
      stored.update.mockClear();
      const msg = await run({ entityType: 'Folder', override: true, data: { _id: 'top', name: 'Top', type: 'Actor', folder } });

      expect(msg.error).toBeUndefined();
      expect(msg.warning).toBe(`The folder '${folder}' of 'data' is this folder or is below it. This folder stays where it is.`);
      expect(stored.update.mock.calls[0][0]).toEqual({ name: 'Top', type: 'Actor' });
    }
  });

  test('override: a folder moves to a parent of its type', async () => {
    const stored: any = {
      ...existing, documentName: 'Folder', id: 'sub', uuid: 'Folder.sub', folder: null,
      update: jest.fn(async () => stored), toObject: () => ({ _id: 'sub', name: 'Sub', type: 'Actor', folder: 'actorFolder' }),
    };
    game.collections.get = jest.fn((name: string) => (name === 'Folder' ? { get: (id: string) => (id === 'sub' ? stored : undefined) } : undefined));

    const msg = await run({ entityType: 'Folder', override: true, data: { _id: 'sub', name: 'Sub', type: 'Actor', folder: 'actorFolder' } });

    expect(msg.warning).toBeUndefined();
    expect(stored.update.mock.calls[0][0].folder).toBe('actorFolder');
  });
});
