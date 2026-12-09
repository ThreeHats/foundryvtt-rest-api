/** Status effects: add-effect and remove-effect with a statusId. */
import { getHandler, makeSocket, setupFoundryGlobals, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();
(global as any).CONFIG = { statusEffects: [{ id: 'blinded', name: 'Blinded', _id: 'dnd5eblinded0000' }] };

/* eslint-disable @typescript-eslint/no-var-requires */
const { router } = require('../src/ts/network/routers/effects');
/* eslint-enable @typescript-eslint/no-var-requires */

function effect(id: string, statuses: string[]) {
  return { id, uuid: `Actor.a1.ActiveEffect.${id}`, name: id, statuses: new Set(statuses) };
}

function makeActor(effects: any[]) {
  const actor: any = {
    name: 'Nick',
    uuid: 'Actor.a1',
    documentName: 'Actor',
    effects: {
      get contents() { return effects; },
      find: (fn: any) => effects.find(fn),
      get: (id: string) => effects.find(e => e.id === id),
    },
    toggleStatusEffect: jest.fn(async (statusId: string, { active }: any) => {
      if (active) effects.push(effect('dnd5eblinded0000', [statusId]));
      else {
        const i = effects.findIndex(e => e.id === 'dnd5eblinded0000');
        if (i >= 0) effects.splice(i, 1);
      }
    }),
    createEmbeddedDocuments: jest.fn(),
    deleteEmbeddedDocuments: jest.fn(async (_type: string, ids: string[]) => {
      for (const id of ids) {
        const i = effects.findIndex(e => e.id === id);
        if (i >= 0) effects.splice(i, 1);
      }
    }),
  };
  return actor;
}

test('add-effect with a statusId uses toggleStatusEffect, not a plain create', async () => {
  const actor = makeActor([]);
  (global as any).fromUuid = jest.fn(async () => actor);
  const socket = makeSocket();

  await getHandler(router, 'add-effect')({ requestId: 'r1', uuid: 'Actor.a1', statusId: 'blinded' }, socket);

  expect(actor.toggleStatusEffect).toHaveBeenCalledWith('blinded', { active: true });
  expect(actor.createEmbeddedDocuments).not.toHaveBeenCalled();
  expect(socket.last().data.effect).toMatchObject({ id: 'dnd5eblinded0000', statuses: ['blinded'] });
});

test('remove-effect with a statusId removes every effect that carries the status', async () => {
  const effects = [effect('dnd5eblinded0000', ['blinded']), effect('randomid', ['blinded']), effect('other', ['prone'])];
  const actor = makeActor(effects);
  (global as any).fromUuid = jest.fn(async () => actor);
  const socket = makeSocket();

  await getHandler(router, 'remove-effect')({ requestId: 'r2', uuid: 'Actor.a1', statusId: 'blinded' }, socket);

  expect(actor.toggleStatusEffect).toHaveBeenCalledWith('blinded', { active: false });
  expect(actor.deleteEmbeddedDocuments).toHaveBeenCalledWith('ActiveEffect', ['randomid']);
  expect(effects.map(e => e.id)).toEqual(['other']);
  expect(socket.last().error).toBeUndefined();
  expect(socket.last().data).toMatchObject({
    removedEffectId: 'dnd5eblinded0000',
    removedEffectIds: ['dnd5eblinded0000', 'randomid'],
  });
});

test('remove-effect with an effectId names the effect in the two reply fields', async () => {
  const actor = makeActor([effect('e1', ['prone'])]);
  (global as any).fromUuid = jest.fn(async () => actor);
  const socket = makeSocket();

  await getHandler(router, 'remove-effect')({ requestId: 'r3', uuid: 'Actor.a1', effectId: 'e1' }, socket);

  expect(socket.last().data).toMatchObject({ removedEffectId: 'e1', removedEffectIds: ['e1'] });
});

test('add-effect gives a null effect when the toggle makes no ActiveEffect', async () => {
  const actor = makeActor([]);
  // A system can keep the status as an Item (pf2e conditions).
  actor.toggleStatusEffect = jest.fn(async () => undefined);
  (global as any).fromUuid = jest.fn(async () => actor);
  const socket = makeSocket();

  await getHandler(router, 'add-effect')({ requestId: 'r4', uuid: 'Actor.a1', statusId: 'blinded' }, socket);

  expect(socket.last().error).toBeUndefined();
  expect(socket.last().data).toEqual({ uuid: 'Actor.a1', effect: null });
});

test('add-effect gives an error when the create of effectData makes no effect', async () => {
  const actor = makeActor([]);
  actor.createEmbeddedDocuments = jest.fn(async () => []);
  (global as any).fromUuid = jest.fn(async () => actor);
  const socket = makeSocket();

  await getHandler(router, 'add-effect')({ requestId: 'r5', uuid: 'Actor.a1', effectData: { name: 'Bless' } }, socket);

  expect(socket.last().error).toBe("Could not create the effect on actor 'Nick'");
});

test('get-effects reads img and system.changes first', async () => {
  const iconRead = jest.fn();
  const v14Effect = {
    ...effect('e1', ['prone']),
    img: 'prone.svg',
    get icon() { iconRead(); return 'old.svg'; },
    system: { changes: [{ key: 'system.speed', value: '0' }] },
  };
  const v12Effect = { ...effect('e2', []), img: 'bless.svg', changes: [{ key: 'system.bonus', value: '1' }] };
  const effects = [v14Effect, v12Effect];
  const actor: any = makeActor(effects);
  actor.effects.map = (fn: any) => effects.map(fn);
  (global as any).fromUuid = jest.fn(async () => actor);
  const socket = makeSocket();

  await getHandler(router, 'get-effects')({ requestId: 'r6', uuid: 'Actor.a1' }, socket);

  const [first, second] = socket.last().data.effects;
  expect(first).toMatchObject({ icon: 'prone.svg', changes: [{ key: 'system.speed', value: '0' }] });
  expect(second).toMatchObject({ icon: 'bless.svg', changes: [{ key: 'system.bonus', value: '1' }] });
  expect(iconRead).not.toHaveBeenCalled();
});
