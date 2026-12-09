/** Initiative endpoints on the encounter router: update-initiative, reroll-initiative. */
import {
  gmUser,
  getHandler,
  makeSocket,
  permFor,
  setupFoundryGlobals,
  expectRoutes,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: encounterRouter } = require('../src/ts/network/routers/encounter');
/* eslint-enable @typescript-eslint/no-var-requires */

function makeCombat() {
  const combatant: any = {
    id: 'c1',
    name: 'Goblin',
    initiative: 10,
    actor: { uuid: 'Actor.a1', testUserPermission: permFor({ 'gm-id': 3 }) },
    update: jest.fn().mockImplementation(async (d: any) => { combatant.initiative = d.initiative; }),
  };
  const combat: any = {
    id: 'combat-1',
    combatants: { get: jest.fn((id: string) => (id === 'c1' ? combatant : undefined)) },
    rollInitiative: jest.fn().mockImplementation(async () => { combatant.initiative = 17; }),
  };
  return { combat, combatant };
}

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.user = { ...gmUser };
});

test('registers initiative routes', () => {
  expectRoutes(encounterRouter, ['update-initiative', 'reroll-initiative']);
});

test('update-initiative sets the combatant initiative', async () => {
  const { combat, combatant } = makeCombat();
  (global as any).game.combats = { get: jest.fn().mockReturnValue(combat) };
  const socket = makeSocket();

  await getHandler(encounterRouter, 'update-initiative')({
    requestId: 'req-i1', encounterId: 'combat-1', combatantId: 'c1', initiative: 15,
  }, socket);

  expect(combatant.update).toHaveBeenCalledWith({ initiative: 15 });
  expect(socket.last()).toMatchObject({
    type: 'update-initiative-result',
    encounterId: 'combat-1',
    combatant: { id: 'c1', initiative: 15 },
  });
});

test('update-initiative falls back to the active encounter', async () => {
  const { combat, combatant } = makeCombat();
  (global as any).game.combat = combat;
  (global as any).game.combats = { get: jest.fn() };
  const socket = makeSocket();

  await getHandler(encounterRouter, 'update-initiative')({
    requestId: 'req-i2', combatantId: 'c1', initiative: 3,
  }, socket);

  expect(combatant.update).toHaveBeenCalledWith({ initiative: 3 });
  delete (global as any).game.combat;
});

test('update-initiative rejects missing combatant or initiative', async () => {
  const { combat } = makeCombat();
  (global as any).game.combats = { get: jest.fn().mockReturnValue(combat) };
  const socket = makeSocket();

  await getHandler(encounterRouter, 'update-initiative')({
    requestId: 'req-i3', encounterId: 'combat-1', combatantId: 'nope', initiative: 5,
  }, socket);
  expect(socket.last().error).toMatch(/not found/i);

  await getHandler(encounterRouter, 'update-initiative')({
    requestId: 'req-i4', encounterId: 'combat-1', combatantId: 'c1',
  }, socket);
  expect(socket.last().error).toMatch(/initiative/i);
});

test.each([[''], ['  '], [true], [[]], [Infinity], ['abc'], [{}]])(
  'update-initiative refuses %p as the initiative',
  async (value) => {
    const { combat, combatant } = makeCombat();
    (global as any).game.combats = { get: jest.fn().mockReturnValue(combat) };
    const socket = makeSocket();

    await getHandler(encounterRouter, 'update-initiative')({
      requestId: 'req-i8', encounterId: 'combat-1', combatantId: 'c1', initiative: value,
    }, socket);

    expect(socket.last().error).toBe("'initiative' must be a number");
    expect(combatant.update).not.toHaveBeenCalled();
  }
);

test.each([['12.5', 12.5], ['-3', -3], [0, 0]])(
  'update-initiative accepts %p as the initiative',
  async (value, expected) => {
    const { combat, combatant } = makeCombat();
    (global as any).game.combats = { get: jest.fn().mockReturnValue(combat) };
    const socket = makeSocket();

    await getHandler(encounterRouter, 'update-initiative')({
      requestId: 'req-i9', encounterId: 'combat-1', combatantId: 'c1', initiative: value,
    }, socket);

    expect(combatant.update).toHaveBeenCalledWith({ initiative: expected });
  }
);

test('update-initiative denies non-owners when userId is claimed', async () => {
  const { combat, combatant } = makeCombat();
  (global as any).game.combats = { get: jest.fn().mockReturnValue(combat) };
  const socket = makeSocket();

  await getHandler(encounterRouter, 'update-initiative')({
    requestId: 'req-i5', encounterId: 'combat-1', combatantId: 'c1', initiative: 1, userId: 'player-id',
  }, socket);

  expect(socket.last().error).toMatch(/permission/i);
  expect(combatant.update).not.toHaveBeenCalled();
});

