/**
 * The four use-* dnd5e actions (use-ability/feature/spell/item) must thread
 * advantage, disadvantage and bonus into whatever d20 the used ability rolls,
 * across dnd5e v3 (Foundry v12), v4 (v13) and v5. An attack rolls its d20
 * through the activity. A check rolls it through the Actor
 * (rollAbilityCheck/rollSkill), which the module must trigger itself, because
 * the use() of a check activity only posts a card. The pre-roll injection is
 * gated on the `subject` of the roll, thus two overlapping requests in one
 * client cannot cross-apply the bonus of the other.
 */
import { loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

function setupGlobals() {
  (global as any).Hooks = {
    // Run init at once, so the router registers its routes on require. Every
    // other hook (roll capture, pre-roll injection) is only recorded.
    once: jest.fn((event: string, cb: any) => (event === 'init' || event === 'ready' ? cb() : 1)),
    on: jest.fn(() => 2),
    off: jest.fn(),
    callAll: jest.fn(),
  };
  (global as any).game = {
    system: { id: 'dnd5e', version: '5.0.0' },
    version: '13.345',
    user: { id: 'gm', targets: { forEach: jest.fn() } },
    scenes: { active: null },
    modules: { get: jest.fn(() => undefined) },
  };
  (global as any).ui = { notifications: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } };
  (global as any).canvas = { tokens: null };
  (global as any).CONFIG = { DND5E: { skills: {}, tools: {} } };
  (global as any).ChatMessage = { getSpeaker: jest.fn(() => ({ alias: 'Hero' })) };
  (global as any).fromUuid = jest.fn();
}
setupGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: dnd5eRouter } = require('../src/ts/network/routers/dnd5e');
/* eslint-enable @typescript-eslint/no-var-requires */

function getHandler(actionType: string) {
  const route = dnd5eRouter.routes.find((r: any) => r.actionType === actionType);
  if (!route) throw new Error(`Route not registered: ${actionType}`);
  return route.handler;
}

function onHookCb(event: string) {
  const calls = ((global as any).Hooks.on as jest.Mock).mock.calls;
  return calls.find((c: any[]) => c[0] === event)?.[1];
}
function allOnHookCbs(event: string) {
  const calls = ((global as any).Hooks.on as jest.Mock).mock.calls;
  return calls.filter((c: any[]) => c[0] === event).map((c: any[]) => c[1]);
}

function makeAbility(activity: any | null) {
  return {
    name: 'Test Ability',
    use: jest.fn(async () => ({})),
    system: { activities: activity ? new Map([['a1', activity]]) : new Map() },
  };
}
const makeAttack = () => ({ rollAttack: jest.fn(async () => {}), use: jest.fn(async () => ({})) });

async function runUse(ability: any, data: Record<string, any>, actor: any = { name: 'Hero', documentName: 'Actor' }) {
  actor.uuid = 'Actor.hero';
  ability.parent = actor;
  (global as any).fromUuid = jest.fn(async (uuid: string) =>
    uuid === 'Actor.hero' ? actor : uuid === 'Item.thing' ? ability : null
  );
  const send = jest.fn();
  const handler = getHandler('use-ability');
  await handler(
    { actorUuid: 'Actor.hero', abilityUuid: 'Item.thing', requestId: 'r1', ...data },
    { socketManager: { send } }
  );
  return send;
}

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.version = '13.345';
  (global as any).game.system.version = '5.0.0';
  (global as any).game.modules.get = jest.fn(() => undefined);
  (global as any).CONFIG.DND5E = { skills: {}, tools: {} };
});

