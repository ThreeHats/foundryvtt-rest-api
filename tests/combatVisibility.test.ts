/**
 * Combat event enrichment and the shared visibility rule.
 *
 * The relay fans one combat event out to many subscribers, so it must decide
 * visibility for each one. It cannot call the Foundry API, thus the module
 * sends `hidden` and `owners` with every combatant, and stamps
 * `combatantVisibility` on the payload. GET /encounters applies the same rule
 * in the module, so the stream and the polled route agree.
 */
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
const { enableEventChannel, disableEventChannel } = require('../src/ts/network/eventChannels');
const { combatantOwnerIds, canUserSeeCombatant } = require('../src/ts/utils/permissions');
/* eslint-enable @typescript-eslint/no-var-requires */

const otherPlayer = { id: 'player-2', name: 'PlayerTwo', isGM: false, role: 1, active: true };

/** A combatant whose actor is owned by the listed users. */
function combatant(id: string, name: string, hidden: boolean, ownerIds: string[]) {
  const levels: Record<string, number> = {};
  for (const owner of ownerIds) levels[owner] = 3; // OWNER
  return {
    id,
    name,
    uuid: `Combat.c1.Combatant.${id}`,
    initiative: 10,
    defeated: false,
    isDefeated: false,
    hidden,
    img: null,
    token: { uuid: `Scene.s1.Token.${id}` },
    actor: { uuid: `Actor.${id}`, testUserPermission: permFor(levels) },
  };
}

const visibleGoblin = combatant('c1', 'Goblin', false, []);
const hiddenAmbusher = combatant('c2', 'Ambusher', true, []);
const hiddenPet = combatant('c3', 'Pet', true, [playerUser.id]);

function makeCombat() {
  return {
    id: 'combat-1',
    name: 'Fight',
    round: 2,
    turn: 1,
    started: true,
    turns: [visibleGoblin, hiddenAmbusher, hiddenPet],
    combatant: visibleGoblin,
  };
}

/** The socketManager the event channels reach through `game.modules`. */
function installModuleSocket() {
  const send = jest.fn();
  (global as any).game.modules = docCollection([
    { id: 'foundry-rest-api', socketManager: { isConnected: () => true, send } },
  ]);
  return send;
}

/** Every handler the channel registered, keyed by hook name. */
function registeredHooks(): Record<string, (...args: any[]) => void> {
  const out: Record<string, (...args: any[]) => void> = {};
  for (const [name, fn] of ((global as any).Hooks.on as jest.Mock).mock.calls) {
    out[name] = fn;
  }
  return out;
}

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.user = { ...gmUser };
  (global as any).game.users = docCollection([gmUser, playerUser, otherPlayer]);
  setCollection('combats', []);
  disableEventChannel('combat-events');
});

describe('the shared visibility rule', () => {
  test('a visible combatant goes to every user', () => {
    expect(canUserSeeCombatant(visibleGoblin, playerUser)).toBe(true);
  });

  test('a hidden combatant goes to its owner only', () => {
    expect(canUserSeeCombatant(hiddenAmbusher, playerUser)).toBe(false);
    expect(canUserSeeCombatant(hiddenPet, playerUser)).toBe(true);
    expect(canUserSeeCombatant(hiddenPet, otherPlayer)).toBe(false);
  });

  test('a GM sees a hidden combatant', () => {
    expect(canUserSeeCombatant(hiddenAmbusher, gmUser)).toBe(true);
  });

  test('a request with no user keeps the GM view', () => {
    expect(canUserSeeCombatant(hiddenAmbusher, null)).toBe(true);
  });

  test('the owner list holds the GMs and the actor owners', () => {
    expect(combatantOwnerIds(hiddenPet).sort()).toEqual(['gm-id', 'player-id']);
    expect(combatantOwnerIds(hiddenAmbusher)).toEqual(['gm-id']);
  });

  test('a combatant with no actor goes to the GMs only', () => {
    expect(combatantOwnerIds({ id: 'c9', hidden: true, actor: null })).toEqual(['gm-id']);
    expect(canUserSeeCombatant({ id: 'c9', hidden: true, actor: null }, playerUser)).toBe(false);
  });
});

