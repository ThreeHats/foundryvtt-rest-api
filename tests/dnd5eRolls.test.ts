/**
 * dnd5e check routes (skill-check, ability-check, ability-save, death-save,
 * concentration-save): the call form for each dnd5e version, and the gates.
 */
import { getHandler, makeSocket, permFor, setupFoundryGlobals, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());
jest.mock('../src/ts/utils/serialization', () => ({
  deepSerializeEntity: jest.fn((entity: any) => ({ ...entity, _serialized: true })),
}));

const game = setupFoundryGlobals({
  globals: {
    ui: { notifications: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } },
    ChatMessage: { create: jest.fn(), getSpeaker: jest.fn(() => ({})) },
    CONFIG: { statusEffects: [] },
  },
});

/* eslint-disable @typescript-eslint/no-var-requires */
const { router } = require('../src/ts/network/routers/dnd5e');
/* eslint-enable @typescript-eslint/no-var-requires */

const liveRoll = { total: 14, formula: '1d20', result: '14', dice: [], isCritical: false, isFumble: false };

function setVersions(foundry: string, dnd5e: string) {
  game.version = foundry;
  game.system = { id: 'dnd5e', version: dnd5e };
}

function makeActor(overrides: any = {}) {
  return {
    uuid: 'Actor.abc',
    name: 'Hero',
    documentName: 'Actor',
    system: { attributes: { hp: { value: 0 }, death: { success: 1, failure: 0 } } },
    items: { filter: () => [], find: () => undefined },
    effects: { find: () => undefined },
    update: jest.fn(),
    testUserPermission: permFor({ 'gm-id': 3 }),
    ...overrides,
  };
}

async function run(action: string, actor: any, data: any = {}) {
  (global as any).fromUuid = jest.fn(async () => actor);
  const socket = makeSocket();
  await getHandler(router, action)({ requestId: 'r1', actorUuid: 'Actor.abc', ...data }, socket);
  return socket.last();
}

beforeEach(() => jest.clearAllMocks());

describe('the dnd5e version selects the call form, not the Foundry version', () => {
  /** rollDeathSave of dnd5e 4.1 to 4.4: no `legacy: false` means the old form and one roll. */
  function deathSave44() {
    return jest.fn(async (config: any = {}) => (config.legacy !== false ? liveRoll : [liveRoll]));
  }

  test('dnd5e 4.4 on Foundry v13: death-save sends legacy false and reads the array', async () => {
    setVersions('13.345', '4.4.4');
    const rollDeathSave = deathSave44();

    const res = await run('death-save', makeActor({ rollDeathSave }), { advantage: true });

    expect(res.error).toBeUndefined();
    expect(res.data.total).toBe(14);
    expect(rollDeathSave).toHaveBeenCalledWith(
      { legacy: false, advantage: true, rolls: [{ options: { advantage: true } }] },
      { configure: false },
      { create: true }
    );
  });

  test('dnd5e 4.4 on Foundry v13: advantage and bonus go into the config, not into the dialog', async () => {
    setVersions('13.345', '4.4.4');
    const rollSkill = jest.fn(async () => [liveRoll]);

    const res = await run('skill-check', makeActor({ rollSkill }), { skill: 'ath', advantage: true, bonus: '1d4' });

    expect(res.data.total).toBe(14);
    expect(rollSkill).toHaveBeenCalledWith(
      { skill: 'ath', advantage: true, rolls: [{ parts: ['1d4'], options: { advantage: true } }] },
      { configure: false },
      { create: true }
    );
  });

  test('dnd5e 4.4 on Foundry v13: disadvantage on ability-save and concentration-save', async () => {
    setVersions('13.345', '4.4.4');
    const rollSavingThrow = jest.fn(async () => [liveRoll]);
    const effect = { id: 'e1', statuses: new Set(['concentrating']) };
    const actor = makeActor({ rollSavingThrow, effects: { find: (fn: any) => [effect].find(fn) } });

    await run('ability-save', actor, { ability: 'dex', disadvantage: true, createChatMessage: false });
    await run('concentration-save', actor, { damage: 4, disadvantage: true });

    expect(rollSavingThrow.mock.calls).toEqual([
      [{ ability: 'dex', disadvantage: true, rolls: [{ options: { disadvantage: true } }] }, { configure: false }, { create: false }],
      [{ ability: 'con', disadvantage: true, rolls: [{ options: { disadvantage: true } }] }, { configure: false }, { create: true }],
    ]);
  });

  test('dnd5e 4.3 on Foundry v12 uses the config form too', async () => {
    setVersions('12.331', '4.3.8');
    const rollAbilityCheck = jest.fn(async () => [liveRoll]);
    const rollAbilityTest = jest.fn();

    const res = await run('ability-check', makeActor({ rollAbilityCheck, rollAbilityTest }), { ability: 'str' });

    expect(res.data.total).toBe(14);
    expect(rollAbilityCheck).toHaveBeenCalledWith({ ability: 'str' }, { configure: false }, { create: true });
    expect(rollAbilityTest).not.toHaveBeenCalled();
  });

  test('dnd5e 4.0 keeps the (id, options) form and its one roll', async () => {
    setVersions('12.331', '4.0.4');
    const rollAbilitySave = jest.fn(async () => liveRoll);
    const rollDeathSave = jest.fn(async () => liveRoll);
    const actor = makeActor({ rollAbilitySave, rollDeathSave });

    const save = await run('ability-save', actor, { ability: 'wis', advantage: true, bonus: '2' });
    const death = await run('death-save', actor);

    expect(save.data.total).toBe(14);
    expect(rollAbilitySave).toHaveBeenCalledWith('wis', { fastForward: true, advantage: true, parts: ['2'], chatMessage: true });
    expect(death.data.total).toBe(14);
    expect(rollDeathSave).toHaveBeenCalledWith({ fastForward: true, chatMessage: true });
  });

  test('dnd5e 5 gets the config with no legacy key and no roll options', async () => {
    setVersions('13.345', '5.0.4');
    const rollDeathSave = jest.fn(async () => [liveRoll]);
    const rollSkill = jest.fn(async () => [liveRoll]);
    const actor = makeActor({ rollDeathSave, rollSkill });

    await run('death-save', actor, { advantage: true });
    await run('skill-check', actor, { skill: 'ste', advantage: true, bonus: '1' });

    expect(rollDeathSave).toHaveBeenCalledWith({ advantage: true }, { configure: false }, { create: true });
    expect(rollSkill).toHaveBeenCalledWith(
      { skill: 'ste', advantage: true, rolls: [{ parts: ['1'] }] }, { configure: false }, { create: true });
  });
});

