/** entity router: the read of a scene, and of a document on a scene, for a player. */
import {
  getHandler,
  makeSocket,
  permFor,
  setupFoundryGlobals,
  loggerMock,
  docCollection,
  OBSERVER,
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

const entity = getHandler(entityRouter, 'entity');
const observes = () => permFor({ 'gm-id': OWNER, 'player-id': OBSERVER });

const FIELDS = ['tokens', 'walls', 'notes', 'regions'];

class FakeScene {
  static metadata = { embedded: { Token: 'tokens', Wall: 'walls', Note: 'notes', Region: 'regions' } };
  [key: string]: any;

  documentName = 'Scene';
  id = 's1';
  uuid = 'Scene.s1';
  name = 'Keep';
  tokenVision = false;
  testUserPermission = observes();

  toObject() {
    const data: Record<string, any> = { _id: this.id, name: this.name };
    for (const field of FIELDS) data[field] = this[field].contents.map((d: any) => ({ _id: d.id }));
    return data;
  }
}

/** A document on the scene. The player can observe each one, as the scene permission gives. */
function embedded(scene: any, documentName: string, id: string, fields: Record<string, any> = {}) {
  const doc: any = {
    documentName,
    id,
    uuid: `Scene.s1.${documentName}.${id}`,
    parent: scene,
    testUserPermission: observes(),
    ...fields,
  };
  doc.toObject = () => ({ _id: id, secret: `data of ${id}` });
  return doc;
}

let scene: any;
let docs: Record<string, any>;

beforeEach(() => {
  jest.clearAllMocks();
  delete (global as any).canvas;
  scene = new FakeScene();
  const shown = embedded(scene, 'Token', 'shown');
  const assassin = embedded(scene, 'Token', 'assassin', { hidden: true });
  const wall = embedded(scene, 'Wall', 'door');
  const gmRegion = embedded(scene, 'Region', 'trap', { visibility: 1 });
  const openRegion = embedded(scene, 'Region', 'fog', { visibility: 2 });
  const gmNote = embedded(scene, 'Note', 'plot', { entry: { testUserPermission: permFor({}) } });
  // The actor of an unlinked token has the token as its parent.
  const assassinActor = {
    documentName: 'Actor', id: 'a1', uuid: 'Scene.s1.Token.assassin.Actor.a1', parent: assassin,
    testUserPermission: observes(), toObject: () => ({ _id: 'a1', secret: 'actor of the assassin' }),
  };
  scene.tokens = docCollection([shown, assassin]);
  scene.walls = docCollection([wall]);
  scene.regions = docCollection([gmRegion, openRegion]);
  scene.notes = docCollection([gmNote]);
  docs = { [scene.uuid]: scene, [assassinActor.uuid]: assassinActor };
  for (const doc of [shown, assassin, wall, gmRegion, openRegion, gmNote]) docs[doc.uuid] = doc;
  (global as any).fromUuid = jest.fn(async (uuid: string) => docs[uuid] ?? null);
});

async function read(data: Record<string, any>) {
  const socket = makeSocket();
  await entity({ requestId: 'r', ...data }, socket);
  return socket.last();
}

const ids = (list: any[]) => list.map((d: any) => d._id);

describe('entity read of a Scene uuid', () => {
  test('a player gets the embedded collections through the get-canvas-documents rule', async () => {
    const msg = await read({ uuid: 'Scene.s1', userId: 'player-id' });

    expect(msg.error).toBeUndefined();
    expect(msg.data.name).toBe('Keep');
    expect(ids(msg.data.tokens)).toEqual(['shown']);
    expect(msg.data.walls).toEqual([]);
    expect(msg.data.notes).toEqual([]);
    expect(ids(msg.data.regions)).toEqual(['fog']);
  });

  test.each([['a GM user', { userId: 'gm-id' }], ['a request with no user', {}]])(
    '%s gets the full scene', async (_label, who) => {
      const msg = await read({ uuid: 'Scene.s1', ...who });

      expect(ids(msg.data.tokens)).toEqual(['shown', 'assassin']);
      expect(ids(msg.data.walls)).toEqual(['door']);
      expect(ids(msg.data.regions)).toEqual(['trap', 'fog']);
    });
});

describe('entity read of a document on a scene', () => {
  test.each([
    ['a hidden token', 'Scene.s1.Token.assassin'],
    ['a wall', 'Scene.s1.Wall.door'],
    ['a region that only the GM sees', 'Scene.s1.Region.trap'],
    ['a note of a journal that the player cannot read', 'Scene.s1.Note.plot'],
    ['the actor of a hidden token', 'Scene.s1.Token.assassin.Actor.a1'],
  ])('a player gets the not found reply for %s', async (_label, uuid) => {
    const msg = await read({ uuid, userId: 'player-id' });

    expect(msg.error).toBe('Entity not found');
    expect(msg.data).toBeNull();
  });

  test.each([
    ['a token that is not hidden', 'Scene.s1.Token.shown', 'shown'],
    ['a region that all users see', 'Scene.s1.Region.fog', 'fog'],
  ])('a player reads %s', async (_label, uuid, id) => {
    const msg = await read({ uuid, userId: 'player-id' });

    expect(msg.error).toBeUndefined();
    expect(msg.data._id).toBe(id);
  });

  test('a player does not read a token that no vision token of the player detects', async () => {
    scene.tokenVision = true;

    const msg = await read({ uuid: 'Scene.s1.Token.shown', userId: 'player-id' });

    expect(msg.error).toBe('Entity not found');
  });

  test.each([['a GM user', { userId: 'gm-id' }], ['a request with no user', {}]])(
    '%s reads a hidden token and a wall', async (_label, who) => {
      const token = await read({ uuid: 'Scene.s1.Token.assassin', ...who });
      const wall = await read({ uuid: 'Scene.s1.Wall.door', ...who });

      expect(token.data._id).toBe('assassin');
      expect(wall.data._id).toBe('door');
    });

  test('a player does not read a hidden token through the selection', async () => {
    (global as any).canvas = {
      tokens: { controlled: [{ document: docs['Scene.s1.Token.assassin'] }, { document: docs['Scene.s1.Token.shown'] }] },
    };

    const msg = await read({ selected: true, userId: 'player-id' });

    expect(ids(msg.data)).toEqual(['shown']);
  });
});
