/**
 * dnd5e router: permission gating on get-actor-details / modify-currency /
 * prepare-spell, and the configurable-initiative fallback in stats.
 */
import {
  getHandler,
  makeSocket,
  permFor,
  setupFoundryGlobals,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

// The stub marks its output, so a full serialization is recognizable.
jest.mock('../src/ts/utils/serialization', () => ({
  deepSerializeEntity: jest.fn((entity: any) => ({ ...entity, _serialized: true })),
}));

setupFoundryGlobals({
  game: { settings: { get: jest.fn().mockReturnValue(30), set: jest.fn() } },
  globals: {
    ui: { notifications: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } },
    ChatMessage: {
      create: jest.fn(),
      getSpeaker: jest.fn((opts: any) => ({ actor: opts?.actor?.id ?? null, alias: opts?.actor?.name })),
    },
    CONFIG: { statusEffects: [] },
  },
});

// Require this after the globals exist: dnd5e registers its routes inside
// Hooks.once('init').
/* eslint-disable @typescript-eslint/no-var-requires */
const { router: dnd5eRouter } = require('../src/ts/network/routers/dnd5e');
/* eslint-enable @typescript-eslint/no-var-requires */

function makeActor(overrides: any = {}) {
  return {
    uuid: 'Actor.abc',
    name: 'Hero',
    img: 'hero.png',
    documentName: 'Actor',
    system: {
      resources: { primary: { value: 3, max: 3 } },
      currency: { gp: 10 },
      spells: {},
    },
    items: {
      filter: (fn: any) => [].filter(fn),
      find: (fn: any) => [].find(fn),
    },
    effects: { find: () => undefined },
    statuses: [],
    update: jest.fn().mockResolvedValue({}),
    // The GM owns everything. The player owns nothing by default.
    testUserPermission: permFor({ 'gm-id': 3 }),
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});


describe('get-actor-details permission redaction', () => {
  const handler = getHandler(dnd5eRouter, 'get-actor-details');

  test('a LIMITED user receives only the redacted payload', async () => {
    const actor = makeActor({ testUserPermission: permFor({ 'gm-id': 3, 'player-id': 1 }) });
    (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'r1', userId: 'player-id', actorUuid: 'Actor.abc', details: ['resources', 'stats'] },
      { socketManager }
    );

    const msg = last();
    expect(msg.error).toBeUndefined();
    expect(msg.data.limited).toBe(true);
    expect(msg.data.name).toBe('Hero');
    expect(msg.data.resources).toBeUndefined();
    expect(msg.data.stats).toBeUndefined();
    expect(msg.data._serialized).toBeUndefined();
  });

  test('a user with no permission gets the reply for an actor that does not exist', async () => {
    const actor = makeActor();
    (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'r2', userId: 'player-id', actorUuid: 'Actor.abc', details: ['resources'] },
      { socketManager }
    );

    expect(last().error).toBe('Actor not found with UUID: Actor.abc');
    expect(last().data).toBeUndefined();
  });

  test('get-concentration gives a user with no permission no actor name', async () => {
    (global as any).fromUuid = jest.fn().mockResolvedValue(makeActor());
    const { socketManager, last } = makeSocket();

    await getHandler(dnd5eRouter, 'get-concentration')(
      { requestId: 'r5', userId: 'player-id', actorUuid: 'Actor.abc' }, { socketManager });

    expect(last().error).toBe('Actor not found: Actor.abc');
  });

  test('an OBSERVER user gets the full requested details', async () => {
    const actor = makeActor({ testUserPermission: permFor({ 'gm-id': 3, 'player-id': 2 }) });
    (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'r3', userId: 'player-id', actorUuid: 'Actor.abc', details: ['resources'] },
      { socketManager }
    );

    const msg = last();
    expect(msg.error).toBeUndefined();
    expect(msg.data.resources).toEqual(actor.system.resources);
    expect(msg.data.limited).toBeUndefined();
  });

  test('a request with no userId gets the full details', async () => {
    const actor = makeActor();
    (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
    const { socketManager, last } = makeSocket();

    await handler({ requestId: 'r4', actorUuid: 'Actor.abc', details: ['resources'] }, { socketManager });

    expect(last().data.resources).toEqual(actor.system.resources);
  });
});

