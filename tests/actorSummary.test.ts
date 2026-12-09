/** The lightweight actor summary router: actor-summary. */
import {
  gmUser,
  mockUsers,
  makeSocket,
  permFor,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());


(global as any).Hooks = {
  once: jest.fn((_event: string, cb: () => void) => cb()),
  on: jest.fn(),
  callAll: jest.fn(),
};
(global as any).game = {
  system: { id: 'dnd5e', version: '4.0.0' },
  version: '12.331',
  user: { ...gmUser },
  users: {
    get: jest.fn((id: string) => mockUsers.find(u => u.id === id)),
    find: jest.fn((fn: (u: any) => boolean) => mockUsers.find(fn)),
    filter: jest.fn((fn: (u: any) => boolean) => mockUsers.filter(fn)),
    contents: mockUsers,
  },
  settings: { get: jest.fn(), set: jest.fn() },
  actors: { contents: [] as any[] },
};

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: summaryRouter } = require('../src/ts/network/routers/summary');
/* eslint-enable @typescript-eslint/no-var-requires */

function getHandler(actionType: string) {
  const route = summaryRouter.routes.find((r: any) => r.actionType === actionType);
  if (!route) throw new Error(`Route not registered: ${actionType}`);
  return route.handler;
}



function makeActor(overrides: Record<string, any> = {}) {
  return {
    id: 'a1',
    uuid: 'Actor.a1',
    name: 'Hero',
    type: 'character',
    img: 'hero.png',
    system: {
      attributes: { hp: { value: 22, max: 30 }, ac: { value: 16 } },
      details: { level: 4 },
    },
    items: {
      filter: (fn: (i: any) => boolean) =>
        [{ type: 'class', name: 'Fighter' }, { type: 'weapon', name: 'Sword' }].filter(fn),
    },
    testUserPermission: permFor({ 'gm-id': 3 }),
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.system = { id: 'dnd5e', version: '4.0.0' };
  (global as any).game.actors = { contents: [] };
});

describe('actor-summary', () => {
  test('returns a dnd5e summary for each actor', async () => {
    (global as any).game.actors.contents = [makeActor()];
    const socket = makeSocket();

    await getHandler('actor-summary')({ requestId: 's1' }, socket);

    const msg = socket.last();
    expect(msg.type).toBe('actor-summary-result');
    expect(msg.error).toBeUndefined();
    expect(msg.systemAware).toBe(true);
    expect(msg.count).toBe(1);
    expect(msg.actors[0]).toEqual({
      uuid: 'Actor.a1',
      id: 'a1',
      name: 'Hero',
      type: 'character',
      img: 'hero.png',
      hp: { value: 22, max: 30 },
      ac: 16,
      level: 4,
      class: 'Fighter',
    });
  });

  test('NPCs report CR as level and multiclass names join', async () => {
    const npc = makeActor({
      id: 'n1', uuid: 'Actor.n1', name: 'Dragon', type: 'npc',
      system: { attributes: { hp: { value: 200, max: 256 }, ac: { flat: 19 } }, details: { cr: 17 } },
      items: { filter: () => [] },
    });
    const multi = makeActor({
      id: 'm1', uuid: 'Actor.m1', name: 'Gish',
      items: { filter: (fn: any) => [{ type: 'class', name: 'Fighter' }, { type: 'class', name: 'Wizard' }].filter(fn) },
    });
    (global as any).game.actors.contents = [npc, multi];
    const socket = makeSocket();

    await getHandler('actor-summary')({ requestId: 's2' }, socket);

    const [dragon, gish] = socket.last().actors;
    expect(dragon).toMatchObject({ level: 17, ac: 19, class: null });
    expect(gish).toMatchObject({ class: 'Fighter/Wizard' });
  });

  test('generic fallback for unknown systems returns identity fields only', async () => {
    (global as any).game.system = { id: 'mystery-system', version: '1.0.0' };
    (global as any).game.actors.contents = [makeActor()];
    const socket = makeSocket();

    await getHandler('actor-summary')({ requestId: 's3' }, socket);

    const msg = socket.last();
    expect(msg.systemAware).toBe(false);
    expect(msg.actors[0]).toEqual({
      uuid: 'Actor.a1', id: 'a1', name: 'Hero', type: 'character', img: 'hero.png',
    });
    expect(msg.actors[0].hp).toBeUndefined();
  });

  test('claimed users only see OBSERVER-visible actors', async () => {
    const visible = makeActor({ id: 'v1', uuid: 'Actor.v1', testUserPermission: permFor({ 'gm-id': 3, 'player-id': 2 }) });
    const hidden = makeActor({ id: 'h1', uuid: 'Actor.h1', testUserPermission: permFor({ 'gm-id': 3 }) });
    (global as any).game.actors.contents = [visible, hidden];
    const socket = makeSocket();

    await getHandler('actor-summary')({ requestId: 's4', userId: 'player-id' }, socket);
    expect(socket.last().actors.map((a: any) => a.uuid)).toEqual(['Actor.v1']);

    await getHandler('actor-summary')({ requestId: 's5', userId: 'gm-id' }, socket);
    expect(socket.last().actors).toHaveLength(2);
  });

  test('applies actorType filter and limit', async () => {
    (global as any).game.actors.contents = [
      makeActor({ id: 'c1', uuid: 'Actor.c1', type: 'character' }),
      makeActor({ id: 'c2', uuid: 'Actor.c2', type: 'character' }),
      makeActor({ id: 'n1', uuid: 'Actor.n1', type: 'npc' }),
    ];
    const socket = makeSocket();

    await getHandler('actor-summary')({ requestId: 's6', actorType: 'character' }, socket);
    expect(socket.last().total).toBe(2);

    await getHandler('actor-summary')({ requestId: 's7', actorType: 'character', limit: 1 }, socket);
    expect(socket.last().total).toBe(2);
    expect(socket.last().count).toBe(1);
  });

  test('the WS envelope type field is never used as a filter', async () => {
    (global as any).game.actors.contents = [makeActor()];
    const socket = makeSocket();

    // A live request arrives with type: "actor-summary" in the envelope. That
    // must not filter every actor out (regression: 0 results in a live world).
    await getHandler('actor-summary')({ requestId: 's8', type: 'actor-summary' }, socket);
    expect(socket.last().count).toBe(1);
  });
});
