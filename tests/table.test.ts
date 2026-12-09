/** Rollable table endpoints: tables, get/roll/create/update/delete, results, reset. */
import {
  gmUser,
  getHandler,
  makeSocket,
  permFor,
  setupFoundryGlobals,
  expectRoutes,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals({
  game: { tables: { get: jest.fn(), find: jest.fn(), contents: [] } },
  globals: { RollTable: { create: jest.fn() } },
});

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: tableRouter } = require('../src/ts/network/routers/table');
/* eslint-enable @typescript-eslint/no-var-requires */

function makeTable(overrides: Record<string, any> = {}) {
  return {
    id: 'table-1',
    uuid: 'RollTable.table-1',
    name: 'Loot Table',
    img: 'icons/loot.png',
    description: 'Some loot',
    formula: '1d2',
    replacement: true,
    displayRoll: true,
    results: {
      size: 2,
      contents: [
        { id: 'r1', type: 0, text: 'Gold', img: null, weight: 1, range: [1, 1], drawn: false },
        { id: 'r2', type: 0, text: 'Gem', img: null, weight: 1, range: [2, 2], drawn: true },
      ],
    },
    testUserPermission: permFor({ 'gm-id': 3 }),
    draw: jest.fn(),
    update: jest.fn().mockResolvedValue({}),
    delete: jest.fn().mockResolvedValue({}),
    reset: jest.fn().mockResolvedValue({}),
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.user = { ...gmUser };
  (global as any).game.tables = { get: jest.fn(), find: jest.fn(), contents: [] };
});

test('registers all rollable table routes', () => {
  expectRoutes(tableRouter, [
    'tables', 'get-table', 'roll-table', 'create-table',
    'update-table', 'delete-table', 'get-table-results', 'reset-table',
  ]);
});

describe('tables (list)', () => {
  test('returns table summaries', async () => {
    const table = makeTable();
    (global as any).game.tables.contents = [table];
    const socket = makeSocket();

    await getHandler(tableRouter, 'tables')({ requestId: 'req-1' }, socket);

    const msg = socket.last();
    expect(msg.type).toBe('tables-result');
    expect(msg.tables).toHaveLength(1);
    expect(msg.tables[0]).toMatchObject({
      id: 'table-1',
      name: 'Loot Table',
      formula: '1d2',
      resultsCount: 2,
    });
  });

  test('filters tables the requesting user cannot observe', async () => {
    const visible = makeTable({ id: 't-visible', testUserPermission: permFor({ 'gm-id': 3, 'player-id': 2 }) });
    const hidden = makeTable({ id: 't-hidden', testUserPermission: permFor({ 'gm-id': 3 }) });
    (global as any).game.tables.contents = [visible, hidden];
    const socket = makeSocket();

    await getHandler(tableRouter, 'tables')({ requestId: 'req-2', userId: 'player-id' }, socket);

    const msg = socket.last();
    expect(msg.tables).toHaveLength(1);
    expect(msg.tables[0].id).toBe('t-visible');
  });
});

