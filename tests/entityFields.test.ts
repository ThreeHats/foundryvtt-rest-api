/** entity router: `fields` on the entity read. The selection runs on the output of the permission step. */
import {
  getHandler,
  makeSocket,
  permFor,
  setupFoundryGlobals,
  loggerMock,
  docCollection,
  LIMITED,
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

const SOURCE = {
  _id: 'a1',
  name: 'Hero',
  type: 'character',
  img: 'hero.png',
  system: { attributes: { hp: { value: 7, max: 12 } }, details: { biography: 'Secret past' } },
  items: [
    { _id: 'i1', name: 'Sword', type: 'weapon', system: { quantity: 1 } },
    { _id: 'i2', name: 'Arrow', type: 'consumable', system: { quantity: 20 } },
  ],
};

function actor(id: string, levels: Record<string, number>) {
  const doc: any = {
    documentName: 'Actor',
    id,
    uuid: `Actor.${id}`,
    name: 'Hero',
    img: 'hero.png',
    testUserPermission: permFor({ 'gm-id': OWNER, ...levels }),
  };
  doc.toObject = jest.fn(() => JSON.parse(JSON.stringify({ ...SOURCE, _id: id })));
  return doc;
}

class FakeScene {
  static metadata = { embedded: { Token: 'tokens' } };
  [key: string]: any;

  documentName = 'Scene';
  id = 's1';
  uuid = 'Scene.s1';
  name = 'Keep';
  tokenVision = false;
  testUserPermission = permFor({ 'gm-id': OWNER, 'player-id': OBSERVER });

  toObject() {
    return {
      _id: 's1',
      name: 'Keep',
      tokens: this.tokens.contents.map((d: any) => ({ _id: d.id, name: `token ${d.id}`, x: 1 })),
    };
  }
}

let docs: Record<string, any>;

beforeEach(() => {
  jest.clearAllMocks();
  delete (global as any).canvas;
  const scene = new FakeScene();
  const token = (id: string, fields: Record<string, any> = {}) => ({
    documentName: 'Token', id, uuid: `Scene.s1.Token.${id}`, parent: scene,
    testUserPermission: permFor({ 'gm-id': OWNER, 'player-id': OBSERVER }), ...fields,
  });
  scene.tokens = docCollection([token('shown'), token('assassin', { hidden: true })]);
  docs = {
    'Actor.open': actor('open', { 'player-id': OBSERVER }),
    'Actor.limited': actor('limited', { 'player-id': LIMITED }),
    'Actor.closed': actor('closed', {}),
    'Scene.s1': scene,
  };
  (global as any).fromUuid = jest.fn(async (uuid: string) => docs[uuid] ?? null);
});

async function read(data: Record<string, any>) {
  const socket = makeSocket();
  await entity({ requestId: 'r', ...data }, socket);
  expect(socket.send).toHaveBeenCalledTimes(1);
  return socket.last();
}

/** True when each key of `part` is in `whole` with the same value, at each depth. Arrays compare by position. */
function isSubset(part: any, whole: any): boolean {
  if (part === null || typeof part !== 'object') return part === whole;
  if (Array.isArray(part)) {
    return Array.isArray(whole) && part.length === whole.length && part.every((p, i) => isSubset(p, whole[i]));
  }
  return whole !== null && typeof whole === 'object' && Object.keys(part).every(key => key in whole && isSubset(part[key], whole[key]));
}

describe('entity read with fields', () => {
  test('a request with no user gets only the named paths, with _id', async () => {
    const msg = await read({ uuid: 'Actor.open', fields: 'name,system.attributes.hp,items.name' });

    expect(msg.error).toBeUndefined();
    expect(msg.uuid).toBe('Actor.open');
    expect(msg.data).toEqual({
      _id: 'open',
      name: 'Hero',
      system: { attributes: { hp: { value: 7, max: 12 } } },
      items: [{ _id: 'i1', name: 'Sword' }, { _id: 'i2', name: 'Arrow' }],
    });
  });

  test('an array of paths gives the same data as the comma list', async () => {
    const list = await read({ uuid: 'Actor.open', fields: ['name', 'items.name'] });
    const text = await read({ uuid: 'Actor.open', fields: 'name,items.name' });

    expect(list.data).toEqual(text.data);
  });

  test.each([['absent', undefined], ['null', null], ['an empty string', ''], ['an empty array', []]])(
    'fields that is %s gives the full data', async (_label, fields) => {
      const msg = await read({ uuid: 'Actor.open', fields });

      expect(msg.data).toEqual({ ...SOURCE, _id: 'open' });
    });

  test('a path that the data does not have gives no error', async () => {
    const msg = await read({ uuid: 'Actor.open', fields: 'nothing,system.nothing' });

    expect(msg.error).toBeUndefined();
    expect(msg.data).toEqual({ _id: 'open' });
  });

  test('more than 50 paths gives the error and no data', async () => {
    const fields = Array.from({ length: 51 }, (_v, i) => `f${i}`).join(',');

    const msg = await read({ uuid: 'Actor.open', fields });

    expect(msg.error).toBe("'fields' can hold 50 paths at most");
    expect(msg.data).toBeNull();
    expect(msg.type).toBe('entity-result');
  });

  test('a fields value of a wrong type gives the error and no data', async () => {
    const msg = await read({ uuid: 'Actor.open', fields: { name: true } });

    expect(msg.error).toBe("'fields' must be a comma list of paths or an array of strings");
    expect(msg.data).toBeNull();
  });

  test('a document that is not found stays not found', async () => {
    const msg = await read({ uuid: 'Actor.none', fields: 'name' });

    expect(msg.error).toBe('Entity not found');
    expect(msg.data).toBeNull();
  });
});

describe('fields runs after the permission step', () => {
  test('a user with LIMITED permission does not get a hidden field that fields names', async () => {
    const msg = await read({ uuid: 'Actor.limited', userId: 'player-id', fields: 'name,system,system.attributes.hp,items,items.name' });

    expect(msg.error).toBeUndefined();
    expect(msg.data).toEqual({ uuid: 'Actor.limited', name: 'Hero' });
  });

  test('a user with LIMITED permission who names only hidden fields gets only the uuid', async () => {
    const msg = await read({ uuid: 'Actor.limited', userId: 'player-id', fields: 'system.details.biography,items' });

    expect(msg.data).toEqual({ uuid: 'Actor.limited' });
  });

  test('a user with no permission gets the permission error, with or without fields', async () => {
    const plain = await read({ uuid: 'Actor.closed', userId: 'player-id' });
    const withFields = await read({ uuid: 'Actor.closed', userId: 'player-id', fields: 'name,_id,uuid' });

    expect(plain.error).toMatch(/does not have permission to view this entity/);
    expect(withFields).toEqual(plain);
  });

  test('a player does not get a hidden token of a scene that fields names', async () => {
    const msg = await read({ uuid: 'Scene.s1', userId: 'player-id', fields: 'tokens,tokens.name' });

    expect(msg.data).toEqual({ _id: 's1', tokens: [{ _id: 'shown', name: 'token shown', x: 1 }] });
  });

  test('a player gets the token ids of the visible tokens only', async () => {
    const msg = await read({ uuid: 'Scene.s1', userId: 'player-id', fields: 'tokens.name' });

    expect(msg.data).toEqual({ _id: 's1', tokens: [{ _id: 'shown', name: 'token shown' }] });
  });

  test.each([
    'name',
    'system',
    'items.name,items.system.quantity',
    'name,type,img,system.attributes.hp.value,items',
    '__proto__,constructor,ownership,flags',
  ])('the data of a player with fields=%s is a part of the data with no fields', async fields => {
    for (const uuid of ['Actor.open', 'Actor.limited', 'Scene.s1']) {
      const full = await read({ uuid, userId: 'player-id' });
      const part = await read({ uuid, userId: 'player-id', fields });

      expect(part.error).toBeUndefined();
      expect(isSubset(part.data, full.data)).toBe(true);
    }
  });

  test('the document is serialized one time, thus the selection does not read it again', async () => {
    await read({ uuid: 'Actor.open', userId: 'player-id', fields: 'name,system,items.name' });

    expect(docs['Actor.open'].toObject).toHaveBeenCalledTimes(1);
  });
});

describe('fields with selected', () => {
  function control(...uuids: string[]) {
    (global as any).canvas = { tokens: { controlled: uuids.map(uuid => ({ actor: docs[uuid] })) } };
  }

  test('the selection applies to each document, and the number of documents does not change', async () => {
    control('Actor.open', 'Actor.limited');

    const full = await read({ selected: true, actor: true });
    const part = await read({ selected: true, actor: true, fields: 'name' });

    expect(full.data).toHaveLength(2);
    expect(part.data).toEqual([{ _id: 'open', name: 'Hero' }, { _id: 'limited', name: 'Hero' }]);
  });

  test('a player gets the same documents with and without fields', async () => {
    control('Actor.open', 'Actor.closed', 'Actor.limited');

    const full = await read({ selected: true, actor: true, userId: 'player-id' });
    const part = await read({ selected: true, actor: true, userId: 'player-id', fields: 'name,system.attributes.hp,items' });

    expect(full.data).toHaveLength(2);
    expect(part.data).toHaveLength(2);
    expect(part.data[0]).toEqual({
      _id: 'open',
      name: 'Hero',
      system: { attributes: { hp: { value: 7, max: 12 } } },
      items: SOURCE.items,
    });
    expect(part.data[1]).toEqual({ uuid: 'Actor.limited', name: 'Hero' });
    expect(isSubset(part.data, full.data)).toBe(true);
  });

  test('a selection with no visible document stays not found', async () => {
    control('Actor.closed');

    const msg = await read({ selected: true, actor: true, userId: 'player-id', fields: 'name' });

    expect(msg.error).toBe('Entity not found');
  });
});

describe('fields with the canvas rule', () => {
  // The player has OBSERVER permission on each token. Only the canvas rule hides the token `assassin`.
  function sceneToken(id: string) {
    const doc = docs['Scene.s1'].tokens.get(id);
    doc.name = `token ${id}`;
    doc.toObject = jest.fn(() => ({ _id: id, name: `token ${id}`, x: 1, secret: 'plan' }));
    docs[doc.uuid] = doc;
    return doc;
  }

  function tokenActor(token: any) {
    const doc = actor(`actor-of-${token.id}`, { 'player-id': OBSERVER });
    doc.parent = token;
    docs[doc.uuid] = doc;
    return doc;
  }

  test('the fixture: only the canvas rule hides the token from the player', async () => {
    const hidden = sceneToken('assassin');

    expect(hidden.testUserPermission({ id: 'player-id' }, OBSERVER)).toBe(true);
    expect((await read({ uuid: hidden.uuid, fields: 'name' })).data).toEqual({ _id: 'assassin', name: 'token assassin' });
    expect((await read({ uuid: sceneToken('shown').uuid, userId: 'player-id', fields: 'name' })).data)
      .toEqual({ _id: 'shown', name: 'token shown' });
  });

  test('a single read of a token that the canvas rule hides stays not found with fields', async () => {
    const hidden = sceneToken('assassin');

    const plain = await read({ uuid: hidden.uuid, userId: 'player-id' });
    const withFields = await read({ uuid: hidden.uuid, userId: 'player-id', fields: 'name,secret,_id,uuid' });

    expect(plain.error).toBe('Entity not found');
    expect(plain.data).toBeNull();
    expect(withFields).toEqual(plain);
    expect(hidden.toObject).not.toHaveBeenCalled();
  });

  test('a single read of the actor of a hidden token stays not found with fields', async () => {
    const hiddenActor = tokenActor(sceneToken('assassin'));

    const plain = await read({ uuid: hiddenActor.uuid, userId: 'player-id' });
    const withFields = await read({ uuid: hiddenActor.uuid, userId: 'player-id', fields: 'name,system' });

    expect(plain.error).toBe('Entity not found');
    expect(withFields).toEqual(plain);
    expect(hiddenActor.toObject).not.toHaveBeenCalled();
  });

  test('selected with fields gives only the tokens that the canvas rule shows', async () => {
    const shown = sceneToken('shown');
    const hidden = sceneToken('assassin');
    (global as any).canvas = { tokens: { controlled: [{ document: hidden }, { document: shown }] } };

    const gm = await read({ selected: true, fields: 'name' });
    const full = await read({ selected: true, userId: 'player-id' });
    const part = await read({ selected: true, userId: 'player-id', fields: 'name,secret' });

    expect(gm.data).toEqual([{ _id: 'assassin', name: 'token assassin' }, { _id: 'shown', name: 'token shown' }]);
    expect(full.data).toHaveLength(1);
    expect(part.data).toEqual([{ _id: 'shown', name: 'token shown', secret: 'plan' }]);
    expect(JSON.stringify(part.data)).not.toContain('assassin');
  });

  test('selected with actor and fields does not give the actor of a hidden token', async () => {
    const shownActor = tokenActor(sceneToken('shown'));
    const hiddenActor = tokenActor(sceneToken('assassin'));
    (global as any).canvas = { tokens: { controlled: [{ actor: hiddenActor }, { actor: shownActor }] } };

    const part = await read({ selected: true, actor: true, userId: 'player-id', fields: 'name' });

    expect(part.data).toEqual([{ _id: 'actor-of-shown', name: 'Hero' }]);
    expect(hiddenActor.toObject).not.toHaveBeenCalled();
  });

  test('selected with fields and only hidden tokens stays not found', async () => {
    (global as any).canvas = { tokens: { controlled: [{ document: sceneToken('assassin') }] } };

    const msg = await read({ selected: true, userId: 'player-id', fields: 'name' });

    expect(msg.error).toBe('Entity not found');
    expect(msg.data).toBeNull();
  });
});
