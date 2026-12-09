/** entity router: the write rules of remove, give, update and delete. */
import {
  getHandler,
  makeSocket,
  permFor,
  setupFoundryGlobals,
  loggerMock,
  OWNER,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

jest.mock('../src/ts/utils/serialization', () => ({
  deepSerializeEntity: jest.fn((entity: any) => ({ ...entity })),
}));

jest.mock('../src/ts/utils/searchIndex', () => ({
  searchIndex: { isReady: true, build: jest.fn(), search: jest.fn() },
}));

setupFoundryGlobals({
  game: {
    settings: { get: jest.fn().mockReturnValue(true), set: jest.fn() },
    collections: { get: jest.fn() },
    scenes: { active: null },
  },
  globals: {
    ui: { notifications: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } },
    CONFIG: { statusEffects: [] },
    getDocumentClass: jest.fn(),
  },
});

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: entityRouter } = require('../src/ts/network/routers/entity');
/* eslint-enable @typescript-eslint/no-var-requires */

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.settings.get = jest.fn().mockReturnValue(true);
});

/** An actor with one stack of 5 arrows. */
function actorWithArrows(actorId = 'a1') {
  const actor: any = { documentName: 'Actor', id: actorId, uuid: `Actor.${actorId}`, name: 'Hero' };
  const item: any = {
    documentName: 'Item',
    id: 'i1',
    uuid: `Actor.${actorId}.Item.i1`,
    name: 'Arrow',
    type: 'consumable',
    parent: actor,
    system: { quantity: 5 },
    toObject: () => ({ _id: 'i1', name: 'Arrow', type: 'consumable', system: { quantity: 5 } }),
    update: jest.fn().mockResolvedValue({}),
    delete: jest.fn().mockResolvedValue({}),
  };
  actor.items = Object.assign([item], { get: (id: string) => (id === 'i1' ? item : undefined) });
  return { actor, item };
}

describe('remove checks the quantity', () => {
  const remove = getHandler(entityRouter, 'remove');
  let item: any;

  beforeEach(() => {
    const world = actorWithArrows();
    item = world.item;
    (global as any).fromUuid = jest.fn(async (uuid: string) => (uuid === 'Actor.a1' ? world.actor : null));
  });

  const request = (quantity?: any) => ({
    requestId: 'r1', actorUuid: 'Actor.a1', itemUuid: 'Actor.a1.Item.i1', quantity,
  });

  test.each([-3, 0.5, 'two', '2', NaN, true])('refuses the quantity %p', async (quantity) => {
    const socket = makeSocket();

    await remove(request(quantity), socket);

    expect(socket.last().success).toBe(false);
    expect(socket.last().error).toBe('quantity must be a whole number that is not negative. 0 removes the whole stack.');
    expect(item.update).not.toHaveBeenCalled();
    expect(item.delete).not.toHaveBeenCalled();
  });

  test('the quantity 0 removes the whole stack', async () => {
    const socket = makeSocket();

    await remove(request(0), socket);

    expect(socket.last()).toMatchObject({ success: true, quantity: 0 });
    expect(item.delete).toHaveBeenCalledTimes(1);
    expect(item.update).not.toHaveBeenCalled();
  });

  test('a whole number below the stack reduces the stack', async () => {
    const socket = makeSocket();

    await remove(request(2), socket);

    expect(socket.last().success).toBe(true);
    expect(item.update).toHaveBeenCalledWith({ 'system.quantity': 3 });
  });

  test.each([undefined, null])('the quantity %p removes the whole stack', async (quantity) => {
    const socket = makeSocket();

    await remove(request(quantity), socket);

    expect(socket.last().success).toBe(true);
    expect(item.delete).toHaveBeenCalled();
  });
});