test('reroll-initiative rolls for the single combatant', async () => {
  const { combat } = makeCombat();
  (global as any).game.combats = { get: jest.fn().mockReturnValue(combat) };
  const socket = makeSocket();

  await getHandler(encounterRouter, 'reroll-initiative')({
    requestId: 'req-i6', encounterId: 'combat-1', combatantId: 'c1',
  }, socket);

  expect(combat.rollInitiative).toHaveBeenCalledWith(['c1']);
  expect(socket.last()).toMatchObject({
    type: 'reroll-initiative-result',
    combatant: { id: 'c1', initiative: 17 },
  });
});

test('reroll-initiative denies non-owners when userId is claimed', async () => {
  const { combat } = makeCombat();
  (global as any).game.combats = { get: jest.fn().mockReturnValue(combat) };
  const socket = makeSocket();

  await getHandler(encounterRouter, 'reroll-initiative')({
    requestId: 'req-i7', encounterId: 'combat-1', combatantId: 'c1', userId: 'player-id',
  }, socket);

  expect(socket.last().error).toMatch(/permission/i);
  expect(combat.rollInitiative).not.toHaveBeenCalled();
});

test.each(['next-turn', 'next-round', 'last-turn', 'last-round'])(
  '%s sends its error with the result type',
  async (action) => {
    (global as any).game.combat = null;
    const socket = makeSocket();

    await getHandler(encounterRouter, action)({ requestId: 'nav' }, socket);

    expect(socket.last()).toMatchObject({ type: `${action}-result`, error: 'No active encounter' });
  }
);

test('start-encounter deletes the new encounter when a later step fails', async () => {
  const combat: any = {
    id: 'combat-3',
    turns: [],
    createEmbeddedDocuments: jest.fn(async () => undefined),
    rollAll: jest.fn(async () => { throw new Error('dice broke'); }),
    startCombat: jest.fn(),
    activate: jest.fn(),
    delete: jest.fn(async () => undefined),
  };
  (global as any).Combat = { create: jest.fn(async () => combat) };
  (global as any).fromUuid = jest.fn(async () => ({ id: 't1', documentName: 'Token', parent: { id: 's1' } }));
  const socket = makeSocket();

  await getHandler(encounterRouter, 'start-encounter')({
    requestId: 'se2', tokenUuids: ['Scene.s1.Token.t1'], rollAll: true,
  }, socket);

  expect(socket.last().error).toBe('dice broke');
  expect(combat.delete).toHaveBeenCalledTimes(1);
  expect(combat.startCombat).not.toHaveBeenCalled();
});

test('start-encounter reports each UUID that it did not add', async () => {
  const combat: any = {
    id: 'combat-4',
    turns: [],
    createEmbeddedDocuments: jest.fn(async () => undefined),
    startCombat: jest.fn(async () => undefined),
    activate: jest.fn(async () => undefined),
    delete: jest.fn(),
  };
  (global as any).Combat = { create: jest.fn(async () => combat) };
  (global as any).fromUuid = jest.fn(async (uuid: string) => {
    if (uuid === 'Scene.s1.Token.t1') return { id: 't1', documentName: 'Token', parent: { id: 's1' } };
    if (uuid === 'Actor.a1') return { id: 'a1', documentName: 'Actor', parent: null };
    if (uuid === 'Actor.a1.Item.i1') return { id: 'i1', documentName: 'Item', parent: { id: 'a1' } };
    return null;
  });
  const socket = makeSocket();

  await getHandler(encounterRouter, 'start-encounter')({
    requestId: 'se3', tokenUuids: ['Scene.s1.Token.t1', 'Actor.a1', 'Actor.a1.Item.i1', 'Scene.s1.Token.gone'],
  }, socket);

  expect(socket.last().error).toBeUndefined();
  expect(combat.createEmbeddedDocuments).toHaveBeenCalledWith('Combatant', [{ tokenId: 't1', sceneId: 's1' }]);
  expect(socket.last().failed).toEqual([
    { uuid: 'Actor.a1', reason: 'Entity must be a Token' },
    { uuid: 'Actor.a1.Item.i1', reason: 'Entity must be a Token' },
    { uuid: 'Scene.s1.Token.gone', reason: 'Entity not found' },
  ]);
  expect(combat.delete).not.toHaveBeenCalled();
});

test('start-encounter adds combatants and rolls before it starts the combat', async () => {
  const order: string[] = [];
  const combat: any = {
    id: 'combat-2',
    name: 'Fight',
    round: 1,
    turn: 0,
    turns: [],
    createEmbeddedDocuments: jest.fn(async () => { order.push('add'); }),
    rollAll: jest.fn(async () => { order.push('roll'); }),
    startCombat: jest.fn(async () => { order.push('start'); }),
    activate: jest.fn(async () => { order.push('activate'); }),
  };
  (global as any).Combat = { create: jest.fn(async () => combat) };
  (global as any).fromUuid = jest.fn(async () => ({ id: 't1', documentName: 'Token', parent: { id: 's1' } }));
  const socket = makeSocket();

  await getHandler(encounterRouter, 'start-encounter')({
    requestId: 'se1', tokenUuids: ['Scene.s1.Token.t1'], rollAll: true,
  }, socket);

  expect(socket.last().error).toBeUndefined();
  expect(order).toEqual(['add', 'roll', 'start', 'activate']);
});