describe('use-* advantage threading — dnd5e v5 attack activity', () => {
  test('registers the d20 pre-roll hook and rolls the attack', async () => {
    const activity = makeAttack();
    await runUse(makeAbility(activity), { advantage: true });

    expect(activity.use).toHaveBeenCalled();
    expect(activity.rollAttack).toHaveBeenCalled();
    expect((global as any).Hooks.on).toHaveBeenCalledWith('dnd5e.preRollD20TestV2', expect.any(Function));
  });

  test('advantage sets config.advantage and suppresses the dialog', async () => {
    const activity = makeAttack();
    await runUse(makeAbility(activity), { advantage: true });
    const inject = onHookCb('dnd5e.preRollD20TestV2');
    const config: any = { subject: activity, rolls: [{ options: {} }] };
    const dialog: any = {};
    inject(config, dialog);
    expect(config.advantage).toBe(true);
    expect(config.disadvantage).toBeUndefined();
    expect(dialog.configure).toBe(false);
  });

  test('disadvantage sets config.disadvantage', async () => {
    const activity = makeAttack();
    await runUse(makeAbility(activity), { disadvantage: true });
    const config: any = { subject: activity, rolls: [{ options: {} }] };
    onHookCb('dnd5e.preRollD20TestV2')(config, {});
    expect(config.disadvantage).toBe(true);
    expect(config.advantage).toBeUndefined();
  });

  test('bonus is appended to the roll parts', async () => {
    const activity = makeAttack();
    await runUse(makeAbility(activity), { bonus: '1d4' });
    const config: any = { subject: activity, rolls: [{ parts: ['@mod'], options: {} }] };
    onHookCb('dnd5e.preRollD20TestV2')(config, {});
    expect(config.rolls[0].parts).toEqual(['@mod', '1d4']);
  });

  test('no roll options leaves the roll unmodified', async () => {
    const activity = makeAttack();
    await runUse(makeAbility(activity), {});
    const config: any = { subject: activity, rolls: [{ options: {} }] };
    onHookCb('dnd5e.preRollD20TestV2')(config, {});
    expect(config.advantage).toBeUndefined();
    expect(config.disadvantage).toBeUndefined();
  });

  test('a d20 belonging to a different subject is left untouched', async () => {
    const activity = makeAttack();
    await runUse(makeAbility(activity), { advantage: true, bonus: '1d4' });
    const inject = onHookCb('dnd5e.preRollD20TestV2');
    const foreign: any = { subject: { id: 'someone-else' }, rolls: [{ parts: ['@mod'], options: {} }] };
    inject(foreign, {});
    expect(foreign.advantage).toBeUndefined();
    expect(foreign.rolls[0].parts).toEqual(['@mod']);
  });
});

describe('use-* advantage threading — concurrency gate', () => {
  test('two overlapping requests do not cross-apply the bonus of the other', async () => {
    const activityA = makeAttack();
    const activityB = makeAttack();
    await runUse(makeAbility(activityA), { bonus: '1d4' });
    await runUse(makeAbility(activityB), { bonus: '1d6' });

    const [injectA, injectB] = allOnHookCbs('dnd5e.preRollD20TestV2');
    // Request B's attack d20 fires while A's hook is still registered.
    const configB: any = { subject: activityB, rolls: [{ parts: ['@mod'], options: {} }] };
    injectA(configB, {});
    expect(configB.rolls[0].parts).toEqual(['@mod']); // A must not touch B's roll
    injectB(configB, {});
    expect(configB.rolls[0].parts).toEqual(['@mod', '1d6']); // only B's own bonus
  });
});

describe('use-* advantage threading — dnd5e v5 check activity', () => {
  const checkRoll = {
    total: 22,
    formula: '2d20kh + 5',
    dice: [{ faces: 20, results: [{ result: 19, active: true }, { result: 4, active: false }] }],
  };
  const makeCheckActor = () => ({
    name: 'Hero',
    documentName: 'Actor',
    rollAbilityCheck: jest.fn(async () => [checkRoll]),
    rollSkill: jest.fn(async () => [checkRoll]),
    rollToolCheck: jest.fn(async () => [checkRoll]),
  });

  test('rolls the caster check explicitly (not left to use()) and returns the d20', async () => {
    const activity = { type: 'check', check: { ability: 'int', associated: [] }, use: jest.fn(async () => ({})) };
    const actor = makeCheckActor();
    const send = await runUse(makeAbility(activity), { advantage: true }, actor);

    expect(activity.use).toHaveBeenCalled(); // posts the card
    expect(actor.rollAbilityCheck).toHaveBeenCalledWith(
      expect.objectContaining({ ability: 'int' }),
      expect.objectContaining({ configure: false }),
      expect.anything()
    );
    const result = (send as jest.Mock).mock.calls[0][0];
    expect(result.error).toBeUndefined();
    expect(result.data.roll.total).toBe(22);
    expect(result.data.roll.dice[0].results.length).toBe(2); // two d20s under advantage
  });

  test('advantage/bonus apply to the check d20, gated on the actor as subject', async () => {
    const activity = { type: 'check', check: { ability: 'dex', associated: [] }, use: jest.fn(async () => ({})) };
    const actor = makeCheckActor();
    await runUse(makeAbility(activity), { advantage: true, bonus: '1d4' }, actor);

    const inject = onHookCb('dnd5e.preRollD20TestV2');
    expect(inject).toBeInstanceOf(Function);
    const config: any = { subject: actor, rolls: [{ parts: ['@int'], options: {} }] };
    inject(config, {});
    expect(config.advantage).toBe(true);
    expect(config.rolls[0].parts).toEqual(['@int', '1d4']);
    // A different actor's concurrent check must be left alone.
    const other: any = { subject: { name: 'Villain' }, rolls: [{ parts: ['@int'], options: {} }] };
    inject(other, {});
    expect(other.advantage).toBeUndefined();
    expect(other.rolls[0].parts).toEqual(['@int']);
  });

  test('a skill-associated check rolls the skill, not a bare ability check', async () => {
    (global as any).CONFIG.DND5E.skills = { ste: { label: 'Stealth' } };
    const activity = { type: 'check', check: { ability: 'dex', associated: ['ste'] }, use: jest.fn(async () => ({})) };
    const actor = makeCheckActor();
    await runUse(makeAbility(activity), { advantage: true }, actor);

    expect(actor.rollSkill).toHaveBeenCalledWith(
      expect.objectContaining({ skill: 'ste' }),
      expect.objectContaining({ configure: false }),
      expect.anything()
    );
    expect(actor.rollAbilityCheck).not.toHaveBeenCalled();
  });
});

