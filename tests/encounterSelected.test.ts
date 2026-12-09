/** add- and remove-from-encounter with `selected`: match by token ID and scene ID. */
import {
  gmUser,
  getHandler,
  makeSocket,
  setupFoundryGlobals,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: encounterRouter } = require('../src/ts/network/routers/encounter');
/* eslint-enable @typescript-eslint/no-var-requires */

const selectedToken = {
  id: 't1',
  scene: { id: 'scene-1' },
  document: { uuid: 'Scene.scene-1.Token.t1' },
};

function makeCombat(scene: any, combatants: Array<{ id: string; sceneId: string | null }>) {
  const combat: any = {
    id: 'combat-1',
    scene,
    createEmbeddedDocuments: jest.fn().mockResolvedValue([]),
    deleteEmbeddedDocuments: jest.fn().mockResolvedValue([]),
    rollAll: jest.fn(),
  };
  combat.combatants = combatants.map(c => ({ ...c, tokenId: 't1', combat }));
  (global as any).game.combats = { get: jest.fn().mockReturnValue(combat) };
  return combat;
}

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.user = { ...gmUser };
  (global as any).canvas = { tokens: { controlled: [selectedToken] } };
});

test('add does not add a selected token again to an encounter with no linked scene', async () => {
  const combat = makeCombat(null, [{ id: 'c1', sceneId: 'scene-1' }]);
  const socket = makeSocket();

  await getHandler(encounterRouter, 'add-to-encounter')({
    requestId: 'req-a1', encounterId: 'combat-1', selected: true,
  }, socket);

  expect(combat.createEmbeddedDocuments).not.toHaveBeenCalled();
  expect(socket.last()).toMatchObject({ type: 'add-to-encounter-result', added: [] });
});

test('add uses the encounter scene when the combatant has no scene ID', async () => {
  const combat = makeCombat({ id: 'scene-1' }, [{ id: 'c1', sceneId: null }]);
  const socket = makeSocket();

  await getHandler(encounterRouter, 'add-to-encounter')({
    requestId: 'req-a2', encounterId: 'combat-1', selected: true,
  }, socket);

  expect(combat.createEmbeddedDocuments).not.toHaveBeenCalled();
});

test('add adds a selected token whose combatant is on a different scene', async () => {
  const combat = makeCombat(null, [{ id: 'c2', sceneId: 'scene-2' }]);
  const socket = makeSocket();

  await getHandler(encounterRouter, 'add-to-encounter')({
    requestId: 'req-a3', encounterId: 'combat-1', selected: true,
  }, socket);

  expect(combat.createEmbeddedDocuments).toHaveBeenCalledWith('Combatant', [
    { tokenId: 't1', sceneId: 'scene-1' },
  ]);
  expect(socket.last().added).toEqual(['Scene.scene-1.Token.t1']);
});

test('remove uses the encounter scene when the combatant has no scene ID', async () => {
  const combat = makeCombat({ id: 'scene-1' }, [{ id: 'c1', sceneId: null }]);
  const socket = makeSocket();

  await getHandler(encounterRouter, 'remove-from-encounter')({
    requestId: 'req-r1', encounterId: 'combat-1', selected: true,
  }, socket);

  expect(combat.deleteEmbeddedDocuments).toHaveBeenCalledWith('Combatant', ['c1']);
  expect(socket.last().removed).toEqual(['Scene.scene-1.Token.t1']);
});