describe('a claimed player needs OWNER to roll for an actor', () => {
  beforeEach(() => setVersions('13.345', '5.0.4'));

  const routes: [string, string, any][] = [
    ['skill-check', 'rollSkill', { skill: 'ste' }],
    ['ability-check', 'rollAbilityCheck', { ability: 'str' }],
    ['ability-save', 'rollSavingThrow', { ability: 'str' }],
  ];

  test.each(routes)('%s refuses LIMITED and OBSERVER, and makes no roll', async (action, method, data) => {
    for (const level of [1, 2]) {
      const roll = jest.fn(async () => [liveRoll]);
      const actor = makeActor({ [method]: roll, testUserPermission: permFor({ 'gm-id': 3, 'player-id': level }) });

      const res = await run(action, actor, { ...data, userId: 'player-id' });

      expect(res.error).toBe("User 'PlayerOne' does not have permission to roll for 'Hero'");
      expect(res.data).toBeUndefined();
      expect(roll).not.toHaveBeenCalled();
    }
  });

  test.each(routes)('%s rolls for an OWNER and for a request with no user', async (action, method, data) => {
    const roll = jest.fn(async () => [liveRoll]);
    const actor = makeActor({ [method]: roll, testUserPermission: permFor({ 'gm-id': 3, 'player-id': 3 }) });

    expect((await run(action, actor, { ...data, userId: 'player-id' })).data.total).toBe(14);
    expect((await run(action, actor, data)).data.total).toBe(14);
    expect(roll).toHaveBeenCalledTimes(2);
  });
});