describe('use-* advantage threading — Foundry v14 rolls-array mutation', () => {
  /**
   * On v14, ChatMessage construction serializes the rolls array in place:
   * rollAttack throws on its own post-message bookkeeping after the roll
   * completed, and check rolls come back as JSON strings. Both must fall
   * back to the live roll stashed via dnd5e.postD20TestRollConfiguration.
   */
  test('v14: rollAttack throwing after the roll completed uses the stashed roll', async () => {
    (global as any).game.version = '14.363';
    const activity: any = { use: jest.fn(async () => ({})) };
    activity.rollAttack = jest.fn(async () => {
      const stash = onHookCb('dnd5e.postD20TestRollConfiguration');
      stash([{ _evaluated: true, total: 17, formula: '1d20 + 5', dice: [] }], { subject: activity });
      throw new TypeError("Cannot read properties of undefined (reading 'ammunition')");
    });
    const send = await runUse(makeAbility(activity), {});
    const result = (send as jest.Mock).mock.calls[0][0];
    expect(result.error).toBeUndefined();
    expect(result.data.roll.total).toBe(17);
  });

  test('v13: a rollAttack error still fails the request', async () => {
    const activity: any = { use: jest.fn(async () => ({})) };
    activity.rollAttack = jest.fn(async () => { throw new Error('boom'); });
    const send = await runUse(makeAbility(activity), {});
    const result = (send as jest.Mock).mock.calls[0][0];
    expect(result.error).toBe('boom');
  });

  test('v14: serialized check rolls fall back to the stashed live roll', async () => {
    (global as any).game.version = '14.363';
    const activity = { type: 'check', check: { ability: 'wis', associated: [] }, use: jest.fn(async () => ({})) };
    const live = { _evaluated: true, total: 15, formula: '1d20 + 2', dice: [] };
    const actor: any = { name: 'Hero', documentName: 'Actor', rollSkill: jest.fn(), rollToolCheck: jest.fn() };
    actor.rollAbilityCheck = jest.fn(async () => {
      const stash = onHookCb('dnd5e.postD20TestRollConfiguration');
      stash([live], { subject: actor });
      return ['{"class":"D20Roll"}']; // v14: entries mutated to JSON strings
    });
    const send = await runUse(makeAbility(activity), { advantage: true }, actor);
    const result = (send as jest.Mock).mock.calls[0][0];
    expect(result.error).toBeUndefined();
    expect(result.data.roll.total).toBe(15);
  });
});

describe('use-* advantage threading — pure utility activity', () => {
  test('only posts its card: no d20 hook, no roll payload, no error', async () => {
    const activity = { type: 'utility', use: jest.fn(async () => ({})) };
    const send = await runUse(makeAbility(activity), { advantage: true });

    expect(activity.use).toHaveBeenCalled();
    expect(onHookCb('dnd5e.preRollD20TestV2')).toBeUndefined(); // no caster d20 to influence
    const result = (send as jest.Mock).mock.calls[0][0];
    expect(result.error).toBeUndefined();
    expect(result.data.roll).toBeUndefined();
  });
});

