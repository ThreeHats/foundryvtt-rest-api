/** Compendium endpoints: list-compendiums, get-compendium-document. */
import {
  gmUser,
  getHandler,
  makeSocket,
  setupFoundryGlobals,
  expectRoutes,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: compendiumRouter } = require('../src/ts/network/routers/compendium');
/* eslint-enable @typescript-eslint/no-var-requires */

function makePack(overrides: Record<string, any> = {}) {
  return {
    collection: 'dnd5e.monsters',
    documentName: 'Actor',
    metadata: {
      id: 'dnd5e.monsters',
      label: 'Monsters (SRD)',
      type: 'Actor',
      packageName: 'dnd5e',
      packageType: 'system',
      system: 'dnd5e',
      path: 'packs/monsters',
    },
    index: {
      size: 2,
      find: jest.fn(),
    },
    getUserLevel: jest.fn().mockReturnValue(2),
    getDocument: jest.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.user = { ...gmUser };
});

test('registers compendium routes', () => {
  expectRoutes(compendiumRouter, ['list-compendiums', 'get-compendium-document']);
});

test('list-compendiums returns pack metadata', async () => {
  const pack = makePack();
  (global as any).game.packs = { contents: [pack], get: jest.fn() };
  const socket = makeSocket();

  await getHandler(compendiumRouter, 'list-compendiums')({ requestId: 'req-c1' }, socket);

  const msg = socket.last();
  expect(msg.type).toBe('list-compendiums-result');
  expect(msg.compendiums).toEqual([{
    id: 'dnd5e.monsters',
    label: 'Monsters (SRD)',
    documentType: 'Actor',
    package: 'dnd5e',
    packageType: 'system',
    system: 'dnd5e',
    path: 'packs/monsters',
    size: 2,
  }]);
});

test('list-compendiums filters packs the claimed user cannot observe', async () => {
  const visible = makePack();
  const hidden = makePack({
    collection: 'world.secrets',
    getUserLevel: jest.fn().mockReturnValue(0),
  });
  (global as any).game.packs = { contents: [visible, hidden], get: jest.fn() };
  const socket = makeSocket();

  await getHandler(compendiumRouter, 'list-compendiums')({ requestId: 'req-c2', userId: 'player-id' }, socket);

  const msg = socket.last();
  expect(msg.compendiums).toHaveLength(1);
  expect(msg.compendiums[0].id).toBe('dnd5e.monsters');
});

test('get-compendium-document fetches by id', async () => {
  const doc = {
    uuid: 'Compendium.dnd5e.monsters.abc123',
    id: 'abc123',
    name: 'Goblin',
    documentName: 'Actor',
    img: 'goblin.png',
    toObject: jest.fn().mockReturnValue({ name: 'Goblin', system: { cr: 0.25 } }),
  };
  const pack = makePack();
  pack.getDocument.mockResolvedValue(doc);
  (global as any).game.packs = { contents: [pack], get: jest.fn().mockReturnValue(pack) };
  const socket = makeSocket();

  await getHandler(compendiumRouter, 'get-compendium-document')({
    requestId: 'req-c3', pack: 'dnd5e.monsters', id: 'abc123',
  }, socket);

  expect(pack.getDocument).toHaveBeenCalledWith('abc123');
  const msg = socket.last();
  expect(msg.type).toBe('get-compendium-document-result');
  expect(msg.pack).toBe('dnd5e.monsters');
  expect(msg.document).toMatchObject({
    uuid: 'Compendium.dnd5e.monsters.abc123',
    name: 'Goblin',
    data: { name: 'Goblin', system: { cr: 0.25 } },
  });
});

test('get-compendium-document falls back to exact name via the index', async () => {
  const doc = { uuid: 'Compendium.dnd5e.monsters.abc123', id: 'abc123', name: 'Goblin', documentName: 'Actor', toObject: () => ({}) };
  const pack = makePack();
  pack.getDocument.mockImplementation(async (id: string) => (id === 'abc123' ? doc : null));
  pack.index.find.mockImplementation((fn: (e: any) => boolean) => {
    const entry = { _id: 'abc123', name: 'Goblin' };
    return fn(entry) ? entry : undefined;
  });
  (global as any).game.packs = { contents: [pack], get: jest.fn().mockReturnValue(pack) };
  const socket = makeSocket();

  await getHandler(compendiumRouter, 'get-compendium-document')({
    requestId: 'req-c4', pack: 'dnd5e.monsters', id: 'goblin',
  }, socket);

  expect(socket.last().document.id).toBe('abc123');
});

test('get-compendium-document errors for unknown pack or document', async () => {
  (global as any).game.packs = { contents: [], get: jest.fn().mockReturnValue(undefined) };
  const socket = makeSocket();

  await getHandler(compendiumRouter, 'get-compendium-document')({
    requestId: 'req-c5', pack: 'nope.nothing', id: 'x',
  }, socket);
  expect(socket.last().error).toMatch(/pack not found/i);

  const pack = makePack();
  pack.getDocument.mockResolvedValue(null);
  pack.index.find.mockReturnValue(undefined);
  (global as any).game.packs = { contents: [pack], get: jest.fn().mockReturnValue(pack) };

  await getHandler(compendiumRouter, 'get-compendium-document')({
    requestId: 'req-c6', pack: 'dnd5e.monsters', id: 'missing',
  }, socket);
  expect(socket.last().error).toMatch(/document not found/i);
});

test('get-compendium-document denies claimed users without pack access', async () => {
  const pack = makePack({ getUserLevel: jest.fn().mockReturnValue(0) });
  (global as any).game.packs = { contents: [pack], get: jest.fn().mockReturnValue(pack) };
  const socket = makeSocket();

  await getHandler(compendiumRouter, 'get-compendium-document')({
    requestId: 'req-c7', pack: 'dnd5e.monsters', id: 'abc123', userId: 'player-id',
  }, socket);

  expect(socket.last().error).toMatch(/permission/i);
  expect(pack.getDocument).not.toHaveBeenCalled();
});