describe('a roll that did not occur is an error, not a success', () => {
  beforeEach(() => setVersions('13.345', '5.0.4'));

  // dnd5e returns null when a preRoll hook returns false.
  test.each([
    ['skill-check', 'rollSkill', { skill: 'ath' }, 'Hero made no skill check roll'],
    ['ability-check', 'rollAbilityCheck', { ability: 'str' }, 'Hero made no ability check roll'],
    ['ability-save', 'rollSavingThrow', { ability: 'str' }, 'Hero made no saving throw roll'],
  ])('%s with a cancelled roll', async (action, method, data, text) => {
    const res = await run(action, makeActor({ [method]: jest.fn(async () => null) }), data);

    expect(res.error).toBe(text);
    expect(res.data).toBeUndefined();
  });

  test('skill-check with an entry that is not a live roll', async () => {
    const rollSkill = jest.fn(async () => [JSON.stringify(liveRoll)]);

    const res = await run('skill-check', makeActor({ rollSkill }), { skill: 'ath' });

    expect(res.error).toBe('Hero made no skill check roll');
  });

  test('concentration-save keeps the effect when the save was not rolled', async () => {
    const effect = { id: 'e1', statuses: new Set(['concentrating']) };
    const deleteEmbeddedDocuments = jest.fn();
    const actor = makeActor({
      rollSavingThrow: jest.fn(async () => null),
      effects: { find: (fn: any) => [effect].find(fn) },
      deleteEmbeddedDocuments,
    });

    const res = await run('concentration-save', actor, { damage: 4 });

    expect(res.error).toBe('Hero made no concentration save roll');
    expect(deleteEmbeddedDocuments).not.toHaveBeenCalled();
  });

  test('concentration-save still removes the effect on a failed save', async () => {
    const effect = { id: 'e1', statuses: new Set(['concentrating']) };
    const deleteEmbeddedDocuments = jest.fn();
    const actor = makeActor({
      rollSavingThrow: jest.fn(async () => [{ ...liveRoll, total: 3 }]),
      effects: { find: (fn: any) => [effect].find(fn) },
      deleteEmbeddedDocuments,
    });

    const res = await run('concentration-save', actor, { damage: 4 });

    expect(res.data.maintained).toBe(false);
    expect(deleteEmbeddedDocuments).toHaveBeenCalledWith('ActiveEffect', ['e1']);
  });
});

describe('a Token uuid as actorUuid', () => {
  beforeEach(() => setVersions('13.345', '5.0.4'));

  test('the check routes roll for the actor of the token', async () => {
    const rollSkill = jest.fn(async () => [liveRoll]);
    const actor = makeActor({ uuid: 'Scene.s1.Token.t1.Actor.abc', rollSkill });
    const token = { documentName: 'Token', uuid: 'Scene.s1.Token.t1', actor };

    const res = await run('skill-check', token, { actorUuid: 'Scene.s1.Token.t1', skill: 'ath' });

    expect(res.error).toBeUndefined();
    expect(res.data).toMatchObject({ actorUuid: 'Scene.s1.Token.t1.Actor.abc', total: 14 });
    expect(rollSkill).toHaveBeenCalled();
  });

  test('use-* by name finds the item on the actor of the token', async () => {
    const item = { name: 'Second Wind', type: 'feat', use: jest.fn(async () => ({})), system: { activities: new Map() } };
    const actor = makeActor({ items: { find: (fn: any) => [item].find(fn) } });
    const token = { documentName: 'Token', uuid: 'Scene.s1.Token.t1', actor };

    const res = await run('use-ability', token, { actorUuid: 'Scene.s1.Token.t1', abilityName: 'second wind' });

    expect(res.error).toBeUndefined();
    expect(item.use).toHaveBeenCalled();
  });

  test('a token with no actor reads as no actor', async () => {
    const res = await run('death-save', { documentName: 'Token', actor: null }, { actorUuid: 'Scene.s1.Token.t1' });

    expect(res.error).toBe('Actor not found with UUID: Scene.s1.Token.t1');
  });

  test('the uuid of an Item reads as no actor', async () => {
    const item = { documentName: 'Item', name: 'Sword', system: {} };

    const res = await run('death-save', item, { actorUuid: 'Actor.a1.Item.i1' });

    expect(res.error).toBe('Actor not found with UUID: Actor.a1.Item.i1');
  });
});

describe('death-save for an actor that is stable or dead', () => {
  test.each([[{ success: 3, failure: 0 }], [{ success: 1, failure: 3 }]])('%j gives the cause', async (death) => {
    setVersions('13.345', '5.0.4');
    const actor = makeActor({
      rollDeathSave: jest.fn(async () => null),
      system: { attributes: { hp: { value: 0 }, death } },
    });

    const res = await run('death-save', actor);

    expect(res.error).toBe('Hero has 3 death save successes or failures, so it makes no death save');
  });
});

describe('get-actor-details conditions', () => {
  test('CONFIG.statusEffects as an object with id keys gives the names', async () => {
    const saved = (global as any).CONFIG.statusEffects;
    (global as any).CONFIG.statusEffects = { prone: { id: 'prone', name: 'Prone' } };
    try {
      const res = await run('get-actor-details', makeActor({ statuses: new Set(['prone', 'homebrew']) }), { details: ['conditions'] });

      expect(res.error).toBeUndefined();
      expect(res.data.conditions).toEqual([{ id: 'prone', name: 'Prone' }, { id: 'homebrew', name: 'homebrew' }]);
    } finally {
      (global as any).CONFIG.statusEffects = saved;
    }
  });
});