describe('get-table', () => {
  test('finds a table by id and includes its results', async () => {
    const table = makeTable();
    (global as any).game.tables.get.mockReturnValue(table);
    const socket = makeSocket();

    await getHandler(tableRouter, 'get-table')({ requestId: 'req-3', tableId: 'table-1' }, socket);

    const msg = socket.last();
    expect(msg.type).toBe('get-table-result');
    expect(msg.table.id).toBe('table-1');
    expect(msg.table.results).toHaveLength(2);
    expect(msg.table.results[0]).toMatchObject({ id: 'r1', text: 'Gold', drawn: false });
  });

  test('falls back to case-insensitive name lookup', async () => {
    const table = makeTable();
    (global as any).game.tables.get.mockReturnValue(undefined);
    (global as any).game.tables.find.mockImplementation((fn: (t: any) => boolean) => (fn(table) ? table : undefined));
    const socket = makeSocket();

    await getHandler(tableRouter, 'get-table')({ requestId: 'req-4', tableId: 'loot table' }, socket);

    expect(socket.last().table.id).toBe('table-1');
  });

  test('errors when the table is missing', async () => {
    const socket = makeSocket();
    await getHandler(tableRouter, 'get-table')({ requestId: 'req-5', tableId: 'nope' }, socket);
    expect(socket.last().error).toMatch(/not found/i);
  });

  test('denies a user with LIMITED, who can see the name but not the results', async () => {
    const table = makeTable({ testUserPermission: permFor({ 'gm-id': 3, 'player-id': 1 }) });
    (global as any).game.tables.get.mockReturnValue(table);
    const socket = makeSocket();

    await getHandler(tableRouter, 'get-table')({ requestId: 'req-6', tableId: 'table-1', userId: 'player-id' }, socket);

    expect(socket.last().error).toBe("User 'PlayerOne' does not have permission to view table 'Loot Table'");
    expect(socket.last().table).toBeUndefined();
  });

  test.each(['get-table', 'get-table-results', 'roll-table', 'reset-table'])(
    '%s gives a player with no access the reply for a table that does not exist', async (action) => {
      const table = makeTable();
      (global as any).game.tables.get.mockReturnValue(table);
      const socket = makeSocket();

      await getHandler(tableRouter, action)({ requestId: 'req-6', tableId: 'table-1', userId: 'player-id' }, socket);

      expect(socket.last().error).toBe('Table not found: table-1');
      expect(JSON.stringify(socket.last())).not.toContain('Loot Table');
      expect(table.draw).not.toHaveBeenCalled();
      expect(table.reset).not.toHaveBeenCalled();
    });
});

describe('roll-table', () => {
  test('draws from the table and returns drawn results', async () => {
    const table = makeTable();
    table.draw.mockResolvedValue({
      roll: { total: 2, formula: '1d2' },
      results: [{ id: 'r2', type: 0, text: 'Gem', weight: 1, range: [2, 2], drawn: true }],
    });
    (global as any).game.tables.get.mockReturnValue(table);
    const socket = makeSocket();

    await getHandler(tableRouter, 'roll-table')({ requestId: 'req-7', tableId: 'table-1' }, socket);

    expect(table.draw).toHaveBeenCalledWith({ displayChat: true });
    const msg = socket.last();
    expect(msg.type).toBe('roll-table-result');
    expect(msg.total).toBe(2);
    expect(msg.results).toHaveLength(1);
    expect(msg.results[0].text).toBe('Gem');
  });

  test('passes displayChat=false through to draw', async () => {
    const table = makeTable();
    table.draw.mockResolvedValue({ roll: { total: 1 }, results: [] });
    (global as any).game.tables.get.mockReturnValue(table);
    const socket = makeSocket();

    await getHandler(tableRouter, 'roll-table')({ requestId: 'req-8', tableId: 'table-1', displayChat: false }, socket);

    expect(table.draw).toHaveBeenCalledWith({ displayChat: false });
  });

  test('denies a non-GM user with only OBSERVER permission (draws are writes)', async () => {
    const table = makeTable({ testUserPermission: permFor({ 'gm-id': 3, 'player-id': 2 }) });
    (global as any).game.tables.get.mockReturnValue(table);
    const socket = makeSocket();

    await getHandler(tableRouter, 'roll-table')({ requestId: 'req-8b', tableId: 'table-1', userId: 'player-id' }, socket);

    expect(socket.last().error).toMatch(/permission/i);
    expect(table.draw).not.toHaveBeenCalled();
  });

  test('allows a non-GM user with OWNER permission to draw', async () => {
    const table = makeTable({ testUserPermission: permFor({ 'gm-id': 3, 'player-id': 3 }) });
    table.draw.mockResolvedValue({ roll: { total: 1, formula: '1d2' }, results: [] });
    (global as any).game.tables.get.mockReturnValue(table);
    const socket = makeSocket();

    await getHandler(tableRouter, 'roll-table')({ requestId: 'req-8c', tableId: 'table-1', userId: 'player-id' }, socket);

    expect(table.draw).toHaveBeenCalled();
    expect(socket.last().error).toBeUndefined();
  });
});

