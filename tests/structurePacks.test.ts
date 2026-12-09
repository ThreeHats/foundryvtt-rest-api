/** structure and contents: a player gets no index of a compendium pack that the player cannot see. */
import { gmUser, playerUser, mockUsers, docCollection, makeSocket, getHandler, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

const hiddenPack = {
  collection: 'world.gm-secrets', title: 'GM Secrets', documentName: 'Item',
  getUserLevel: (user: any) => (user.isGM ? 3 : 0),
  getIndex: async () => ({ contents: [{ _id: 's1', name: 'Blade of the Traitor King', type: 'weapon' }] }),
};
const openPack = {
  collection: 'dnd5e.items', title: 'Items (SRD)', documentName: 'Item',
  getUserLevel: () => 2,
  getIndex: async () => ({ contents: [{ _id: 'a1', name: 'Arrows', type: 'consumable' }] }),
};
const packs = [openPack, hiddenPack];

const g = global as any;
g.Hooks = { once: jest.fn(), on: jest.fn(), callAll: jest.fn() };
g.game = {
  user: { ...gmUser },
  users: docCollection(mockUsers),
  items: docCollection([]),
  folders: docCollection([]),
  packs: { contents: packs, get: (id: string) => packs.find(p => p.collection === id) },
};

/* eslint-disable @typescript-eslint/no-var-requires */
const { router } = require('../src/ts/network/routers/structure');
/* eslint-enable @typescript-eslint/no-var-requires */

const hiddenPath = 'Compendium.world.gm-secrets';

describe('structure', () => {
  test('the root list has no hidden pack for a player', async () => {
    const socket = makeSocket();
    await getHandler(router, 'structure')({ requestId: '1', userId: playerUser.id, types: 'Item' }, socket);
    expect(Object.keys(socket.last().data.compendiumPacks)).toEqual(['Items (SRD)']);
  });

  test('the root list has each pack for a GM and for a request with no user', async () => {
    for (const userId of [gmUser.id, undefined]) {
      const socket = makeSocket();
      await getHandler(router, 'structure')({ requestId: '2', userId, types: 'Item' }, socket);
      expect(Object.keys(socket.last().data.compendiumPacks)).toEqual(['Items (SRD)', 'GM Secrets']);
    }
  });

  test('the path of a hidden pack gives "not found" to a player', async () => {
    const socket = makeSocket();
    await getHandler(router, 'structure')({ requestId: '3', userId: playerUser.id, path: hiddenPath }, socket);
    expect(socket.last().error).toBe(`Compendium not found: ${hiddenPath}`);
    expect(socket.last().data).toEqual({});
  });

  test('the path of a hidden pack gives the index to a GM', async () => {
    const socket = makeSocket();
    await getHandler(router, 'structure')({ requestId: '4', userId: gmUser.id, path: hiddenPath }, socket);
    expect(socket.last().data.compendium.entities[0].name).toBe('Blade of the Traitor King');
  });
});

describe('contents', () => {
  test('a hidden pack gives "not found" to a player', async () => {
    const socket = makeSocket();
    await getHandler(router, 'contents')({ requestId: '5', userId: playerUser.id, path: hiddenPath }, socket);
    expect(socket.last().error).toBe(`Compendium not found: ${hiddenPath}`);
    expect(socket.last().entities).toEqual([]);
  });

  test.each([undefined, 42])('the path %p is an error that names the parameter', async path => {
    const socket = makeSocket();
    await getHandler(router, 'contents')({ requestId: '8', path }, socket);
    expect(socket.last().error).toBe("'path' is required (a 'Compendium.' or a 'Folder.' path)");
  });

  test('a visible pack gives the index to a player', async () => {
    const socket = makeSocket();
    await getHandler(router, 'contents')({ requestId: '6', userId: playerUser.id, path: 'Compendium.dnd5e.items' }, socket);
    expect(socket.last().entities[0].name).toBe('Arrows');
  });

  test('a hidden pack gives the index to a request with no user', async () => {
    const socket = makeSocket();
    await getHandler(router, 'contents')({ requestId: '7', path: hiddenPath }, socket);
    expect(socket.last().entities[0].name).toBe('Blade of the Traitor King');
  });
});
