/** A hidden combatant on the encounter routes, for a player-bound request. */
import {
  gmUser,
  playerUser,
  getHandler,
  makeSocket,
  permFor,
  setupFoundryGlobals,
  docCollection,
  setCollection,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: encounterRouter } = require('../src/ts/network/routers/encounter');
/* eslint-enable @typescript-eslint/no-var-requires */

function combatant(id: string, name: string, hidden: boolean, ownerIds: string[]) {
  const levels: Record<string, number> = { [gmUser.id]: 3 };
  for (const owner of ownerIds) levels[owner] = 3;
  const self: any = {
    id,
    name,
    hidden,
    initiative: 10,
    defeated: false,
    isDefeated: false,
    img: null,
    uuid: `Combat.c1.Combatant.${id}`,
    token: { uuid: `Scene.s1.Token.${id}` },
    actor: { name: `${name} (actor)`, uuid: `Actor.${id}`, testUserPermission: permFor(levels) },
  };
  self.update = jest.fn(async (d: any) => { self.initiative = d.initiative; });
  return self;
}

/** Initiative order: Secret Boss (hidden), Goblin, Hero (owned by the player). */
function makeCombat(turn = 0) {
  const boss = combatant('c2', 'Secret Boss', true, []);
  const goblin = combatant('c1', 'Goblin', false, []);
  const hero = combatant('c3', 'Hero', false, [playerUser.id]);
  const turns = [boss, goblin, hero];
  const combat: any = {
    id: 'combat-1',
    name: 'Fight',
    round: 1,
    turn,
    started: true,
    turns,
    combatant: turns[turn],
    combatants: docCollection(turns),
    rollAll: jest.fn(async () => undefined),
    rollInitiative: jest.fn(async () => undefined),
    createEmbeddedDocuments: jest.fn(async (_type: string, rows: any[]) =>
      rows.map((row: any) => ({ id: `new-${row.tokenId}` }))),
  };
  return { combat, boss, goblin, hero };
}

function useCombat(combat: any) {
  setCollection('combats', [combat]);
  (global as any).game.combat = combat;
}

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.users = docCollection([gmUser, playerUser]);
});

describe('encounters with a hidden active combatant', () => {
  test('a player gets no ID and no turn for the hidden active combatant', async () => {
    useCombat(makeCombat(0).combat);
    const socket = makeSocket();
    await getHandler(encounterRouter, 'encounters')({ requestId: 'r', userId: playerUser.id }, socket);

    const enc = socket.last().encounters[0];
    expect(enc.combatants.map((c: any) => c.id)).toEqual(['c1', 'c3']);
    expect(enc.currentCombatantId).toBeNull();
    expect(enc.turn).toBeNull();
  });

  test('turn is the position in the list that the player gets', async () => {
    useCombat(makeCombat(2).combat);
    const socket = makeSocket();
    await getHandler(encounterRouter, 'encounters')({ requestId: 'r', userId: playerUser.id }, socket);

    const enc = socket.last().encounters[0];
    expect(enc.currentCombatantId).toBe('c3');
    expect(enc.turn).toBe(1);
    expect(enc.combatants[enc.turn].id).toBe('c3');
  });

  test('a GM and a request with no user keep the full index', async () => {
    useCombat(makeCombat(0).combat);
    for (const extra of [{ userId: gmUser.id }, {}]) {
      const socket = makeSocket();
      await getHandler(encounterRouter, 'encounters')({ requestId: 'r', ...extra }, socket);
      const enc = socket.last().encounters[0];
      expect(enc.combatants).toHaveLength(3);
      expect(enc.turn).toBe(0);
      expect(enc.currentCombatantId).toBe('c2');
    }
  });
});

describe('initiative routes with a hidden combatant', () => {
  test.each(['update-initiative', 'reroll-initiative'])(
    '%s gives a player the not-found error for a hidden combatant',
    async (action) => {
      const { combat, boss } = makeCombat(0);
      useCombat(combat);
      const hidden = makeSocket();
      await getHandler(encounterRouter, action)(
        { requestId: 'r', userId: playerUser.id, combatantId: 'c2', initiative: 5 }, hidden);
      const absent = makeSocket();
      await getHandler(encounterRouter, action)(
        { requestId: 'r', userId: playerUser.id, combatantId: 'zz', initiative: 5 }, absent);

      expect(hidden.last().error).toBe('Combatant with ID c2 not found in encounter combat-1');
      expect(hidden.last().error).toBe(absent.last().error.replace('zz', 'c2'));
      expect(boss.update).not.toHaveBeenCalled();
      expect(combat.rollInitiative).not.toHaveBeenCalled();
    }
  );

  test('a visible combatant that the player does not own keeps the permission error', async () => {
    const { combat } = makeCombat(0);
    useCombat(combat);
    const socket = makeSocket();
    await getHandler(encounterRouter, 'update-initiative')(
      { requestId: 'r', userId: playerUser.id, combatantId: 'c1', initiative: 5 }, socket);
    expect(socket.last().error).toMatch(/permission/);
  });

  test('a GM-bound request can set the initiative of a hidden combatant', async () => {
    const { combat, boss } = makeCombat(0);
    useCombat(combat);
    const socket = makeSocket();
    await getHandler(encounterRouter, 'update-initiative')(
      { requestId: 'r', userId: gmUser.id, combatantId: 'c2', initiative: 5 }, socket);
    expect(socket.last().error).toBeUndefined();
    expect(boss.update).toHaveBeenCalledWith({ initiative: 5 });
  });
});

