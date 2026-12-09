/** remove-from-encounter: token combatants match by token ID and scene ID. */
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

function makeCombat(scene: any) {
  const combat: any = {
    id: 'combat-1',
    scene,
    deleteEmbeddedDocuments: jest.fn().mockResolvedValue([]),
  };
  combat.combatants = [
    { id: 'c1', tokenId: 't1', sceneId: 'scene-1', combat },
    { id: 'c2', tokenId: 't1', sceneId: 'scene-2', combat },
  ];
  return combat;
}

const token = { documentName: 'Token', id: 't1', parent: { id: 'scene-1' } };

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.user = { ...gmUser };
  (global as any).fromUuid = jest.fn().mockResolvedValue(token);
});

test('removes a token combatant from an encounter with no linked scene', async () => {
  const combat = makeCombat(null);
  (global as any).game.combats = { get: jest.fn().mockReturnValue(combat) };
  const socket = makeSocket();

  await getHandler(encounterRouter, 'remove-from-encounter')({
    requestId: 'req-r1', encounterId: 'combat-1', uuids: ['Scene.scene-1.Token.t1'],
  }, socket);

  expect(combat.deleteEmbeddedDocuments).toHaveBeenCalledWith('Combatant', ['c1']);
  expect(socket.last()).toMatchObject({
    type: 'remove-from-encounter-result',
    removed: ['Scene.scene-1.Token.t1'],
    failed: [],
  });
});

test('does not remove a combatant of the same token ID on a different scene', async () => {
  const combat = makeCombat({ id: 'scene-1' });
  combat.combatants = combat.combatants.filter((c: any) => c.id === 'c2');
  (global as any).game.combats = { get: jest.fn().mockReturnValue(combat) };
  const socket = makeSocket();

  await getHandler(encounterRouter, 'remove-from-encounter')({
    requestId: 'req-r2', encounterId: 'combat-1', uuids: ['Scene.scene-1.Token.t1'],
  }, socket);

  expect(combat.deleteEmbeddedDocuments).not.toHaveBeenCalled();
  expect(socket.last().failed).toEqual([
    { uuid: 'Scene.scene-1.Token.t1', reason: 'No combatant found for this entity' },
  ]);
});
