import {
  loggerMock,
} from './helpers/foundry';
// The logger reads game.settings at call time.
jest.mock('../src/ts/utils/logger', () => loggerMock());

// The globals must exist before the routers are required: several routers
// (dnd5e, effects) register their routes inside Hooks.once('init').
(global as any).Hooks = {
  once: jest.fn((_event: string, cb: () => void) => cb()),
  on: jest.fn(),
  off: jest.fn(),
  callAll: jest.fn(),
};
(global as any).game = {
  system: { id: 'dnd5e', version: '4.0.0' },
  version: '12.331',
  user: { id: 'userId', isGM: true, role: 4 },
  users: { get: jest.fn(), find: jest.fn(), filter: jest.fn(), contents: [] },
  settings: { get: jest.fn().mockReturnValue({}) },
};
(global as any).Roll = jest.fn().mockImplementation(() => ({
  evaluate: jest.fn().mockResolvedValue({}),
  total: 10,
  terms: [{ results: [{ result: 5 }] }],
  dice: [{ faces: 6, results: [{ result: 5, active: true }] }],
  toMessage: jest.fn().mockResolvedValue({}),
}));
(global as any).ChatMessage = {
  create: jest.fn().mockResolvedValue({ id: 'mockMessageId' }),
  getSpeaker: jest.fn().mockReturnValue({}),
};
(global as any).fromUuid = jest.fn().mockResolvedValue(null);
(global as any).CONST = {
  DICE_ROLL_MODES: { PUBLIC: 'publicroll', PRIVATE: 'gmroll' },
};

/* eslint-disable @typescript-eslint/no-var-requires */
const { routers } = require('../src/ts/network/routers/all');
/* eslint-enable @typescript-eslint/no-var-requires */

describe('WebSocket routes', () => {
  let onMessageType: jest.Mock;
  let mockSocketManager: any;

  beforeEach(() => {
    onMessageType = jest.fn();
    mockSocketManager = { send: jest.fn(), onMessageType, reserveMessageType: onMessageType };
    routers.forEach((router: any) => router.reflect(mockSocketManager));
  });

  test('reflect registers every declared route on the socket manager', () => {
    const totalRoutes = routers.reduce((sum: number, r: any) => sum + r.routes.length, 0);
    expect(totalRoutes).toBeGreaterThan(0);
    expect(onMessageType).toHaveBeenCalledTimes(totalRoutes);
  });

  test('key routes exist', () => {
    const expectedRoutes = [
      'ping',
      'pong',
      'search',
      'entity',
      'create',
      'update',
      'delete',
      'structure',
      'contents',
      'roll',
      'rolls',
      'last-roll',
      'macros',
      'macro-execute',
      'encounters',
      'start-encounter',
      'end-encounter',
      'execute-js',
      'file-system',
      'upload-file',
      'download-file',
      'get-users',
      'get-user',
      'create-user',
      'update-user',
      'delete-user',
      'chat-messages',
      'chat-send',
      'chat-delete',
      'chat-flush',
      // The dnd5e and effects routers register inside Hooks.once('init').
      'get-actor-details',
      'modify-currency',
      'prepare-spell',
      'modify-item-charges',
      'get-effects',
      'add-effect',
      'remove-effect',
      'tables',
      'get-table',
      'roll-table',
      'create-table',
      'update-table',
      'delete-table',
      'get-table-results',
      'reset-table',
      'get-time',
      'set-time',
      'set-time-date',
      'advance-time',
      'advance-time-to',
      'pause-game',
      'resume-game',
      'get-targets',
      'set-targets',
      'clear-targets',
      'update-initiative',
      'reroll-initiative',
      'list-compendiums',
      'get-compendium-document',
      'get-ownership',
      'set-ownership',
      'clear-ownership',
      'filter-documents',
      'set-door-state',
      'export-chat',
      'roll-request-create',
      'roll-request-status',
      'rebuild-compendium-index',
      'get-compendium-index',
      'actor-summary',
      'apply-patch',
      'trigger-ping',
      'reset-fog',
      'fog-reveal',
      'fog-hide',
      'journal-pages-get',
      'journal-page-get',
      'journal-page-create',
      'journal-page-update',
      'journal-page-delete',
      'journal-pages-reorder',
    ];

    const registered = new Set(onMessageType.mock.calls.map(call => call[0]));
    for (const route of expectedRoutes) {
      if (!registered.has(route)) {
        console.error(`Handler for ${route} not found`);
      }
      expect(registered.has(route)).toBe(true);
    }
  });
});