describe('modify-currency write gating', () => {
  const handler = getHandler(dnd5eRouter, 'modify-currency');

  test('a non-owner is rejected and nothing is updated', async () => {
    const actor = makeActor();
    (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'r1', userId: 'player-id', uuid: 'Actor.abc', currency: 'gp', amount: 5 },
      { socketManager }
    );

    expect(last().error).toContain('does not have permission');
    expect(actor.update).not.toHaveBeenCalled();
  });

  test('an owner can modify the currency', async () => {
    const actor = makeActor({ testUserPermission: permFor({ 'gm-id': 3, 'player-id': 3 }) });
    (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'r2', userId: 'player-id', uuid: 'Actor.abc', currency: 'gp', amount: 5 },
      { socketManager }
    );

    expect(last().error).toBeUndefined();
    expect(actor.update).toHaveBeenCalledWith({ 'system.currency.gp': 15 });
  });

  test('a request with no userId updates the currency', async () => {
    const actor = makeActor();
    (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
    const { socketManager, last } = makeSocket();

    await handler({ requestId: 'r3', uuid: 'Actor.abc', currency: 'gp', amount: -3 }, { socketManager });

    expect(last().error).toBeUndefined();
    expect(actor.update).toHaveBeenCalledWith({ 'system.currency.gp': 7 });
  });
});

describe('prepare-spell write gating', () => {
  const handler = getHandler(dnd5eRouter, 'prepare-spell');

  function makeSpellActor(perms: Record<string, number>) {
    const spell = {
      type: 'spell',
      name: 'Fireball',
      uuid: 'Actor.abc.Item.spell1',
      update: jest.fn().mockResolvedValue({}),
    };
    const actor = makeActor({
      testUserPermission: permFor(perms),
      items: { find: (fn: any) => [spell].find(fn), filter: (fn: any) => [spell].filter(fn) },
    });
    return { actor, spell };
  }

  test('a non-owner is rejected and the spell is not updated', async () => {
    const { actor, spell } = makeSpellActor({ 'gm-id': 3 });
    (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'r1', userId: 'player-id', uuid: 'Actor.abc', spellName: 'Fireball', prepared: true },
      { socketManager }
    );

    expect(last().error).toContain('does not have permission');
    expect(spell.update).not.toHaveBeenCalled();
  });

  test('an owner can prepare the spell', async () => {
    const { actor, spell } = makeSpellActor({ 'gm-id': 3, 'player-id': 3 });
    (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'r2', userId: 'player-id', uuid: 'Actor.abc', spellName: 'Fireball', prepared: true },
      { socketManager }
    );

    expect(last().error).toBeUndefined();
    expect(spell.update).toHaveBeenCalledWith({ 'system.preparation.prepared': true });
  });
});

describe('dnd5e initBonus fallback uses the configured initiative ability', () => {
  const handler = getHandler(dnd5eRouter, 'get-actor-details');

  function makeStatsActor() {
    return {
      uuid: 'Actor.abc',
      name: 'Hero',
      img: 'hero.png',
      documentName: 'Actor',
      system: {
        attributes: {
          prof: 2,
          ac: { value: 15 },
          hp: { value: 10, max: 10 },
          movement: { walk: 30 },
          exhaustion: 0,
          inspiration: false,
          init: {}, // no init.total -> forces the ability-mod fallback
          death: {},
          encumbrance: {},
        },
        abilities: { dex: { mod: 4 }, wis: { mod: 3 } },
        currency: {},
      },
      items: { filter: (fn: any) => [].filter(fn), find: (fn: any) => [].find(fn) },
      testUserPermission: permFor({ 'gm-id': 3 }),
    };
  }

  test('uses CONFIG.DND5E.defaultAbilities.initiative when init.total is absent', async () => {
    (global as any).CONFIG.DND5E = { defaultAbilities: { initiative: 'wis' } };
    (global as any).fromUuid = jest.fn().mockResolvedValue(makeStatsActor());
    const { socketManager, last } = makeSocket();

    await handler({ requestId: 'r1', actorUuid: 'Actor.abc', details: ['stats'] }, { socketManager });

    expect(last().error).toBeUndefined();
    expect(last().data.stats.initBonus).toBe(3); // wis mod, not dex
  });

  test('falls back to dex when CONFIG.DND5E is unavailable', async () => {
    delete (global as any).CONFIG.DND5E;
    (global as any).fromUuid = jest.fn().mockResolvedValue(makeStatsActor());
    const { socketManager, last } = makeSocket();

    await handler({ requestId: 'r2', actorUuid: 'Actor.abc', details: ['stats'] }, { socketManager });

    expect(last().data.stats.initBonus).toBe(4); // dex mod
  });
});