describe('the combat event payload', () => {
  test('start and turn carry hidden, owners and the visibility flag', () => {
    const send = installModuleSocket();
    enableEventChannel('combat-events');
    const hooks = registeredHooks();

    hooks.combatStart(makeCombat());
    const started = send.mock.calls[0][0];

    expect(started.type).toBe('combat-event');
    expect(started.data.combatantVisibility).toBe(true);
    expect(started.data.combatants).toHaveLength(3);
    expect(started.data.combatants[1]).toMatchObject({
      id: 'c2',
      name: 'Ambusher',
      hidden: true,
      owners: ['gm-id'],
    });
    expect(started.data.combatants[2].owners.sort()).toEqual(['gm-id', 'player-id']);
    expect(started.data.combatants[0].hidden).toBe(false);

    send.mockClear();
    hooks.updateCombat(makeCombat(), { turn: 2 });
    const turn = send.mock.calls[0][0];
    expect(turn.data.eventType).toBe('turn');
    expect(turn.data.combatantVisibility).toBe(true);
    expect(turn.data.combatants[1].owners).toEqual(['gm-id']);
  });

  test('combatant-add and combatant-remove carry the same fields', () => {
    const send = installModuleSocket();
    enableEventChannel('combat-events');
    const hooks = registeredHooks();

    const staged: any = { ...hiddenAmbusher, combat: { id: 'combat-1' } };
    hooks.createCombatant(staged);
    const added = send.mock.calls[0][0];
    expect(added.data.eventType).toBe('combatant-add');
    expect(added.data.combatantVisibility).toBe(true);
    expect(added.data.combatant).toMatchObject({ hidden: true, owners: ['gm-id'] });

    send.mockClear();
    hooks.deleteCombatant(staged);
    const removed = send.mock.calls[0][0];
    expect(removed.data.eventType).toBe('combatant-remove');
    expect(removed.data.combatant).toMatchObject({ hidden: true, owners: ['gm-id'] });
  });

  test('defeated agrees with the encounters route for a dead status', () => {
    const send = installModuleSocket();
    enableEventChannel('combat-events');
    // The stored flag is off, the actor has the dead status.
    const dead: any = { ...visibleGoblin, defeated: false, isDefeated: true, combat: { id: 'combat-1' } };
    registeredHooks().createCombatant(dead);

    expect(send.mock.calls[0][0].data.combatant.defeated).toBe(true);
  });

  test('the end event carries the visibility flag', () => {
    const send = installModuleSocket();
    enableEventChannel('combat-events');
    const hooks = registeredHooks();

    hooks.deleteCombat(makeCombat());
    const ended = send.mock.calls[0][0];
    expect(ended.data).toMatchObject({
      eventType: 'end',
      combatantVisibility: true,
      encounterId: 'combat-1',
      round: 2,
    });
  });
});

describe('GET /encounters uses the same rule', () => {
  async function encountersFor(userId?: string) {
    setCollection('combats', [makeCombat()]);
    const socket = makeSocket();
    await getHandler(encounterRouter, 'encounters')(
      { requestId: 'req-e1', ...(userId ? { userId } : {}) },
      socket
    );
    return socket.last();
  }

  test('a player gets the visible combatants and the ones they own', async () => {
    const result = await encountersFor(playerUser.id);
    expect(result.encounters[0].combatants.map((c: any) => c.id)).toEqual(['c1', 'c3']);
  });

  test('a request with no user keeps every combatant', async () => {
    const result = await encountersFor();
    expect(result.encounters[0].combatants.map((c: any) => c.id)).toEqual(['c1', 'c2', 'c3']);
  });

  test('the polled route and the stream agree', async () => {
    const send = installModuleSocket();
    enableEventChannel('combat-events');
    registeredHooks().combatStart(makeCombat());
    const streamed = send.mock.calls[0][0].data.combatants
      .filter((c: any) => !c.hidden || c.owners.includes(playerUser.id))
      .map((c: any) => c.id);

    const polled = (await encountersFor(playerUser.id)).encounters[0].combatants.map(
      (c: any) => c.id
    );
    expect(streamed).toEqual(polled);
  });
});