describe('a player-bound update and delete use the Foundry rule canUserModify', () => {
  const update = getHandler(entityRouter, 'update');
  const remove = getHandler(entityRouter, 'delete');
  let actor: any;

  function useActor(canUserModify?: any) {
    actor = {
      documentName: 'Actor',
      uuid: 'Actor.a1',
      name: 'Hero',
      update: jest.fn().mockResolvedValue({}),
      delete: jest.fn().mockResolvedValue({}),
      toObject: () => ({ _id: 'a1', name: 'Hero' }),
      testUserPermission: permFor({ 'player-id': OWNER, 'gm-id': OWNER }),
      ...(canUserModify ? { canUserModify } : {}),
    };
    (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
  }

  /** The v13 Actor rule: an owner can update, and only an Assistant GM can delete. */
  const ownerUpdatesOnly = () => jest.fn((_user: any, action: string) => action === 'update');
  /** The v13 Actor rule for the wildcard image of the prototype token. */
  const noRandomImg = () =>
    jest.fn((_user: any, _action: string, changes: any) => changes?.prototypeToken?.randomImg !== true);

  test('an owner cannot delete a document that Foundry does not let the owner delete', async () => {
    useActor(ownerUpdatesOnly());
    const socket = makeSocket();

    await remove({ requestId: 'm1', uuid: 'Actor.a1', userId: 'player-id', _scopes: ['entity:write'] }, socket);

    expect(socket.last().error).toMatch(/does not have permission to delete/);
    expect(actor.delete).not.toHaveBeenCalled();
    expect(actor.canUserModify).toHaveBeenCalledWith(expect.objectContaining({ id: 'player-id' }), 'delete', {});
  });

  test('the same owner can update, and the rule gets the data of the update', async () => {
    useActor(ownerUpdatesOnly());
    const socket = makeSocket();
    const data = { name: 'New' };

    await update({ requestId: 'm2', uuid: 'Actor.a1', userId: 'player-id', data, _scopes: ['entity:write'] }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(actor.update).toHaveBeenCalledWith(data);
    expect(actor.canUserModify).toHaveBeenCalledWith(expect.objectContaining({ id: 'player-id' }), 'update', data);
  });

  test('a field rule of Foundry refuses the update of an owner', async () => {
    useActor(noRandomImg());
    const socket = makeSocket();

    await update({
      requestId: 'm3', uuid: 'Actor.a1', userId: 'player-id',
      data: { prototypeToken: { randomImg: true } }, _scopes: ['entity:write'],
    }, socket);

    expect(socket.last().error).toMatch(/does not have permission to update/);
    expect(actor.update).not.toHaveBeenCalled();
  });

  test('the rule gets dotted keys as nested data', async () => {
    useActor(noRandomImg());
    (global as any).foundry.utils.expandObject = (flat: Record<string, any>) => {
      const nested: any = {};
      for (const [key, value] of Object.entries(flat)) {
        const parts = key.split('.');
        let node = nested;
        for (const part of parts.slice(0, -1)) node = node[part] ??= {};
        node[parts[parts.length - 1]] = value;
      }
      return nested;
    };
    const socket = makeSocket();

    await update({
      requestId: 'm4', uuid: 'Actor.a1', userId: 'player-id',
      data: { 'prototypeToken.randomImg': true }, _scopes: ['entity:write'],
    }, socket);
    delete (global as any).foundry.utils.expandObject;

    expect(socket.last().error).toMatch(/does not have permission to update/);
    expect(actor.update).not.toHaveBeenCalled();
  });

  test('a rule that throws refuses the write', async () => {
    useActor(jest.fn(() => { throw new Error('no metadata'); }));
    const socket = makeSocket();

    await remove({ requestId: 'm5', uuid: 'Actor.a1', userId: 'player-id', _scopes: ['entity:write'] }, socket);

    expect(socket.last().error).toMatch(/does not have permission to delete/);
    expect(actor.delete).not.toHaveBeenCalled();
  });

  test('a document with no canUserModify keeps the OWNER test', async () => {
    useActor();
    const socket = makeSocket();

    await remove({ requestId: 'm6', uuid: 'Actor.a1', userId: 'player-id', _scopes: ['entity:write'] }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(actor.delete).toHaveBeenCalled();
  });

  test('a GM user and a request with no user do not use the rule', async () => {
    useActor(jest.fn(() => false));

    const gmSocket = makeSocket();
    await remove({ requestId: 'm7', uuid: 'Actor.a1', userId: 'gm-id', _scopes: ['entity:write'] }, gmSocket);
    const keySocket = makeSocket();
    await remove({ requestId: 'm8', uuid: 'Actor.a1', _scopes: ['entity:write'] }, keySocket);

    expect(gmSocket.last().error).toBeUndefined();
    expect(keySocket.last().error).toBeUndefined();
    expect(actor.delete).toHaveBeenCalledTimes(2);
    expect(actor.canUserModify).not.toHaveBeenCalled();
  });
});

describe('the author of a ChatMessage is a GM-only key', () => {
  const update = getHandler(entityRouter, 'update');
  let message: any;

  function useDocument(documentName: string) {
    message = {
      documentName,
      uuid: `${documentName}.m1`,
      update: jest.fn().mockResolvedValue({}),
      toObject: () => ({ _id: 'm1', author: 'player-id' }),
      // Foundry gives the author OWNER on the message.
      testUserPermission: permFor({ 'player-id': OWNER, 'gm-id': OWNER }),
    };
    (global as any).fromUuid = jest.fn().mockResolvedValue(message);
  }

  const send = async (data: any, who: Record<string, any> = { userId: 'player-id' }) => {
    const socket = makeSocket();
    await update({ requestId: 'c1', uuid: message.uuid, data, _scopes: ['entity:write'], ...who }, socket);
    return socket.last();
  };

  test.each([
    ['author', { author: 'gm-id' }],
    ['the v12 name user', { user: 'gm-id' }],
    ['a replace prefix on author', { '==author': 'gm-id' }],
  ])('a player cannot change %s of the own message', async (_label, data) => {
    useDocument('ChatMessage');

    const msg = await send(data);

    expect(msg.error).toMatch(/must be a GM to update the key/);
    expect(message.update).not.toHaveBeenCalled();
  });

  test.each([
    ['author', { author: 'player-id', content: 'edited' }],
    ['the name user', { user: 'player-id', content: 'edited' }],
  ])('a player can send %s with the value that the message has', async (_label, data) => {
    useDocument('ChatMessage');

    const msg = await send(data);

    expect(msg.error).toBeUndefined();
    expect(message.update).toHaveBeenCalledWith(data);
  });

  test.each([
    ['a different author after the same user', { user: 'player-id', author: 'gm-id' }],
    ['a dotted key', { 'author.id': 'player-id' }],
    ['an object with the same id', { author: { _id: 'player-id' } }],
  ])('a player cannot send %s', async (_label, data) => {
    useDocument('ChatMessage');

    const msg = await send(data);

    expect(msg.error).toMatch(/must be a GM to update the key/);
    expect(message.update).not.toHaveBeenCalled();
  });

  test('a player can change the content of the own message', async () => {
    useDocument('ChatMessage');

    const msg = await send({ content: 'edited' });

    expect(msg.error).toBeUndefined();
    expect(message.update).toHaveBeenCalledWith({ content: 'edited' });
  });

  test.each([['a GM user', { userId: 'gm-id' }], ['a request with no user', {}]])(
    '%s can change the author', async (_label, who) => {
      useDocument('ChatMessage');

      const msg = await send({ author: 'gm-id' }, who);

      expect(msg.error).toBeUndefined();
      expect(message.update).toHaveBeenCalled();
    });

  test('the key is not refused on a different class', async () => {
    useDocument('JournalEntry');

    const msg = await send({ author: 'x' });

    expect(msg.error).toBeUndefined();
  });

  // Foundry v13 and v14: the author field of these classes has `gmOnly: true`.
  describe('a class whose schema marks the author as GM only', () => {
    const gmOnlyAuthor = { fields: { author: { gmOnly: true }, text: { gmOnly: false } } };

    test.each(['Drawing', 'MeasuredTemplate', 'Note'])('a player cannot change the author of the own %s', async (name) => {
      useDocument(name);
      message.schema = gmOnlyAuthor;

      const msg = await send({ author: 'gm-id' });

      expect(msg.error).toBe(`User 'PlayerOne' must be a GM to update the key 'author'. This key of a ${name} is GM only.`);
      expect(message.update).not.toHaveBeenCalled();
    });

    // Foundry v12 and v13 move the key `user` of a MeasuredTemplate to `author`.
    test.each([['with the mark of v13', gmOnlyAuthor], ['with no mark, as v12', { fields: { author: {} } }]])(
      'a player cannot change the author of the own MeasuredTemplate with the key user, %s', async (_label, schema) => {
        useDocument('MeasuredTemplate');
        message.schema = schema;

        const refused = await send({ user: 'gm-id' });
        const prefixed = await send({ '==user': 'gm-id' });
        const same = await send({ user: 'player-id', distance: 5 });

        expect(refused.error).toBe(`User 'PlayerOne' must be a GM to update the key 'user'. This key of a MeasuredTemplate is GM only.`);
        expect(prefixed.error).toMatch(/must be a GM to update the key '==user'/);
        expect(same.error).toBeUndefined();
        expect(message.update).toHaveBeenCalledTimes(1);
      });

    test('a player can change a different key, and send the author that the document has', async () => {
      useDocument('Drawing');
      message.schema = gmOnlyAuthor;

      const msg = await send({ text: 'x', author: 'player-id' });

      expect(msg.error).toBeUndefined();
      expect(message.update).toHaveBeenCalledWith({ text: 'x', author: 'player-id' });
    });

    test('v14: the author field has no mark, and a player cannot change it', async () => {
      class DocumentAuthorField {}
      (global as any).foundry.data = { fields: { DocumentAuthorField } };
      useDocument('Macro');
      message.schema = { fields: { author: new DocumentAuthorField(), name: {} } };

      const refused = await send({ author: 'gm-id' }, { userId: 'player-id', _scopes: ['entity:write', 'macro:write'] });
      const passed = await send({ name: 'x' }, { userId: 'player-id', _scopes: ['entity:write', 'macro:write'] });
      delete (global as any).foundry.data;

      expect(refused.error).toMatch(/must be a GM to update the key 'author'/);
      expect(passed.error).toBeUndefined();
      expect(message.update).toHaveBeenCalledTimes(1);
    });

    test('a GM user can change the author', async () => {
      useDocument('Drawing');
      message.schema = gmOnlyAuthor;

      const msg = await send({ author: 'gm-id' }, { userId: 'gm-id' });

      expect(msg.error).toBeUndefined();
      expect(message.update).toHaveBeenCalled();
    });
  });
});

describe('give needs an item of the source actor itself', () => {
  const give = getHandler(entityRouter, 'give');

  test('a token actor as the source does not give an item of its base actor', async () => {
    const base: any = { documentName: 'Actor', id: 'a1', uuid: 'Actor.a1', items: [], testUserPermission: permFor({}) };
    // An unlinked token actor has the id of its base actor.
    const synthetic: any = {
      documentName: 'Actor', id: 'a1', uuid: 'Scene.s1.Token.t1.Actor.a1', items: [],
      testUserPermission: permFor({ 'player-id': OWNER }),
    };
    const target: any = {
      documentName: 'Actor', id: 't1', uuid: 'Actor.t1', items: [],
      testUserPermission: permFor({ 'player-id': OWNER }),
      createEmbeddedDocuments: jest.fn(async () => [{ id: 'new-1' }]),
    };
    const baseItem: any = {
      documentName: 'Item', id: 'i1', uuid: 'Actor.a1.Item.i1', name: 'Sword', type: 'weapon',
      parent: base, system: { quantity: 1 },
      toObject: () => ({ _id: 'i1', name: 'Sword', type: 'weapon', system: { quantity: 1 } }),
      update: jest.fn(), delete: jest.fn().mockResolvedValue({}),
    };
    base.items.push(baseItem);
    const docs: Record<string, any> = {
      'Actor.a1': base, 'Scene.s1.Token.t1.Actor.a1': synthetic, 'Actor.t1': target, 'Actor.a1.Item.i1': baseItem,
    };
    (global as any).fromUuid = jest.fn(async (uuid: string) => docs[uuid] ?? null);
    const socket = makeSocket();

    await give({
      requestId: 'g1', userId: 'player-id',
      fromUuid: 'Scene.s1.Token.t1.Actor.a1', toUuid: 'Actor.t1', itemUuid: 'Actor.a1.Item.i1',
    }, socket);

    expect(socket.last().error).toMatch(/does not belong to source actor/);
    expect(target.createEmbeddedDocuments).not.toHaveBeenCalled();
    expect(baseItem.delete).not.toHaveBeenCalled();
  });
});

describe('remove needs an item of the named actor', () => {
  const remove = getHandler(entityRouter, 'remove');
  let item: any;

  beforeEach(() => {
    const world = actorWithArrows();
    item = world.item;
    (global as any).fromUuid = jest.fn(async (uuid: string) => (uuid === 'Actor.a1' ? world.actor : null));
  });

  test('an itemUuid of a different actor does not remove the item with the same id', async () => {
    const socket = makeSocket();

    await remove({ requestId: 'u1', actorUuid: 'Actor.a1', itemUuid: 'Actor.OTHER.Item.i1' }, socket);

    expect(socket.last().error).toBe('Item not found: Actor.OTHER.Item.i1');
    expect(item.delete).not.toHaveBeenCalled();
  });

  test.each(['Actor.a1.Item.i1', 'i1'])('the itemUuid %s removes the item', async (itemUuid) => {
    const socket = makeSocket();

    await remove({ requestId: 'u2', actorUuid: 'Actor.a1', itemUuid }, socket);

    expect(socket.last().success).toBe(true);
    expect(socket.last().itemUuid).toBe('Actor.a1.Item.i1');
    expect(item.delete).toHaveBeenCalled();
  });
});

describe('update and delete with no target', () => {
  test.each(['update', 'delete'])('%s with selected and no token names no uuid', async (action) => {
    (global as any).canvas = { tokens: { controlled: [] } };
    const socket = makeSocket();

    await getHandler(entityRouter, action)({ requestId: 'n1', selected: true, data: {}, _scopes: [] }, socket);
    delete (global as any).canvas;

    expect(socket.last().error).toBe('No selected token found');
  });

  test.each(['update', 'delete'])('%s with an unknown uuid names the uuid', async (action) => {
    (global as any).fromUuid = jest.fn().mockResolvedValue(null);
    const socket = makeSocket();

    await getHandler(entityRouter, action)({ requestId: 'n2', uuid: 'Actor.gone', data: {}, _scopes: [] }, socket);

    expect(socket.last().error).toBe('Entity not found: Actor.gone');
  });
});

describe('a throw that is not an Error', () => {
  test.each(['update', 'delete', 'increase', 'remove'])('%s still sends the error key', async (action) => {
    const item: any = {
      documentName: 'Item', id: 'i1', uuid: 'Actor.a1.Item.i1', name: 'Arrow', type: 'consumable',
      toObject: () => ({ _id: 'i1', name: 'Arrow', type: 'consumable', system: {} }),
      delete: jest.fn().mockRejectedValue('a string, not an Error'),
    };
    const actor: any = {
      documentName: 'Actor', uuid: 'Actor.a1', name: 'Hero', system: { hp: 1 },
      update: jest.fn().mockRejectedValue('a string, not an Error'),
      delete: jest.fn().mockRejectedValue('a string, not an Error'),
      toObject: () => ({}),
      items: Object.assign([item], { get: () => item }),
    };
    (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
    const socket = makeSocket();

    await getHandler(entityRouter, action)({
      requestId: 'e1', uuid: 'Actor.a1', actorUuid: 'Actor.a1', itemUuid: 'i1',
      data: { name: 'x' }, attribute: 'system.hp', amount: 1, _scopes: [],
    }, socket);

    // JSON drops an undefined value, and the relay sets status 400 only when the key is present.
    expect(JSON.parse(JSON.stringify(socket.last())).error).toBe('a string, not an Error');
  });
});

describe('update and delete of the selected tokens', () => {
  afterEach(() => {
    delete (global as any).canvas;
  });

  test.each(['update', 'delete'])('%s skips a selected token that has no actor', async (action) => {
    const actor: any = {
      documentName: 'Actor', uuid: 'Actor.a1', name: 'Hero',
      update: jest.fn().mockResolvedValue({}),
      delete: jest.fn().mockResolvedValue({}),
      toObject: () => ({ _id: 'a1' }),
      testUserPermission: permFor({ 'player-id': OWNER }),
    };
    (global as any).canvas = { tokens: { controlled: [{ actor: null, document: {} }, { actor, document: {} }] } };
    (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
    const socket = makeSocket();

    await getHandler(entityRouter, action)({
      requestId: 's1', selected: true, actor: true, userId: 'player-id', data: { name: 'x' }, _scopes: ['entity:write'],
    }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(actor[action]).toHaveBeenCalledTimes(1);
  });
});

describe('increase and decrease refuse the GM-only keys of update for a player', () => {
  let actor: any;

  beforeEach(() => {
    actor = {
      documentName: 'Actor', uuid: 'Actor.a1', name: 'Hero',
      _stats: { modifiedTime: 100 },
      system: { hp: 5 },
      update: jest.fn().mockResolvedValue({}),
      testUserPermission: permFor({ 'player-id': OWNER, 'gm-id': OWNER }),
    };
    (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
  });

  const send = async (action: string, attribute: string, who: Record<string, any>) => {
    const socket = makeSocket();
    await getHandler(entityRouter, action)(
      { requestId: 'k1', uuid: 'Actor.a1', attribute, amount: 1, _scopes: ['entity:write'], ...who }, socket);
    return socket.last();
  };

  test.each(['increase', 'decrease'])('a player cannot %s a _stats value', async (action) => {
    const msg = await send(action, '_stats.modifiedTime', { userId: 'player-id' });

    expect(msg.error).toMatch(/must be a GM/);
    expect(actor.update).not.toHaveBeenCalled();
  });

  test('a player can increase an ordinary attribute', async () => {
    const msg = await send('increase', 'system.hp', { userId: 'player-id' });

    expect(msg.error).toBeUndefined();
    expect(actor.update).toHaveBeenCalledWith({ 'system.hp': 6 });
  });

  test.each([['a GM user', { userId: 'gm-id' }], ['a request with no user', {}]])(
    '%s can increase a _stats value', async (_label, who) => {
      const msg = await send('increase', '_stats.modifiedTime', who);

      expect(msg.error).toBeUndefined();
      expect(actor.update).toHaveBeenCalledWith({ '_stats.modifiedTime': 101 });
    });
});

describe('create uses the Foundry name of the create permission', () => {
  const create = getHandler(entityRouter, 'create');
  const usersGet = (global as any).game.users.get;

  afterEach(() => {
    (global as any).game.users.get = usersGet;
  });

  async function createAs(entityType: string, granted: string[]) {
    const documentCreate = jest.fn(async () => ({ uuid: `${entityType}.new`, toObject: () => ({}) }));
    (global as any).getDocumentClass = jest.fn().mockReturnValue({ create: documentCreate });
    const player = { id: 'player-id', name: 'PlayerOne', isGM: false, can: (name: string) => granted.includes(name) };
    (global as any).game.users.get = jest.fn((id: string) => (id === 'player-id' ? player : undefined));
    const socket = makeSocket();

    await create({ requestId: 'c1', entityType, userId: 'player-id', data: { name: 'New' }, _scopes: ['entity:write'] }, socket);

    return { msg: socket.last(), documentCreate };
  }

  test.each([
    ['JournalEntry', 'JOURNAL_CREATE'],
    ['MeasuredTemplate', 'TEMPLATE_CREATE'],
    ['Actor', 'ACTOR_CREATE'],
  ])('a player creates a %s with the permission %s', async (entityType, permission) => {
    const { msg, documentCreate } = await createAs(entityType, [permission]);

    expect(msg.error).toBeUndefined();
    expect(documentCreate).toHaveBeenCalled();
  });

  test('a player with no create permission is refused', async () => {
    const { msg, documentCreate } = await createAs('JournalEntry', ['ACTOR_CREATE']);

    expect(msg.error).toMatch(/does not have permission to create JournalEntry documents/);
    expect(documentCreate).not.toHaveBeenCalled();
  });
});