describe('create-table', () => {
  test('creates a table from top-level fields', async () => {
    const created = makeTable();
    (global as any).RollTable.create.mockResolvedValue(created);
    const socket = makeSocket();

    await getHandler(tableRouter, 'create-table')({
      requestId: 'req-9',
      name: 'Loot Table',
      formula: '1d2',
      results: [{ text: 'Gold', range: [1, 1] }],
    }, socket);

    expect((global as any).RollTable.create).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Loot Table',
      formula: '1d2',
    }));
    expect(socket.last().table.id).toBe('table-1');
  });

  test('ignores the empty data object the relay injects', async () => {
    const created = makeTable();
    (global as any).RollTable.create.mockResolvedValue(created);
    const socket = makeSocket();

    // CreateAPIRoute always adds `data: {}` to the payload when the caller
    // did not provide one: top-level fields must still win in that case.
    await getHandler(tableRouter, 'create-table')({
      requestId: 'req-9b',
      name: 'Loot Table',
      formula: '1d2',
      data: {},
    }, socket);

    expect((global as any).RollTable.create).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Loot Table',
      formula: '1d2',
    }));
    expect(socket.last().table.id).toBe('table-1');
  });

  test('requires GM when a non-GM userId is claimed', async () => {
    const socket = makeSocket();
    await getHandler(tableRouter, 'create-table')({ requestId: 'req-10', name: 'X', userId: 'player-id' }, socket);
    expect(socket.last().error).toMatch(/must be a GM/i);
    expect((global as any).RollTable.create).not.toHaveBeenCalled();
  });

  test('requires a name', async () => {
    const socket = makeSocket();
    await getHandler(tableRouter, 'create-table')({ requestId: 'req-11' }, socket);
    expect(socket.last().error).toMatch(/name/i);
  });
});

describe('update-table / delete-table', () => {
  test('update-table applies the data object', async () => {
    const table = makeTable();
    (global as any).game.tables.get.mockReturnValue(table);
    const socket = makeSocket();

    await getHandler(tableRouter, 'update-table')({
      requestId: 'req-12', tableId: 'table-1', data: { name: 'Renamed' },
    }, socket);

    expect(table.update).toHaveBeenCalledWith({ name: 'Renamed' });
    expect(socket.last().type).toBe('update-table-result');
  });

  test('update-table requires GM for non-GM userId', async () => {
    const table = makeTable();
    (global as any).game.tables.get.mockReturnValue(table);
    const socket = makeSocket();

    await getHandler(tableRouter, 'update-table')({
      requestId: 'req-13', tableId: 'table-1', data: { name: 'Nope' }, userId: 'player-id',
    }, socket);

    expect(socket.last().error).toMatch(/must be a GM/i);
    expect(table.update).not.toHaveBeenCalled();
  });

  test('delete-table deletes the table', async () => {
    const table = makeTable();
    (global as any).game.tables.get.mockReturnValue(table);
    const socket = makeSocket();

    await getHandler(tableRouter, 'delete-table')({ requestId: 'req-14', tableId: 'table-1' }, socket);

    expect(table.delete).toHaveBeenCalled();
    expect(socket.last()).toMatchObject({ type: 'delete-table-result', tableId: 'table-1' });
  });

  test('delete-table requires GM for non-GM userId', async () => {
    const table = makeTable();
    (global as any).game.tables.get.mockReturnValue(table);
    const socket = makeSocket();

    await getHandler(tableRouter, 'delete-table')({ requestId: 'req-15', tableId: 'table-1', userId: 'player-id' }, socket);

    expect(socket.last().error).toMatch(/must be a GM/i);
    expect(table.delete).not.toHaveBeenCalled();
  });
});