describe('dnd5e stats traits and senses', () => {
  const handler = getHandler(dnd5eRouter, 'get-actor-details');

  function makeTraitActor(system: any = {}) {
    return {
      uuid: 'Actor.abc',
      name: 'Hero',
      img: 'hero.png',
      documentName: 'Actor',
      system: {
        attributes: {
          prof: 2,
          ac: { value: 15 },
          hp: { value: 10, max: 10 },
          movement: { walk: 30 },
          init: { total: 2 },
          death: {},
          encumbrance: {},
          senses: { darkvision: 60, units: 'ft', special: 'sees in the dark' },
        },
        traits: {
          // A prepared actor holds these as Sets, not arrays.
          languages: { value: new Set(['common', 'elvish']), custom: 'Netheril; Thieves Cant' },
          dr: { value: new Set(['cold']), custom: '' },
          di: { value: new Set(), custom: '' },
          dv: { value: new Set(), custom: '' },
          ci: { value: new Set(['charmed']), custom: '' },
          armorProf: { value: new Set(['lgt']), custom: '' },
          weaponProf: { value: new Set(['dagger']), custom: '' },
        },
        tools: { herb: { value: 1 }, music: { value: 1 } },
        currency: {},
        ...system,
      },
      items: { filter: (fn: any) => [].filter(fn), find: (fn: any) => [].find(fn) },
      testUserPermission: permFor({ 'gm-id': 3 }),
    };
  }

  async function statsFor(actor: any) {
    (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
    const { socketManager, last } = makeSocket();
    await handler({ requestId: 'r1', actorUuid: 'Actor.abc', details: ['stats'] }, { socketManager });
    expect(last().error).toBeUndefined();
    return last().data.stats;
  }

  test('a Set survives as an array and the custom free text joins the list', async () => {
    const stats = await statsFor(makeTraitActor());

    // A Set would serialize to {}, so the array form is what makes this usable.
    expect(JSON.parse(JSON.stringify(stats)).languages)
      .toEqual(['common', 'elvish', 'Netheril', 'Thieves Cant']);
    expect(stats.damageResistances).toEqual(['cold']);
    expect(stats.conditionImmunities).toEqual(['charmed']);
    expect(stats.armorProficiencies).toEqual(['lgt']);
    expect(stats.weaponProficiencies).toEqual(['dagger']);
  });

  test('dnd5e resolves keys to labels when it offers a resolver', async () => {
    (global as any).dnd5e = {
      documents: { Trait: { keyLabel: (key: string, cfg: any) => `${cfg.trait}:${key}` } },
    };
    try {
      const stats = await statsFor(makeTraitActor());
      expect(stats.languages).toEqual(['languages:common', 'languages:elvish', 'Netheril', 'Thieves Cant']);
      expect(stats.toolProficiencies).toEqual(['tool:herb', 'tool:music']);
    } finally {
      delete (global as any).dnd5e;
    }
  });

  test('tool proficiencies come from system.tools, and from traits.toolProf before dnd5e 3', async () => {
    const modern = await statsFor(makeTraitActor());
    expect(modern.toolProficiencies).toEqual(['herb', 'music']);

    const legacy = await statsFor(makeTraitActor({
      tools: {},
      traits: { toolProf: { value: new Set(['thief']), custom: '' } },
    }));
    expect(legacy.toolProficiencies).toEqual(['thief']);
  });

  test('an empty or absent trait gives an empty array, never undefined', async () => {
    const stats = await statsFor(makeTraitActor({ traits: {}, tools: {} }));

    for (const key of ['languages', 'damageResistances', 'damageImmunities', 'damageVulnerabilities',
      'conditionImmunities', 'armorProficiencies', 'weaponProficiencies', 'toolProficiencies']) {
      expect(stats[key]).toEqual([]);
    }
  });

  test('senses carry their units, and an unset sense reads as 0', async () => {
    const stats = await statsFor(makeTraitActor());
    expect(stats.senses).toEqual({
      darkvision: 60, blindsight: 0, tremorsense: 0, truesight: 0,
      units: 'ft', special: 'sees in the dark',
    });
  });

  test('an actor with no senses set still reports units', async () => {
    const actor = makeTraitActor();
    actor.system.attributes.senses = { darkvision: null, units: null };
    const stats = await statsFor(actor);
    expect(stats.senses).toEqual({
      darkvision: 0, blindsight: 0, tremorsense: 0, truesight: 0, units: 'ft', special: '',
    });
  });
});

describe('dnd5e stats spell DC', () => {
  const handler = getHandler(dnd5eRouter, 'get-actor-details');

  function makeCasterActor(attributes: any = {}, abilities: any = {}) {
    return {
      uuid: 'Actor.abc',
      name: 'Hero',
      img: 'hero.png',
      documentName: 'Actor',
      system: {
        attributes: {
          prof: 3,
          ac: { value: 15 },
          hp: { value: 10, max: 10 },
          movement: { walk: 30 },
          init: { total: 2 },
          death: {},
          encumbrance: {},
          senses: {},
          spellcasting: 'wis',
          spell: { dc: 15 },
          ...attributes,
        },
        abilities: { wis: { mod: 4, dc: 15 }, ...abilities },
        traits: {},
        tools: {},
        currency: {},
      },
      items: { filter: (fn: any) => [].filter(fn), find: (fn: any) => [].find(fn) },
      testUserPermission: permFor({ 'gm-id': 3 }),
    };
  }

  async function statsFor(actor: any) {
    (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
    const { socketManager, last } = makeSocket();
    await handler({ requestId: 'r1', actorUuid: 'Actor.abc', details: ['stats'] }, { socketManager });
    expect(last().error).toBeUndefined();
    return last().data.stats;
  }

  test('a caster reports the ability key and the DC dnd5e derived', async () => {
    const stats = await statsFor(makeCasterActor());
    expect(stats.spellcastingAbility).toBe('wis');
    expect(stats.spellDc).toBe(15);
  });

  test('dnd5e 3 keeps the DC under the flat spelldc key', async () => {
    const stats = await statsFor(makeCasterActor({ spell: undefined, spelldc: 14 }));
    expect(stats.spellDc).toBe(14);
  });

  test('the ability entry supplies the DC when no attribute does', async () => {
    const stats = await statsFor(makeCasterActor({ spell: undefined }));
    expect(stats.spellDc).toBe(15); // abilities.wis.dc
  });

  test('the sum runs only when the system derives nothing', async () => {
    const stats = await statsFor(makeCasterActor({ spell: undefined }, { wis: { mod: 4 } }));
    expect(stats.spellDc).toBe(15); // 8 + prof 3 + mod 4
  });

  test('a non-caster reports neither key, never a DC that looks real', async () => {
    // dnd5e still derives 8 + prof into attributes.spell.dc for a non-caster.
    const stats = await statsFor(makeCasterActor({ spellcasting: '', spell: { dc: 11 } }));

    expect(stats.spellcastingAbility).toBeUndefined();
    expect(stats.spellDc).toBeUndefined();
    expect(Object.keys(stats)).not.toContain('spellDc');
    // The key must be absent on the wire as well.
    expect(JSON.parse(JSON.stringify(stats)).spellDc).toBeUndefined();
  });
});

describe('use-* refuses an item that is not on the named actor', () => {
  const handler = getHandler(dnd5eRouter, 'use-ability');

  function makeOwnedItem(parent: any, uuid: string) {
    return {
      name: 'Second Wind',
      uuid,
      parent,
      system: { uses: { value: 1, max: 1 }, activities: new Map() },
      use: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    };
  }

  function run(docs: Record<string, any>, abilityUuid: string) {
    (global as any).fromUuid = jest.fn(async (uuid: string) => docs[uuid] ?? null);
    const { socketManager, last } = makeSocket();
    return handler(
      { requestId: 'r1', actorUuid: 'Actor.abc', abilityUuid, _scopes: ['dnd5e:write'] },
      { socketManager }
    ).then(() => last());
  }

  test('an item of another actor is refused, and its uses do not change', async () => {
    const actorA = makeActor();
    const actorB = makeActor({ uuid: 'Actor.other', name: 'Villain' });
    const item = makeOwnedItem(actorB, 'Actor.other.Item.i1');

    const msg = await run({ 'Actor.abc': actorA, 'Actor.other.Item.i1': item }, item.uuid);

    expect(msg.error).toBe('Ability not found on actor Hero');
    expect(msg.error).not.toContain('Villain');
    expect(item.use).not.toHaveBeenCalled();
    expect(item.update).not.toHaveBeenCalled();
    expect(actorB.update).not.toHaveBeenCalled();
  });

  test('a world item is refused', async () => {
    const item = makeOwnedItem(null, 'Item.w1');

    const msg = await run({ 'Actor.abc': makeActor(), 'Item.w1': item }, item.uuid);

    expect(msg.error).toBe('Ability not found on actor Hero');
    expect(item.use).not.toHaveBeenCalled();
  });

  test('an item on the named actor is used', async () => {
    const actor = makeActor();
    const item = makeOwnedItem(actor, 'Actor.abc.Item.i1');

    const msg = await run({ 'Actor.abc': actor, 'Actor.abc.Item.i1': item }, item.uuid);

    expect(msg.error).toBeUndefined();
    expect(item.use).toHaveBeenCalled();
  });

  test('a token actor matches its item by UUID, not by reference', async () => {
    const tokenActor = makeActor({ uuid: 'Scene.s1.Token.t1.Actor.abc' });
    const item = makeOwnedItem({ uuid: 'Scene.s1.Token.t1.Actor.abc' }, 'Scene.s1.Token.t1.Actor.abc.Item.i1');
    (global as any).fromUuid = jest.fn(async (uuid: string) =>
      uuid === tokenActor.uuid ? tokenActor : uuid === item.uuid ? item : null
    );
    const { socketManager, last } = makeSocket();

    await handler(
      { requestId: 'r1', actorUuid: tokenActor.uuid, abilityUuid: item.uuid, _scopes: ['dnd5e:write'] },
      { socketManager }
    );

    expect(last().error).toBeUndefined();
    expect(item.use).toHaveBeenCalled();
  });
});

describe('dnd5e roll routes post a chat card by default', () => {
  test('skill-check with no createChatMessage asks for the chat card', async () => {
    const rollSkill = jest.fn(async () => ({ total: 12, formula: '1d20+2', result: '10 + 2' }));
    (global as any).fromUuid = jest.fn(async () => makeActor({ rollSkill }));
    const socket = makeSocket();

    await getHandler(dnd5eRouter, 'skill-check')({ requestId: 'k1', actorUuid: 'Actor.abc', skill: 'ath' }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(rollSkill).toHaveBeenCalledWith('ath', expect.objectContaining({ chatMessage: true }));
  });

  test('skill-check with createChatMessage false skips the chat card', async () => {
    const rollSkill = jest.fn(async () => ({ total: 12 }));
    (global as any).fromUuid = jest.fn(async () => makeActor({ rollSkill }));

    await getHandler(dnd5eRouter, 'skill-check')(
      { requestId: 'k2', actorUuid: 'Actor.abc', skill: 'ath', createChatMessage: false }, makeSocket());

    expect(rollSkill).toHaveBeenCalledWith('ath', expect.objectContaining({ chatMessage: false }));
  });
});

describe('death-save above 0 HP', () => {
  test('returns an error, not a success with no roll', async () => {
    const rollDeathSave = jest.fn(async () => undefined);
    (global as any).fromUuid = jest.fn(async () =>
      makeActor({ rollDeathSave, system: { attributes: { hp: { value: 7 }, death: { success: 0, failure: 0 } } } }));
    const socket = makeSocket();

    await getHandler(dnd5eRouter, 'death-save')({ requestId: 'd1', actorUuid: 'Actor.abc' }, socket);

    expect(socket.last().error).toBe('Hero has more than 0 HP, so it makes no death save');
    expect(socket.last().data).toBeUndefined();
  });
});

describe('attune-item selects the schema by the item data', () => {
  function makeItemActor(system: any) {
    const item = {
      id: 'item1',
      name: 'Cloak',
      uuid: 'Actor.abc.Item.item1',
      system,
      update: jest.fn().mockResolvedValue({}),
    };
    const actor = makeActor({
      items: { get: (id: string) => (id === item.id ? item : undefined), find: (fn: any) => [item].find(fn) },
    });
    (global as any).fromUuid = jest.fn(async () => actor);
    return item;
  }
  const attune = async (attuned: boolean) => {
    const socket = makeSocket();
    await getHandler(dnd5eRouter, 'attune-item')(
      { requestId: 'a1', actorUuid: 'Actor.abc', itemUuid: 'Actor.abc.Item.item1', attuned }, socket);
    return socket.last();
  };

  // The default mock is Foundry v12: the version must not select the schema.
  test('a boolean attuned field (dnd5e 3.2 and later) gets the boolean', async () => {
    const item = makeItemActor({ attunement: 'required', attuned: false });
    expect((await attune(true)).data.attuned).toBe(true);
    expect(item.update.mock.calls).toEqual([[{ 'system.attuned': true }]]);

    item.update.mockClear();
    item.system.attuned = true;
    await attune(false);
    expect(item.update.mock.calls).toEqual([[{ 'system.attuned': false }]]);
  });

  test('a numeric attunement field (dnd5e 3.1 and earlier) gets the number', async () => {
    const item = makeItemActor({ attunement: 1 });
    await attune(true);
    expect(item.update.mock.calls).toEqual([[{ 'system.attunement': 2 }]]);

    item.update.mockClear();
    item.system.attunement = 2;
    await attune(false);
    expect(item.update.mock.calls).toEqual([[{ 'system.attunement': 1 }]]);
  });
});
