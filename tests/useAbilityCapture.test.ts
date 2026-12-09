/**
 * use-*: each request keeps only the attack and damage rolls of its own activity.
 * dnd5e fires rollAttackV2 and rollDamageV2 for each roll on the GM client.
 */
import { loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

// A working Hooks, so that one hook call reaches each registered listener.
const listeners: { id: number; event: string; fn: any; once: boolean }[] = [];
let nextId = 1;
const Hooks = {
  once: (event: string, fn: any) => {
    if (event === 'init' || event === 'ready') { fn(); return 0; }
    listeners.push({ id: nextId, event, fn, once: true });
    return nextId++;
  },
  on: (event: string, fn: any) => { listeners.push({ id: nextId, event, fn, once: false }); return nextId++; },
  off: (_event: string, id: number) => {
    const i = listeners.findIndex(l => l.id === id);
    if (i >= 0) listeners.splice(i, 1);
  },
  callAll: (event: string, ...args: any[]) => {
    for (const l of listeners.filter(x => x.event === event)) {
      if (l.once) Hooks.off(event, l.id);
      l.fn(...args);
    }
  },
};
(global as any).Hooks = Hooks;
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
(global as any).ChatMessage = { getSpeaker: jest.fn(() => ({})) };

/* eslint-disable @typescript-eslint/no-var-requires */
const { router } = require('../src/ts/network/routers/dnd5e');
/* eslint-enable @typescript-eslint/no-var-requires */
const handler = router.routes.find((r: any) => r.actionType === 'use-ability').handler;

const tick = (ms: number) => new Promise(r => setTimeout(r, ms));
const roll = (total: number) => ({ total, formula: '1d20', dice: [], _evaluated: true });

/** An attack activity: use() takes `useMs`, then rollAttack fires the hook with its own roll. */
function makeAttacker(name: string, total: number, useMs: number) {
  const actor: any = { uuid: `Actor.${name}`, name, documentName: 'Actor' };
  const activity: any = {
    uuid: `Actor.${name}.Item.sword.Activity.a`,
    use: jest.fn(async () => { await tick(useMs); return {}; }),
    rollAttack: jest.fn(async () => {
      const rolls = [roll(total)];
      Hooks.callAll('dnd5e.rollAttackV2', rolls, { subject: activity });
      return rolls;
    }),
  };
  const item = { name: `${name} sword`, parent: actor, system: { activities: new Map([['a', activity]]) } };
  return { actor, item, activity };
}

function install(docs: Record<string, any>) {
  (global as any).fromUuid = jest.fn(async (uuid: string) => docs[uuid] ?? null);
}

async function use(actorUuid: string, abilityUuid: string) {
  const send = jest.fn();
  await handler({ requestId: actorUuid, actorUuid, abilityUuid }, { socketManager: { send } });
  return send.mock.calls[0][0];
}

beforeEach(() => {
  listeners.length = 0;
  (global as any).game.modules.get = jest.fn(() => undefined);
});

test('two attacks at the same time each report their own roll', async () => {
  const a = makeAttacker('Alice', 7, 5);
  const b = makeAttacker('Bob', 19, 40);
  install({ 'Actor.Alice': a.actor, 'Actor.Bob': b.actor, 'Item.a': a.item, 'Item.b': b.item });

  const [resA, resB] = await Promise.all([use('Actor.Alice', 'Item.a'), use('Actor.Bob', 'Item.b')]);

  expect(resA.data.roll.total).toBe(7);
  expect(resB.data.ability).toBe('Bob sword');
  expect(resB.data.roll.total).toBe(19);
  expect(listeners).toEqual([]);
});

test('a roll of a different subject during the use is ignored', async () => {
  const a = makeAttacker('Alice', 7, 0);
  a.activity.use = jest.fn(async () => {
    // A manual attack roll of the GM, and an enricher roll with no subject.
    Hooks.callAll('dnd5e.rollAttackV2', [roll(20)], { subject: { uuid: 'Actor.Other.Item.x.Activity.a' } });
    Hooks.callAll('dnd5e.rollAttackV2', [roll(1)], { subject: null });
    Hooks.callAll('dnd5e.rollAttackV2', [roll(2)]);
    return {};
  });
  install({ 'Actor.Alice': a.actor, 'Item.a': a.item });

  expect((await use('Actor.Alice', 'Item.a')).data.roll.total).toBe(7);
});

test('midi-qol: a roll on a clone of the activity is kept, a roll of a different activity is not', async () => {
  (global as any).game.modules.get = jest.fn((id: string) => (id === 'midi-qol' ? { active: true } : undefined));
  const a = makeAttacker('Alice', 7, 0);
  const clone = { uuid: a.activity.uuid };
  a.activity.use = jest.fn(async () => {
    Hooks.callAll('dnd5e.rollDamageV2', [roll(99)], { subject: { uuid: 'Actor.Other.Item.x.Activity.a' } });
    Hooks.callAll('dnd5e.rollAttackV2', [roll(99)], { subject: { uuid: 'Actor.Other.Item.x.Activity.a' } });
    Hooks.callAll('dnd5e.rollAttackV2', [roll(15)], { subject: clone });
    Hooks.callAll('dnd5e.rollDamageV2', [roll(6)], { subject: clone });
    return {};
  });
  install({ 'Actor.Alice': a.actor, 'Item.a': a.item });

  const res = await use('Actor.Alice', 'Item.a');

  expect(res.error).toBeUndefined();
  expect(res.data.roll.total).toBe(15);
  expect(res.data.damageRolls.map((r: any) => r.total)).toEqual([6]);
});

test('midi-qol: two requests at the same time leave ui.notifications as it was', async () => {
  (global as any).game.modules.get = jest.fn((id: string) => (id === 'midi-qol' ? { active: true } : undefined));
  const notifications = (global as any).ui.notifications;
  const warn = notifications.warn;
  const error = notifications.error;
  const a = makeAttacker('Alice', 7, 5);
  const b = makeAttacker('Bob', 19, 20);
  // midi-qol returns false and gives the cause only as a notification.
  a.activity.use = jest.fn(async () => { await tick(5); notifications.warn('Alice is out of range'); return false; });
  b.activity.use = jest.fn(async () => { await tick(20); notifications.error('Bob has no ammunition'); return false; });
  install({ 'Actor.Alice': a.actor, 'Actor.Bob': b.actor, 'Item.a': a.item, 'Item.b': b.item });

  const [resA, resB] = await Promise.all([use('Actor.Alice', 'Item.a'), use('Actor.Bob', 'Item.b')]);

  expect(resA.error).toBe('Alice is out of range');
  expect(resB.error).toMatch(/Alice is out of range|Bob has no ammunition/);
  expect(warn).toHaveBeenCalledWith('Alice is out of range', undefined);
  expect(notifications.warn).toBe(warn);
  expect(notifications.error).toBe(error);
});