describe('get-table-results / reset-table', () => {
  test('get-table-results returns serialized results', async () => {
    const table = makeTable();
    (global as any).game.tables.get.mockReturnValue(table);
    const socket = makeSocket();

    await getHandler(tableRouter, 'get-table-results')({ requestId: 'req-16', tableId: 'table-1' }, socket);

    const msg = socket.last();
    expect(msg.type).toBe('get-table-results-result');
    expect(msg.results).toHaveLength(2);
    expect(msg.results[1]).toMatchObject({ id: 'r2', drawn: true });
  });

  test('reset-table calls table.reset()', async () => {
    const table = makeTable();
    (global as any).game.tables.get.mockReturnValue(table);
    const socket = makeSocket();

    await getHandler(tableRouter, 'reset-table')({ requestId: 'req-17', tableId: 'table-1' }, socket);

    expect(table.reset).toHaveBeenCalled();
    expect(socket.last()).toMatchObject({ type: 'reset-table-result', tableId: 'table-1' });
  });

  test('reset-table requires OWNER permission for claimed users', async () => {
    const table = makeTable({ testUserPermission: permFor({ 'gm-id': 3, 'player-id': 2 }) });
    (global as any).game.tables.get.mockReturnValue(table);
    const socket = makeSocket();

    await getHandler(tableRouter, 'reset-table')({ requestId: 'req-18', tableId: 'table-1', userId: 'player-id' }, socket);

    expect(socket.last().error).toBe("User 'PlayerOne' does not have permission to reset 'Loot Table'");
    expect(table.reset).not.toHaveBeenCalled();
  });
});

describe('table results from Foundry v13', () => {
  /** A v13 result: the v12 fields are getters that log a deprecation warning. */
  function modernResult(data: Record<string, any>) {
    const deprecated = jest.fn();
    const result = {
      id: 'r1', img: null, weight: 1, range: [1, 1], drawn: false, name: '', description: '', documentUuid: null,
      ...data,
      get text() { deprecated('text'); return 'from the getter'; },
      get documentId() { deprecated('documentId'); return 'from the getter'; },
      get documentCollection() { deprecated('documentCollection'); return 'from the getter'; },
    };
    return { result, deprecated };
  }

  async function resultsOf(results: any[]) {
    (global as any).game.tables.get.mockReturnValue(makeTable({ results: { size: results.length, contents: results } }));
    const socket = makeSocket();
    await getHandler(tableRouter, 'get-table-results')({ requestId: 'r', tableId: 'table-1' }, socket);
    return socket.last().results;
  }

  beforeEach(() => {
    (global as any).foundry.utils.parseUuid = (uuid: string) => {
      const parts = uuid.split('.');
      return parts[0] === 'Compendium'
        ? { collection: { metadata: { id: `${parts[1]}.${parts[2]}` } }, type: parts[3], id: parts[4] }
        : { collection: {}, type: parts[0], id: parts[1] };
    };
  });

  test('a text result keeps its name, and no deprecated getter is read', async () => {
    const { result, deprecated } = modernResult({ type: 'text', name: 'Jackpot', description: '<p>100 gp</p>' });

    const [out] = await resultsOf([result]);

    expect(out).toMatchObject({
      name: 'Jackpot', text: '<p>100 gp</p>', documentUuid: null, documentId: null, documentCollection: '',
    });
    expect(deprecated).not.toHaveBeenCalled();
  });

  test('a document result gives the collection and the id of its documentUuid', async () => {
    const world = modernResult({ type: 'document', name: 'Longsword', documentUuid: 'Item.abc' });
    const pack = modernResult({ type: 'document', name: 'Goblin', documentUuid: 'Compendium.dnd5e.monsters.Actor.xyz' });

    const [a, b] = await resultsOf([world.result, pack.result]);

    expect(a).toMatchObject({ name: 'Longsword', text: 'Longsword', documentCollection: 'Item', documentId: 'abc', documentUuid: 'Item.abc' });
    expect(b).toMatchObject({ name: 'Goblin', documentCollection: 'dnd5e.monsters', documentId: 'xyz' });
    expect(world.deprecated).not.toHaveBeenCalled();
    expect(pack.deprecated).not.toHaveBeenCalled();
  });

  test('a v12 result keeps its text, documentCollection and documentId', async () => {
    const [out] = await resultsOf([
      { id: 'r1', type: 1, text: 'Longsword', img: null, weight: 1, range: [1, 1], drawn: false, documentCollection: 'Item', documentId: 'abc' },
    ]);

    expect(out).toMatchObject({ name: null, text: 'Longsword', documentCollection: 'Item', documentId: 'abc', documentUuid: null });
  });
});