describe('use-* advantage threading — midi-qol', () => {
  test('passes advantage through midiOptions without forcing normal', async () => {
    jest.useFakeTimers();
    try {
      (global as any).game.modules.get = jest.fn((id: string) => (id === 'midi-qol' ? { active: true } : undefined));
      let usage: any;
      const activity: any = { rollAttack: jest.fn() };
      activity.use = jest.fn(async (u: any) => {
        usage = u;
        onHookCb('dnd5e.rollAttackV2')?.([{ total: 18, formula: '2d20kh + 5' }], { subject: activity });
        onHookCb('dnd5e.rollDamageV2')?.([], { subject: activity });
        return {};
      });
      await runUse(makeAbility(activity), { advantage: true });
      expect(usage.midiOptions.advantage).toBe(true);
      expect(usage.midiOptions.fastForwardAttack).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('use-* advantage threading — dnd5e v3 (Foundry v12)', () => {
  test('advantage/bonus flow through the v3 preRollAttack hook', async () => {
    (global as any).game.version = '12.331';
    (global as any).game.system.version = '3.3.1';
    const ability = makeAbility(null);
    await runUse(ability, { advantage: true, bonus: '1d4' });
    expect(ability.use).toHaveBeenCalled();
    const inject = onHookCb('dnd5e.preRollAttack');
    expect(inject).toBeInstanceOf(Function);
    const rollConfig: any = { parts: ['@mod'] };
    inject({}, rollConfig);
    expect(rollConfig.advantage).toBe(true);
    expect(rollConfig.fastForward).toBe(true);
    expect(rollConfig.parts).toEqual(['@mod', '1d4']);
  });

  test('no roll options leaves the v3 hook unregistered', async () => {
    (global as any).game.version = '12.331';
    (global as any).game.system.version = '3.3.1';
    await runUse(makeAbility(null), {});
    expect(onHookCb('dnd5e.preRollAttack')).toBeUndefined();
  });
});

/**
 * dnd5e defaults create.measuredTemplate to true for anything with an area
 * target, and places it by awaiting a canvas click. An API use() gets no
 * canvas click, so every use() path must opt out or the request times out
 * (a 408 on v13/v14).
 */
describe('use-* never waits on template placement', () => {
  test.each([
    ['utility activity', { use: jest.fn(async () => ({})) }],
    ['attack activity', makeAttack()],
  ])('%s opts out of measured-template creation', async (_label, activity: any) => {
    await runUse(makeAbility(activity), {});

    expect(activity.use).toHaveBeenCalledWith(
      expect.objectContaining({ create: { measuredTemplate: false } }),
      expect.objectContaining({ configure: false }),
      expect.anything()
    );
  });

  test('midi-qol path also opts out', async () => {
    (global as any).game.modules.get = jest.fn((id: string) =>
      id === 'midi-qol' ? { active: true } : undefined);
    // midi drives the rolls itself, so use() is what fires the capture hooks;
    // without them the handler waits out its 8s attack race.
    const activity: any = {
      rollAttack: jest.fn(async () => {}),
      use: jest.fn(async () => {
        onHookCb('dnd5e.rollAttackV2')?.([{ total: 15 }], { subject: activity });
        onHookCb('dnd5e.rollDamageV2')?.([{ total: 5 }], { subject: activity });
        return {};
      }),
    };
    await runUse(makeAbility(activity), {});

    expect(activity.use).toHaveBeenCalledWith(
      expect.objectContaining({ create: { measuredTemplate: false }, midiOptions: expect.any(Object) }),
      expect.objectContaining({ configure: false }),
      expect.anything()
    );
  });

  // dnd5e 4.0 to 5.0.3 runs these two statements with no guard (summon.mjs).
  test('a Summon activity can still fill create.summons', async () => {
    const seen: any[] = [];
    const activity: any = {
      type: 'summon',
      use: jest.fn(async (config: any) => {
        config.create ??= {};
        config.create.summons ??= true;
        seen.push({ ...config.create });
        return {};
      }),
    };
    const first = await runUse(makeAbility(activity), {});
    expect(first.mock.calls[0][0].error).toBeUndefined();
    await runUse(makeAbility(activity), {});

    expect(seen).toEqual([
      { measuredTemplate: false, summons: true },
      { measuredTemplate: false, summons: true },
    ]);
    expect(activity.use.mock.calls[0][0].create).not.toBe(activity.use.mock.calls[1][0].create);
  });

  test('pre-activities dnd5e uses the flat createMeasuredTemplate key', async () => {
    (global as any).game.version = '12.331';
    (global as any).game.system.version = '3.3.1';
    const ability = makeAbility(null);
    await runUse(ability, {});

    expect(ability.use).toHaveBeenCalledWith(
      expect.objectContaining({ createMeasuredTemplate: false }),
      expect.objectContaining({ configure: false, configureDialog: false })
    );
  });
});