describe('add-to-encounter with rollInitiative', () => {
  function ownedToken() {
    return {
      id: 't9',
      documentName: 'Token',
      parent: { id: 's1' },
      testUserPermission: permFor({ [playerUser.id]: 3, [gmUser.id]: 3 }),
    };
  }

  test('a player rolls only for the combatants that the call added', async () => {
    const { combat } = makeCombat(0);
    useCombat(combat);
    (global as any).fromUuid = jest.fn(async () => ownedToken());
    const socket = makeSocket();
    await getHandler(encounterRouter, 'add-to-encounter')(
      { requestId: 'r', userId: playerUser.id, uuids: ['Scene.s1.Token.t9'], rollInitiative: true }, socket);

    expect(socket.last().added).toEqual(['Scene.s1.Token.t9']);
    expect(combat.rollAll).not.toHaveBeenCalled();
    expect(combat.rollInitiative).toHaveBeenCalledWith(['new-t9']);
  });

  test.each([['no user', {}], ['a GM', { userId: gmUser.id }]])(
    'a call with %s rolls for all, and the reply waits for the rolls',
    async (_label, extra) => {
      const { combat } = makeCombat(0);
      useCombat(combat);
      let rolled = false;
      combat.rollAll = jest.fn(() => new Promise<void>(resolve => setTimeout(() => { rolled = true; resolve(); }, 5)));
      (global as any).fromUuid = jest.fn(async () => ownedToken());
      const socket = makeSocket();
      socket.send.mockImplementation(() => { expect(rolled).toBe(true); });
      await getHandler(encounterRouter, 'add-to-encounter')(
        { requestId: 'r', ...extra, uuids: ['Scene.s1.Token.t9'], rollInitiative: true }, socket);

      expect(combat.rollAll).toHaveBeenCalledTimes(1);
      expect(combat.rollInitiative).not.toHaveBeenCalled();
      expect(rolled).toBe(true);
      expect(socket.last().added).toEqual(['Scene.s1.Token.t9']);
    }
  );

  test.each([['no user', {}, 'rollAll'], ['a player', { userId: playerUser.id }, 'rollInitiative']])(
    'a roll that fails for %s still names what the call added',
    async (_label, extra, method) => {
      const { combat } = makeCombat(0);
      useCombat(combat);
      combat[method] = jest.fn(async () => { throw new Error('dice broke'); });
      (global as any).fromUuid = jest.fn(async (uuid: string) => (uuid.endsWith('gone') ? null : ownedToken()));
      const socket = makeSocket();
      await getHandler(encounterRouter, 'add-to-encounter')(
        { requestId: 'r', ...extra, uuids: ['Scene.s1.Token.t9', 'Scene.s1.Token.gone'], rollInitiative: true }, socket);

      expect(socket.send).toHaveBeenCalledTimes(1);
      expect(socket.last()).toEqual({
        type: 'add-to-encounter-result',
        requestId: 'r',
        encounterId: 'combat-1',
        added: ['Scene.s1.Token.t9'],
        failed: [{ uuid: 'Scene.s1.Token.gone', reason: 'Entity not found' }],
        rollError: 'dice broke',
      });
    }
  );

  test('a roll that works gives no rollError field', async () => {
    const { combat } = makeCombat(0);
    useCombat(combat);
    (global as any).fromUuid = jest.fn(async () => ownedToken());
    const socket = makeSocket();
    await getHandler(encounterRouter, 'add-to-encounter')(
      { requestId: 'r', uuids: ['Scene.s1.Token.t9'], rollInitiative: true }, socket);

    expect(socket.last()).not.toHaveProperty('rollError');
    expect(socket.last()).not.toHaveProperty('error');
  });
});
