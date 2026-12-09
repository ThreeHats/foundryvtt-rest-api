/** `structure` with includeEntityData gives a player the scene data that get-scene gives. */
import { getHandler, makeSocket, permFor, setupFoundryGlobals, loggerMock, docCollection, OBSERVER, OWNER } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

const game = setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: structureRouter } = require('../src/ts/network/routers/structure');
/* eslint-enable @typescript-eslint/no-var-requires */

class FakeScene {
  static metadata = { embedded: { Token: 'tokens', Wall: 'walls' } };
  [key: string]: any;

  constructor(id: string, folder: any) {
    Object.assign(this, {
      id,
      uuid: `Scene.${id}`,
      name: `Scene ${id}`,
      documentName: 'Scene',
      folder,
      testUserPermission: permFor({ 'gm-id': OWNER, 'player-id': OBSERVER }),
      tokens: docCollection([{ id: 'tok-shown' }, { id: 'assassin', hidden: true }]),
      walls: docCollection([{ id: 'secret-door' }])
    });
  }

  toObject() {
    return {
      _id: this.id,
      name: this.name,
      tokens: this.tokens.contents.map((d: any) => ({ _id: d.id })),
      walls: this.walls.contents.map((d: any) => ({ _id: d.id }))
    };
  }
}

const folder: any = { id: 'f1', uuid: 'Folder.f1', name: 'Maps', type: 'Scene', folder: null, contents: [] };
const inFolder = new FakeScene('s-folder', folder);
const atRoot = new FakeScene('s-root', null);
folder.contents = [inFolder];

beforeEach(() => {
  game.scenes = docCollection([inFolder, atRoot]);
  game.folders = { contents: [folder], get: (id: string) => (id === 'f1' ? folder : undefined) };
  game.packs = { contents: [], get: jest.fn() };
});

async function structure(data: Record<string, any>) {
  const socket = makeSocket();
  await getHandler(structureRouter, 'structure')({ requestId: 'r', types: ['Scene'], includeEntityData: true, ...data }, socket);
  return socket.last().data;
}

const view = (scene: any) => ({ tokens: scene.tokens.map((d: any) => d._id), walls: scene.walls.map((d: any) => d._id) });
const PLAYER_VIEW = { tokens: ['tok-shown'], walls: [] };
const FULL_VIEW = { tokens: ['tok-shown', 'assassin'], walls: ['secret-door'] };

describe('a player with OBSERVER on a scene', () => {
  const player = { userId: 'player-id' };

  test('gets no hidden token and no wall for a scene with no folder', async () => {
    const result = await structure(player);
    expect(view(result.entities.scenes[0])).toEqual(PLAYER_VIEW);
  });

  test('gets the same for a scene in a root folder', async () => {
    const result = await structure(player);
    expect(view(result.folders.Maps.entities[0])).toEqual(PLAYER_VIEW);
  });

  test('gets the same in a recursive listing', async () => {
    const result = await structure({ ...player, recursive: true });
    expect(view(result.folders.Maps.entities[0])).toEqual(PLAYER_VIEW);
  });

  test('gets the same for a folder path', async () => {
    const result = await structure({ ...player, path: 'Folder.f1' });
    expect(view(result.entities[0])).toEqual(PLAYER_VIEW);
  });

  test('still gets the name and the id of the scene', async () => {
    const result = await structure(player);
    expect(result.entities.scenes[0]).toMatchObject({ _id: 's-root', name: 'Scene s-root' });
  });
});

describe('a GM and a request with no user', () => {
  test.each([
    ['a GM', { userId: 'gm-id' }],
    ['no user', {}]
  ])('%s gets each embedded document', async (_name, claim) => {
    const result = await structure(claim);
    expect(view(result.entities.scenes[0])).toEqual(FULL_VIEW);
    expect(view(result.folders.Maps.entities[0])).toEqual(FULL_VIEW);
  });
});
