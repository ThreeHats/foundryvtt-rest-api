/**
 * A Region behavior of type `executeScript` holds JavaScript, thus each write
 * that stores one needs the Macro rule.
 */
import { getHandler, makeSocket, permFor, setupFoundryGlobals, loggerMock, OWNER } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

const game = setupFoundryGlobals({
  game: { collections: { get: jest.fn() } },
  globals: { getDocumentClass: jest.fn() }
});

/* eslint-disable @typescript-eslint/no-var-requires */
const { writesBehaviorOfType, assertScriptBehaviorWriteAllowed } = require('../src/ts/utils/permissions');
const { router: entityRouter } = require('../src/ts/network/routers/entity');
const { router: patchRouter } = require('../src/ts/network/routers/patch');
/* eslint-enable @typescript-eslint/no-var-requires */

const SCRIPT = { type: 'executeScript', name: 'x', system: { events: ['tokenMoveIn'], source: 'game.x()' } };
const TELEPORT = { type: 'teleportToken', name: 't', system: { destination: 'Scene.s.Region.r' } };
const MACRO_KEY = ['entity:write', 'macro:write'];
const RUN_MACRO = { type: 'executeMacro', name: 'm', system: { uuid: 'Macro.m1', events: ['tokenMoveIn'] } };

const storesScriptBehavior = (document: any, data: unknown) => writesBehaviorOfType(document, data, 'executeScript');

/** The handler as `reflect` installs it, with the guard in front. */
function guarded(router: any, actionType: string) {
  const onMessageType = jest.fn();
  router.reflect({ send: jest.fn(), reserveMessageType: onMessageType });
  return onMessageType.mock.calls.find(c => c[0] === actionType)![1];
}

function makeDoc(documentName: string, source: Record<string, any> = {}, extra: Record<string, any> = {}) {
  return {
    documentName,
    uuid: `${documentName}.d1`,
    name: 'Doc',
    update: jest.fn().mockResolvedValue({}),
    toObject: jest.fn(() => JSON.parse(JSON.stringify(source))),
    testUserPermission: permFor({ 'player-id': OWNER, 'gm-id': OWNER }),
    ...extra
  };
}

function setMacroWrite(on: boolean) {
  game.settings.get = jest.fn().mockReturnValue(on);
}

/** The two macro settings, each with its own value. */
function setMacroSettings(write: boolean, execute: boolean) {
  const values: Record<string, boolean> = { allowMacroWrite: write, allowMacroExecute: execute };
  game.settings.get = jest.fn((_module: string, key: string) => values[key]);
}

beforeEach(() => {
  jest.clearAllMocks();
  setMacroWrite(true);
});

describe('storesScriptBehavior', () => {
  const region = { documentName: 'Region' };
  const scene = { documentName: 'Scene' };

  test.each([
    ['a Region with a script behavior', region, { behaviors: [TELEPORT, SCRIPT] }],
    ['a Scene with a script behavior in a region', scene, { regions: [{ name: 'r', behaviors: [SCRIPT] }] }],
    ['an array of Region data', region, [{ name: 'a' }, { behaviors: [SCRIPT] }]],
    ['a dotted key into the behaviors', region, { 'behaviors.0.type': 'executeScript' }],
    ['a replace prefix on the behaviors', region, { '==behaviors': [SCRIPT] }],
    ['a source with no type in a Region', region, { behaviors: [{ _id: 'b1', system: { source: 'x' } }] }],
    ['a dotted source with no type in a Scene', scene, { regions: [{ _id: 'r1', behaviors: [{ _id: 'b1', 'system.source': 'x' }] }] }],
    ['a new RegionBehavior', { documentName: 'RegionBehavior' }, SCRIPT],
    ['a type change of a RegionBehavior', { documentName: 'RegionBehavior', type: 'teleportToken' }, { type: 'executeScript' }],
    ['a new source for a script RegionBehavior', { documentName: 'RegionBehavior', type: 'executeScript' }, { 'system.source': 'y' }],
    ['a source with no type before a create', { documentName: 'RegionBehavior' }, { system: { source: 'y' } }]
  ])('finds %s', (_name, document, data) => {
    expect(storesScriptBehavior(document, data)).toBe(true);
  });

  test.each([
    ['a Region with a behavior of a different type', region, { behaviors: [TELEPORT] }],
    ['a Scene with no script behavior', scene, { name: 's', regions: [{ name: 'r', behaviors: [TELEPORT] }] }],
    ['data with no behaviors', { documentName: 'Actor' }, { type: 'executeScript', system: { source: 'x' } }],
    ['a copy of a behavior in flags', { documentName: 'Actor' }, { flags: { world: { behaviors: [SCRIPT] } } }],
    ['a change of a RegionBehavior of a different type', { documentName: 'RegionBehavior', type: 'teleportToken' }, { system: { destination: 'u' } }],
    ['no data', region, undefined]
  ])('does not find %s', (_name, document, data) => {
    expect(storesScriptBehavior(document, data)).toBe(false);
  });
});

describe('storesScriptBehavior: a behaviors key that is not a Region behavior', () => {
  const scene = { documentName: 'Scene', regions: new Map() };

  test.each([
    ['a token delta in a Scene', scene, { tokens: [{ _id: 't1', delta: { system: { behaviors: { aggressive: { value: 1 } } } } }] }],
    ['the system data of an Actor, with a type that is an object', { documentName: 'Actor' }, { system: { behaviors: [{ type: { value: 'calm' } }] } }],
    ['a source key in the system data of an Actor', { documentName: 'Actor' }, { 'system.behaviors.x.system.source': 'PHB' }],
    ['a behaviors key at the root of a Scene', scene, { behaviors: [SCRIPT] }],
    ['a behaviors key below the system data of a Region', { documentName: 'Region' }, { system: { behaviors: [SCRIPT] } }]
  ])('does not read %s', (_name, document, data) => {
    expect(storesScriptBehavior(document, data)).toBe(false);
  });

  test.each([
    ['the behaviors of a Region', { documentName: 'Region' }, { behaviors: { b1: { disabled: true } } }],
    ['the regions of a Scene', scene, { regions: { 0: { behaviors: [{ type: { value: 'x' } }] } } }],
    ['the scenes of an Adventure', { documentName: 'Adventure' }, { scenes: [{ regions: [{ behaviors: [{ type: ' executeScript' }] }] }] }]
  ])('still fails closed in %s', (_name, document, data) => {
    expect(storesScriptBehavior(document, data)).toBe(true);
  });
});

describe('a toggleBehavior that names a behavior that runs code', () => {
  const OP = '__$OPERATOR$__';
  const SCRIPT_UUID = 'Scene.s1.Region.r2.RegionBehavior.b2';
  const MACRO_UUID = 'Scene.s1.Region.r2.RegionBehavior.b4';
  const TELEPORT_UUID = 'Scene.s1.Region.r2.RegionBehavior.b3';
  const stored = (id: string, type: string, system: Record<string, any> = {}) => ({ id, type, _source: { _id: id, type, system } });
  const toggleOf = (system: Record<string, any>) => ({ type: 'toggleBehavior', name: 'on', system: { events: ['tokenEnter'], ...system } });
  const storedRegion = (id: string, behaviors: any[]) =>
    ({ id, documentName: 'Region', behaviors: new Map(behaviors.map(b => [b.id, b])) });
  const r2 = storedRegion('r2', [
    stored('b2', 'executeScript'), stored('b3', 'teleportToken'), stored('b4', 'executeMacro'),
    stored('t1', 'toggleBehavior', { enable: [SCRIPT_UUID], disable: [] }),
    stored('t2', 'toggleBehavior', { enable: [], disable: [TELEPORT_UUID] }),
    { id: 't3', type: 'toggleBehavior' }
  ]);
  const worldScene = { id: 's1', documentName: 'Scene', regions: new Map([['r2', r2]]) };
  const newRegion = { documentName: 'Region' };
  const typesOf = (document: any, data: unknown) =>
    ['executeScript', 'executeMacro'].filter(type => writesBehaviorOfType(document, data, type));

  let scenes: any;
  beforeEach(() => {
    scenes = game.scenes;
    game.scenes = { contents: [worldScene] };
  });
  afterEach(() => {
    game.scenes = scenes;
  });

  test.each([
    ['a new Region that enables a stored script', newRegion, { behaviors: [toggleOf({ enable: [SCRIPT_UUID] })] }, ['executeScript']],
    ['a new Region that disables a stored macro behavior', newRegion, { behaviors: [toggleOf({ disable: [MACRO_UUID] })] }, ['executeMacro']],
    ['a new Scene that names the two', { documentName: 'Scene' },
      { regions: [{ behaviors: [toggleOf({ enable: [SCRIPT_UUID], disable: [MACRO_UUID] })] }] }, ['executeScript', 'executeMacro']],
    ['a relative UUID of v14', r2, { behaviors: [toggleOf({ enable: ['.b2'] })] }, ['executeScript']],
    ['a toggle that names a stored toggle that names a script', newRegion,
      { behaviors: [toggleOf({ enable: ['Scene.s1.Region.r2.RegionBehavior.t1'] })] }, ['executeScript']],
    ['a list that is one string', newRegion, { behaviors: [toggleOf({ enable: SCRIPT_UUID })] }, ['executeScript']],
    ['a UUID in an inner array, which Foundry casts to a string', newRegion, { behaviors: [toggleOf({ enable: [[SCRIPT_UUID]] })] }, ['executeScript']],
    ['a type with a space and a dotted list key', newRegion,
      { behaviors: [{ type: ' toggleBehavior', 'system.enable': [` ${SCRIPT_UUID}`] }] }, ['executeScript']],
    ['a v14 operator object for the list', newRegion,
      { behaviors: [toggleOf({ enable: { [OP]: 'ForcedReplacement', value: [SCRIPT_UUID] } })] }, ['executeScript']],
    ['a new list for a stored toggle, with no type', r2, { behaviors: [{ _id: 't2', '==system': { enable: [MACRO_UUID] } }] }, ['executeMacro']],
    ['a change of a stored toggle that names a script', r2, { behaviors: [{ _id: 't1', disabled: false }] }, ['executeScript']],
    ['the same change through the Scene', worldScene, { regions: [{ _id: 'r2', behaviors: [{ _id: 't1', name: 'n' }] }] }, ['executeScript']],
    ['the same change of the RegionBehavior', { documentName: 'RegionBehavior', ...stored('t1', 'toggleBehavior', { enable: [SCRIPT_UUID], disable: [] }) },
      { disabled: false }, ['executeScript']],
    ['a stored toggle with lists that the scan cannot read', r2, { behaviors: [{ _id: 't3', disabled: false }] }, ['executeScript']]
  ])('finds %s', (_name, document, data, types) => {
    expect(typesOf(document, data)).toEqual(types);
  });

  test.each([
    ['a toggle that names a behavior of a different type', newRegion, { behaviors: [toggleOf({ enable: [TELEPORT_UUID], disable: [] })] }],
    ['a toggle that names nothing', newRegion, { behaviors: [toggleOf({ enable: [], disable: [] })] }],
    ['a toggle with no lists', newRegion, { behaviors: [toggleOf({})] }],
    ['a toggle that names a behavior that is not stored', newRegion, { behaviors: [toggleOf({ enable: ['Scene.s9.Region.r9.RegionBehavior.b9'] })] }],
    ['a change of a stored toggle that names no code behavior', r2, { behaviors: [{ _id: 't2', disabled: true }] }],
    ['a behavior of a different type with an enable key', newRegion, { behaviors: [{ type: 'mymod.x', system: { enable: [SCRIPT_UUID] } }] }]
  ])('does not find %s', (_name, document, data) => {
    expect(typesOf(document, data)).toEqual([]);
  });

  test('create-canvas-document data with canvas:write only is refused, and a plain toggle passes', () => {
    setMacroSettings(false, false);
    const request = { _scopes: ['canvas:write'] };
    const write = (system: Record<string, any>) =>
      () => assertScriptBehaviorWriteAllowed(newRegion, { name: 'r', behaviors: [toggleOf(system)] }, request);
    expect(write({ enable: [SCRIPT_UUID] })).toThrow(/'Allow Macro Creation\/Editing'/);
    expect(write({ disable: [MACRO_UUID] })).toThrow(/'Allow Macro Execution'/);
    expect(write({ enable: [TELEPORT_UUID] })).not.toThrow();
    setMacroSettings(true, true);
    expect(write({ enable: [SCRIPT_UUID] })).toThrow(/macro:write scope is required/);
  });
});

describe('a stored code behavior that a write sends back with no change', () => {
  const OP = '__$OPERATOR$__';
  const SOURCE = {
    _id: 'b2', name: 'trap', type: 'executeScript', disabled: true,
    system: { events: ['tokenEnter'], source: 'game.x()' }, flags: {}
  };
  const MACRO_SOURCE = { _id: 'b4', name: 'm', type: 'executeMacro', disabled: false, system: { uuid: 'Macro.m1', events: [] }, flags: {} };
  const copy = (value: any) => JSON.parse(JSON.stringify(value));
  const behavior = (source: any) => ({ id: source._id, documentName: 'RegionBehavior', type: source.type, _source: source });
  const regionOf = (id: string, sources: any[]) =>
    ({ id, documentName: 'Region', behaviors: new Map(sources.map(s => [s._id, behavior(s)])) });
  const r1 = regionOf('r1', []);
  const r2 = regionOf('r2', [SOURCE, MACRO_SOURCE]);
  const scene = { documentName: 'Scene', regions: new Map([['r1', r1], ['r2', r2]]) };
  const typesOf = (document: any, data: unknown) =>
    ['executeScript', 'executeMacro'].filter(type => writesBehaviorOfType(document, data, type));
  const inScene = (entry: any, region: Record<string, any> = { _id: 'r2' }) =>
    ({ name: 'renamed', regions: [{ ...region, behaviors: [entry] }] });

  test.each([
    ['a full Scene', scene, { name: 'renamed', regions: [{ _id: 'r1', behaviors: [] }, { _id: 'r2', name: 'r', behaviors: [copy(SOURCE), copy(MACRO_SOURCE)] }] }],
    ['a full Region', r2, { name: 'r', behaviors: [copy(SOURCE), copy(MACRO_SOURCE)] }],
    ['the RegionBehavior itself', behavior(SOURCE), copy(SOURCE)],
    ['an entry with some of the keys', r2, { behaviors: [{ _id: 'b2', type: 'executeScript', system: copy(SOURCE.system) }] }],
    ['an entry with the id only', scene, inScene({ _id: 'b2' })],
    ['regions as an object with an index key', scene, { regions: { 0: { _id: 'r2', behaviors: { 0: copy(SOURCE) } } } }]
  ])('%s passes', (_name, document, data) => {
    expect(typesOf(document, data)).toEqual([]);
  });

  test.each([
    ['a new value of disabled', r2, { behaviors: [{ ...copy(SOURCE), disabled: false }] }],
    ['a new source', r2, { behaviors: [{ ...copy(SOURCE), system: { ...SOURCE.system, source: 'evil()' } }] }],
    ['a new event', scene, inScene({ ...copy(SOURCE), system: { ...SOURCE.system, events: ['tokenEnter', 'tokenExit'] } })],
    ['a new name', behavior(SOURCE), { ...copy(SOURCE), name: 'n' }],
    ['a system with fewer keys', r2, { behaviors: [{ _id: 'b2', system: { source: 'game.x()' } }] }],
    ['a dotted key in the entry', r2, { behaviors: [{ _id: 'b2', 'system.source': 'game.x()' }] }],
    ['a prefix on a key of the entry', r2, { behaviors: [{ ...copy(SOURCE), '==disabled': true }] }],
    ['a prefix on the behaviors key', r2, { '==behaviors': [copy(SOURCE)] }],
    ['a v14 operator object for the entry', r2, { behaviors: [{ [OP]: 'ForcedReplacement', value: copy(SOURCE) }] }],
    ['a v14 operator object for a value', r2, { behaviors: [{ ...copy(SOURCE), disabled: { [OP]: 'ForcedReplacement', value: true } }] }],
    ['a second key that writes to the entry', r2, { behaviors: [copy(SOURCE)], 'behaviors.0.disabled': false }],
    ['an id that is not stored', r2, { behaviors: [{ ...copy(SOURCE), _id: 'b9' }] }],
    ['an entry with no id', r2, { behaviors: [{ type: 'executeScript', system: copy(SOURCE.system) }] }],
    ['the entry below a different Region, which Foundry stores as a copy', scene, inScene(copy(SOURCE), { _id: 'r1' })],
    ['the entry below a Region with no id', scene, inScene(copy(SOURCE), { name: 'new' })],
    ['a second key for the id of the Region', scene, { ...inScene(copy(SOURCE)), 'regions.0._id': 'r1' }],
    ['a Scene before a create', { documentName: 'Scene' }, inScene(copy(SOURCE))]
  ])('%s needs the rule', (_name, document, data) => {
    expect(typesOf(document, data)).toEqual(['executeScript']);
  });

  test('update writes a full Scene back with entity:write only, and refuses a change of the script', async () => {
    setMacroSettings(false, false);
    const doc = makeDoc('Scene', {}, { regions: scene.regions });
    (global as any).fromUuid = jest.fn().mockResolvedValue(doc);
    const send = async (entry: any) => {
      const socket = makeSocket();
      const data = { name: 'renamed', regions: [{ _id: 'r2', behaviors: [entry, copy(MACRO_SOURCE)] }] };
      await guarded(entityRouter, 'update')({ requestId: 'r', uuid: 'Scene.d1', _scopes: ['entity:write'], data }, socket);
      return socket.last();
    };

    expect((await send(copy(SOURCE))).error).toBeUndefined();
    expect(doc.update).toHaveBeenCalledTimes(1);

    expect((await send({ ...copy(SOURCE), disabled: false })).error).toMatch(/'Allow Macro Creation\/Editing'/);
    expect(doc.update).toHaveBeenCalledTimes(1);
  });
});

describe('storesScriptBehavior: each form that Foundry stores as executeScript', () => {
  const region = { documentName: 'Region' };
  const scene = { documentName: 'Scene' };
  const newBehavior = { documentName: 'RegionBehavior' };
  const teleport = { documentName: 'RegionBehavior', type: 'teleportToken' };
  const storedScript = { documentName: 'RegionBehavior', type: 'executeScript' };
  const OP = '__$OPERATOR$__';
  const system = { source: 'x()' };

  test.each([
    ['a type with a space in front', region, { behaviors: [{ type: ' executeScript', system }] }],
    ['a type with a line feed, in a Scene', scene, { regions: [{ behaviors: [{ type: 'executeScript\n', system }] }] }],
    ['a type with a space at the end, on a new behavior', newBehavior, { type: 'executeScript ', system }],
    ['a type with a tab and no source', teleport, { type: '\texecuteScript' }],
    ['a type in an array, which Foundry casts to a string', teleport, { type: ['executeScript'] }],
    ['a type that is an object', teleport, { type: { toString: 'executeScript' } }],
    ['a second type key with == (v12 ignores it)', region, { behaviors: [{ type: 'executeScript', '==type': 'x', system }] }],
    ['a == type key only (v13 and v14 apply it)', teleport, { '==type': 'executeScript' }],
    ['a -= type key (v12 ignores it) with a source', storedScript, { '-=type': 'x', 'system.source': 'y()' }],
    ['a dotted type key with a space in the value', region, { 'behaviors.0.type': 'executeScript ' }],
    ['a v14 operator object for the type', teleport, { type: { [OP]: 'ForcedReplacement', value: 'executeScript' } }],
    ['a v14 operator object for system', storedScript, { system: { [OP]: 'ForcedReplacement', value: { source: 'y()' } } }],
    ['a v14 operator object for system, through the Region', region,
      { behaviors: [{ _id: 'b1', system: { [OP]: 'ForcedReplacement', value: { source: 'y()' } } }] }],
    ['a v14 operator object for the behaviors', region, { behaviors: { [OP]: 'ForcedReplacement', value: [{ type: 'executeScript' }] } }],
    ['a v14 operator object for a behavior entry', region, { behaviors: [{ [OP]: 'ForcedReplacement', value: { type: 'executeScript' } }] }],
    ['a v14 operator object for the regions of a Scene', scene,
      { regions: { [OP]: 'ForcedReplacement', value: [{ behaviors: [{ type: ' executeScript' }] }] } }],
    ['an operator object that v12 and v13 read as the entry itself', region,
      { behaviors: [{ [OP]: 'ForcedReplacement', value: {}, type: 'executeScript', system }] }],
    ['a == system key with a source', storedScript, { '==system': { source: 'y()' } }],
    ['a source on a behavior with a different type in the data', region, { behaviors: [{ type: 'teleportToken', system }] }]
  ])('finds %s', (_name, document, data) => {
    expect(storesScriptBehavior(document, data)).toBe(true);
  });

  test.each([
    ['a type with spaces that is not the script type', region, { behaviors: [{ type: ' teleportToken ', system: { destination: 'u' } }] }],
    ['a v14 operator object for the system of a different type', teleport,
      { system: { [OP]: 'ForcedReplacement', value: { destination: 'u' } } }],
    ['a == system key of a different type', teleport, { '==system': { destination: 'u' } }],
    ['a -= key that removes a behavior field', teleport, { 'system.-=destination': null }],
    ['an operator object outside the behaviors', scene, { grid: { [OP]: 'ForcedReplacement', value: { size: 100 } } }]
  ])('does not find %s', (_name, document, data) => {
    expect(storesScriptBehavior(document, data)).toBe(false);
  });
});

describe('storesScriptBehavior: a write to a stored script behavior', () => {
  const storedScript = { documentName: 'RegionBehavior', type: 'executeScript' };
  const behaviors = () => new Map<string, any>([
    ['b1', { id: 'b1', type: 'executeScript' }],
    ['b2', { id: 'b2', type: 'teleportToken' }]
  ]);
  const region = { documentName: 'Region', behaviors: behaviors() };
  const scene = {
    documentName: 'Scene',
    regions: new Map<string, any>([['r0', { id: 'r0', behaviors: new Map() }], ['r1', { id: 'r1', behaviors: behaviors() }]])
  };
  const regionStub = { documentName: 'Region' };

  test.each([
    ['the disabled flag of a script RegionBehavior', storedScript, { disabled: false }],
    ['the name of a script RegionBehavior', storedScript, { name: 'n' }],
    ['the events of a script RegionBehavior', storedScript, { system: { events: ['behaviorActivated'] } }],
    ['a removed field of a script RegionBehavior', storedScript, { 'system.-=events': null }],
    ['an empty system for a script RegionBehavior', storedScript, { system: {} }],
    ['a script RegionBehavior that changes to a different type', storedScript, { type: 'pauseGame' }],
    ['the disabled flag through the Region', region, { behaviors: [{ _id: 'b1', disabled: false }] }],
    ['the events through the Region, with a dotted key', region, { behaviors: [{ _id: 'b1', 'system.events': ['tokenExit'] }] }],
    ['a retype through the Region', region, { behaviors: [{ _id: 'b1', type: 'teleportToken' }] }],
    ['an entry with the id only', region, { behaviors: [{ _id: 'b1' }] }],
    ['an id with a space, which Foundry trims', region, { behaviors: [{ _id: ' b1', disabled: false }] }],
    ['an id with a == prefix', region, { behaviors: [{ '==_id': 'b1', disabled: false }] }],
    ['an id as a key of the behaviors', region, { 'behaviors.b1.disabled': false }],
    ['an id that is not stored, with no type', region, { behaviors: [{ _id: 'zz', disabled: false }] }],
    ['the name through the Scene', scene, { regions: [{ _id: 'r1', behaviors: [{ _id: 'b1', name: 'n' }] }] }],
    ['the name through the Scene with a wrong region id', scene, { regions: [{ _id: 'r0', behaviors: [{ _id: 'b1', name: 'n' }] }] }],
    ['an id with no type when the Region gives no behaviors', regionStub, { behaviors: [{ _id: 'b9', disabled: false }] }],
    ['an id with a type that has a prefix when the Region gives no behaviors', regionStub,
      { behaviors: [{ _id: 'b9', '==type': 'teleportToken', disabled: false }] }],
    ['an id with no type before a Scene create', { documentName: 'Scene' }, { regions: [{ behaviors: [{ _id: 'b9', disabled: false }] }] }]
  ])('finds %s', (_name, document, data) => {
    expect(storesScriptBehavior(document, data)).toBe(true);
  });

  test.each([
    ['a write to a stored behavior of a different type', region, { behaviors: [{ _id: 'b2', disabled: true, 'system.destination': 'u' }] }],
    ['the same through the Scene', scene, { regions: [{ _id: 'r1', behaviors: [{ _id: 'b2', name: 'n' }] }] }],
    ['a Region write that names no behavior', region, { name: 'r', shapes: [] }],
    ['a Scene write that names no behavior', scene, { regions: [{ _id: 'r1', name: 'r' }] }],
    ['an empty behaviors list, which deletes nothing and writes nothing', region, { behaviors: [] }],
    ['an id with a plain type when the Region gives no behaviors', regionStub, { behaviors: [{ _id: 'b9', type: 'teleportToken' }] }],
    ['an empty write to a script RegionBehavior', storedScript, {}]
  ])('does not find %s', (_name, document, data) => {
    expect(storesScriptBehavior(document, data)).toBe(false);
  });
});

describe('assertScriptBehaviorWriteAllowed', () => {
  const region = { documentName: 'Region' };
  const data = { behaviors: [SCRIPT] };

  test('refuses when the macro setting is off', () => {
    setMacroWrite(false);
    expect(() => assertScriptBehaviorWriteAllowed(region, data, { _scopes: MACRO_KEY }))
      .toThrow(/'executeScript' is disabled in the REST API module settings.*'Allow Macro Creation\/Editing'/);
  });

  test('refuses a key with no macro:write scope', () => {
    expect(() => assertScriptBehaviorWriteAllowed(region, data, { _scopes: ['entity:write', 'canvas:write'] }))
      .toThrow(/macro:write scope is required to write a Region behavior of type 'executeScript'/);
    expect(() => assertScriptBehaviorWriteAllowed(region, data, {})).toThrow(/macro:write scope is required/);
  });

  test('refuses a request bound to a player, and one bound to an unknown user', () => {
    expect(() => assertScriptBehaviorWriteAllowed(region, data, { _scopes: MACRO_KEY, userId: 'player-id' }))
      .toThrow(/User 'PlayerOne' must be a GM to write a Region behavior of type 'executeScript'/);
    expect(() => assertScriptBehaviorWriteAllowed(region, data, { _scopes: MACRO_KEY, userId: 'nobody' }))
      .toThrow(/User 'nobody' must be a GM/);
  });

  test('passes with the setting and the scope, with no user or with a GM', () => {
    expect(() => assertScriptBehaviorWriteAllowed(region, data, { _scopes: MACRO_KEY })).not.toThrow();
    expect(() => assertScriptBehaviorWriteAllowed(region, data, { _scopes: MACRO_KEY, userId: 'gm-id' })).not.toThrow();
  });

  test('a write with no script behavior needs no setting and no scope', () => {
    setMacroWrite(false);
    expect(() => assertScriptBehaviorWriteAllowed(region, { behaviors: [TELEPORT] }, { userId: 'player-id' }))
      .not.toThrow();
  });
});

describe('a behavior of type executeMacro needs the macro-execute rule', () => {
  const region = { documentName: 'Region' };
  const storedMacro = { documentName: 'RegionBehavior', type: 'executeMacro' };
  const regionWithMacro = { documentName: 'Region', behaviors: new Map([['m1', { id: 'm1', type: 'executeMacro' }]]) };
  const EXECUTE_KEY = ['entity:write', 'macro:execute'];
  const OP = '__$OPERATOR$__';
  const data = { behaviors: [RUN_MACRO] };

  test.each([
    ['a new behavior in a Region', region, data],
    ['a new behavior in a Scene', { documentName: 'Scene' }, { regions: [{ behaviors: [RUN_MACRO] }] }],
    ['a type with a space', region, { behaviors: [{ type: ' executeMacro', system: { uuid: 'Macro.m1' } }] }],
    ['a == type key', { documentName: 'RegionBehavior', type: 'teleportToken' }, { '==type': 'executeMacro' }],
    ['a v14 operator object for the type', region, { behaviors: [{ type: { [OP]: 'ForcedReplacement', value: 'executeMacro' } }] }],
    ['a new macro uuid for a stored behavior', storedMacro, { 'system.uuid': 'Macro.m2' }],
    ['the disabled flag of a stored behavior', storedMacro, { disabled: false }],
    ['the events of a stored behavior through its Region', regionWithMacro, { behaviors: [{ _id: 'm1', 'system.events': ['tokenExit'] }] }]
  ])('finds %s', (_name, document, writeData) => {
    expect(writesBehaviorOfType(document, writeData, 'executeMacro')).toBe(true);
  });

  test('does not find a behavior of a different type, and a script is not a macro behavior', () => {
    expect(writesBehaviorOfType(region, { behaviors: [TELEPORT] }, 'executeMacro')).toBe(false);
    expect(writesBehaviorOfType(region, { behaviors: [SCRIPT] }, 'executeMacro')).toBe(false);
    expect(writesBehaviorOfType(region, data, 'executeScript')).toBe(false);
  });

  test('refuses when the Allow Macro Execution setting is off, also with macro:write and its setting', () => {
    setMacroSettings(true, false);
    expect(() => assertScriptBehaviorWriteAllowed(region, data, { _scopes: [...EXECUTE_KEY, 'macro:write'] }))
      .toThrow(/'executeMacro' is disabled in the REST API module settings.*'Allow Macro Execution'/);
  });

  test('refuses a key with no macro:execute scope', () => {
    setMacroSettings(true, true);
    expect(() => assertScriptBehaviorWriteAllowed(region, data, { _scopes: MACRO_KEY }))
      .toThrow(/macro:execute scope is required to write a Region behavior of type 'executeMacro'/);
  });

  test('refuses a request bound to a player, accepts a GM and a request with no user', () => {
    setMacroSettings(false, true);
    expect(() => assertScriptBehaviorWriteAllowed(region, data, { _scopes: EXECUTE_KEY, userId: 'player-id' }))
      .toThrow(/User 'PlayerOne' must be a GM to write a Region behavior of type 'executeMacro'/);
    expect(() => assertScriptBehaviorWriteAllowed(region, data, { _scopes: EXECUTE_KEY, userId: 'gm-id' })).not.toThrow();
    expect(() => assertScriptBehaviorWriteAllowed(region, data, { _scopes: EXECUTE_KEY })).not.toThrow();
  });

  test('a write with the two types needs the two rules', () => {
    setMacroSettings(true, true);
    const both = { behaviors: [SCRIPT, RUN_MACRO] };
    expect(() => assertScriptBehaviorWriteAllowed(region, both, { _scopes: MACRO_KEY })).toThrow(/macro:execute scope is required/);
    expect(() => assertScriptBehaviorWriteAllowed(region, both, { _scopes: EXECUTE_KEY })).toThrow(/macro:write scope is required/);
    expect(() => assertScriptBehaviorWriteAllowed(region, both, { _scopes: [...MACRO_KEY, 'macro:execute'] })).not.toThrow();
  });

  test('update refuses the behavior with entity:write only, and writes it with the rule', async () => {
    setMacroSettings(false, true);
    const doc = makeDoc('Region');
    (global as any).fromUuid = jest.fn().mockResolvedValue(doc);
    const socket = makeSocket();
    const update = guarded(entityRouter, 'update');

    await update({ requestId: 'm1', uuid: doc.uuid, data, _scopes: ['entity:write'] }, socket);
    expect(socket.last().error).toMatch(/macro:execute scope is required/);
    expect(doc.update).not.toHaveBeenCalled();

    await update({ requestId: 'm2', uuid: doc.uuid, data, _scopes: EXECUTE_KEY }, socket);
    expect(socket.last().error).toBeUndefined();
    expect(doc.update).toHaveBeenCalledWith(data);
  });

  test('update refuses a new macro uuid for a stored behavior while the setting is off', async () => {
    setMacroSettings(true, false);
    const behavior = makeDoc('RegionBehavior', {}, { type: 'executeMacro' });
    (global as any).fromUuid = jest.fn().mockResolvedValue(behavior);
    const socket = makeSocket();

    await guarded(entityRouter, 'update')(
      { requestId: 'm3', uuid: behavior.uuid, data: { 'system.uuid': 'Macro.m2' }, _scopes: EXECUTE_KEY }, socket
    );

    expect(socket.last().error).toMatch(/'Allow Macro Execution'/);
    expect(behavior.update).not.toHaveBeenCalled();
  });

  test('apply-patch refuses a retype to executeMacro without macro:execute', async () => {
    setMacroSettings(true, true);
    const behavior = makeDoc('RegionBehavior', { _id: 'b', type: 'teleportToken', system: {} }, { type: 'teleportToken' });
    (global as any).fromUuid = jest.fn().mockResolvedValue(behavior);
    const socket = makeSocket();

    await getHandler(patchRouter, 'apply-patch')({
      requestId: 'm4', uuid: 'Scene.s.Region.r.RegionBehavior.b', _scopes: MACRO_KEY,
      operations: [{ op: 'replace', path: '/type', value: 'executeMacro' }]
    }, socket);

    expect(socket.last().error).toMatch(/macro:execute scope is required/);
    expect(behavior.update).not.toHaveBeenCalled();
  });
});

describe('update', () => {
  const update = getHandler(entityRouter, 'update');

  test('refuses a script behavior in Region data without macro:write', async () => {
    const region = makeDoc('Region');
    (global as any).fromUuid = jest.fn().mockResolvedValue(region);
    const socket = makeSocket();

    await update({ requestId: 'u1', uuid: 'Scene.s.Region.r', data: { behaviors: [SCRIPT] }, _scopes: ['entity:write'] }, socket);

    expect(socket.last().error).toMatch(/macro:write scope is required/);
    expect(region.update).not.toHaveBeenCalled();
  });

  test('refuses a script behavior in Scene data while the macro setting is off', async () => {
    setMacroWrite(false);
    const scene = makeDoc('Scene');
    (global as any).fromUuid = jest.fn().mockResolvedValue(scene);
    const socket = makeSocket();

    await update({
      requestId: 'u2', uuid: 'Scene.s', data: { regions: [{ _id: 'r1', behaviors: [SCRIPT] }] }, _scopes: MACRO_KEY
    }, socket);

    expect(socket.last().error).toMatch(/'Allow Macro Creation\/Editing'/);
    expect(scene.update).not.toHaveBeenCalled();
  });

  test('refuses a new source for a script RegionBehavior without macro:write', async () => {
    const behavior = makeDoc('RegionBehavior', {}, { type: 'executeScript' });
    (global as any).fromUuid = jest.fn().mockResolvedValue(behavior);
    const socket = makeSocket();

    await update({
      requestId: 'u3', uuid: 'Scene.s.Region.r.RegionBehavior.b', data: { 'system.source': 'y' }, _scopes: ['entity:write']
    }, socket);

    expect(socket.last().error).toMatch(/macro:write scope is required/);
    expect(behavior.update).not.toHaveBeenCalled();
  });

  test('refuses a player who owns the Region, with the setting and the scope', async () => {
    const region = makeDoc('Region');
    (global as any).fromUuid = jest.fn().mockResolvedValue(region);
    const socket = makeSocket();

    await update({
      requestId: 'u4', uuid: 'Scene.s.Region.r', userId: 'player-id', data: { behaviors: [SCRIPT] }, _scopes: MACRO_KEY
    }, socket);

    expect(socket.last().error).toMatch(/must be a GM to write a Region behavior/);
    expect(region.update).not.toHaveBeenCalled();
  });

  test('writes a script behavior with the setting and the scope', async () => {
    const region = makeDoc('Region');
    (global as any).fromUuid = jest.fn().mockResolvedValue(region);
    const socket = makeSocket();

    await update({ requestId: 'u5', uuid: 'Scene.s.Region.r', data: { behaviors: [SCRIPT] }, _scopes: MACRO_KEY }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(region.update).toHaveBeenCalledWith({ behaviors: [SCRIPT] });
  });

  test('a behavior of a different type and a write with no behavior do not change', async () => {
    setMacroWrite(false);
    const region = makeDoc('Region');
    (global as any).fromUuid = jest.fn().mockResolvedValue(region);
    const socket = makeSocket();

    await update({ requestId: 'u6', uuid: 'Scene.s.Region.r', data: { behaviors: [TELEPORT] }, _scopes: ['entity:write'] }, socket);
    await update({ requestId: 'u7', uuid: 'Scene.s.Region.r', userId: 'player-id', data: { name: 'n' }, _scopes: ['entity:write'] }, socket);

    expect(socket.send.mock.calls.map(c => c[0].error)).toEqual([undefined, undefined]);
    expect(region.update).toHaveBeenCalledTimes(2);
  });

  test('the guard of reflect refuses before the handler runs', async () => {
    const region = makeDoc('Region');
    (global as any).fromUuid = jest.fn().mockResolvedValue(region);
    const socket = makeSocket();

    await guarded(entityRouter, 'update')(
      { requestId: 'u8', uuid: 'Scene.s.Region.r', data: { behaviors: [SCRIPT] }, _scopes: ['entity:write'] }, socket
    );

    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(socket.last().error).toMatch(/macro:write scope is required/);
    expect((global as any).fromUuid).toHaveBeenCalledTimes(1);
  });
});

describe('create', () => {
  const create = getHandler(entityRouter, 'create');
  let createDoc: jest.Mock;

  beforeEach(() => {
    createDoc = jest.fn().mockResolvedValue({ uuid: 'Scene.new', toObject: () => ({}) });
    (global as any).getDocumentClass = jest.fn().mockReturnValue({ create: createDoc });
  });

  test('refuses a Scene with a script behavior without macro:write', async () => {
    const socket = makeSocket();

    await create({
      requestId: 'c1', entityType: 'Scene',
      data: { name: 's', regions: [{ name: 'r', shapes: [], behaviors: [SCRIPT] }] },
      _scopes: ['entity:write']
    }, socket);

    expect(socket.last().error).toMatch(/macro:write scope is required/);
    expect(createDoc).not.toHaveBeenCalled();
  });

  test('refuses a RegionBehavior of the script type while the macro setting is off', async () => {
    setMacroWrite(false);
    const socket = makeSocket();

    await create({ requestId: 'c2', entityType: 'RegionBehavior', data: SCRIPT, _scopes: MACRO_KEY }, socket);

    expect(socket.last().error).toMatch(/'Allow Macro Creation\/Editing'/);
    expect(createDoc).not.toHaveBeenCalled();
  });

  test('creates a Scene with a script behavior with the setting and the scope', async () => {
    const socket = makeSocket();

    await create({
      requestId: 'c3', entityType: 'Scene', data: { name: 's', regions: [{ behaviors: [SCRIPT] }] }, _scopes: MACRO_KEY
    }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(createDoc).toHaveBeenCalledTimes(1);
  });

  test('a Scene with a behavior of a different type does not change', async () => {
    setMacroWrite(false);
    const socket = makeSocket();

    await create({
      requestId: 'c4', entityType: 'Scene', data: { name: 's', regions: [{ behaviors: [TELEPORT] }] }, _scopes: ['entity:write']
    }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(createDoc).toHaveBeenCalledTimes(1);
  });

  test('the guard of reflect refuses before the handler runs', async () => {
    const socket = makeSocket();

    await guarded(entityRouter, 'create')({
      requestId: 'c5', entityType: 'Scene', data: { regions: [{ behaviors: [SCRIPT] }] }, _scopes: ['entity:write']
    }, socket);

    // The handler adds a `message` key to its own refusal.
    expect(socket.last()).toEqual({
      type: 'create-result', requestId: 'c5', error: expect.stringMatching(/macro:write scope is required/)
    });
  });
});

describe('apply-patch', () => {
  const patch = getHandler(patchRouter, 'apply-patch');

  test('refuses a pointer into the behaviors of a Region', async () => {
    const region = makeDoc('Region', { _id: 'r', name: 'r', behaviors: [] });
    (global as any).fromUuid = jest.fn().mockResolvedValue(region);
    const socket = makeSocket();

    await patch({
      requestId: 'p1', uuid: 'Scene.s.Region.r', _scopes: MACRO_KEY,
      operations: [{ op: 'add', path: '/behaviors/-', value: SCRIPT }]
    }, socket);

    expect(socket.last().error).toMatch(/targets the embedded collection "behaviors"/);
    expect(region.update).not.toHaveBeenCalled();
  });

  test('refuses a first token with a dot that reaches the behaviors', async () => {
    const region = makeDoc('Region', { _id: 'r', name: 'r', behaviors: [] });
    (global as any).fromUuid = jest.fn().mockResolvedValue(region);
    const socket = makeSocket();

    await patch({
      requestId: 'p2', uuid: 'Scene.s.Region.r', _scopes: ['entity:write'],
      operations: [{ op: 'add', path: '/behaviors.0', value: SCRIPT }]
    }, socket);

    // apply-patch refuses each first token with a dot, before the script scan.
    expect(socket.last().error).toMatch(/is not a document key/);
    expect(region.update).not.toHaveBeenCalled();
  });

  test('refuses a patch that makes a RegionBehavior a script without macro:write', async () => {
    const behavior = makeDoc('RegionBehavior', { _id: 'b', type: 'teleportToken', system: {} }, { type: 'teleportToken' });
    (global as any).fromUuid = jest.fn().mockResolvedValue(behavior);
    const socket = makeSocket();

    await patch({
      requestId: 'p3', uuid: 'Scene.s.Region.r.RegionBehavior.b', _scopes: ['entity:write'],
      operations: [{ op: 'replace', path: '/type', value: 'executeScript' }]
    }, socket);

    expect(socket.last().error).toMatch(/macro:write scope is required/);
    expect(behavior.update).not.toHaveBeenCalled();
  });

  test('refuses a new source for a script RegionBehavior while the macro setting is off', async () => {
    setMacroWrite(false);
    const source = { _id: 'b', type: 'executeScript', system: { events: [], source: 'old()' } };
    const behavior = makeDoc('RegionBehavior', source, { type: 'executeScript' });
    (global as any).fromUuid = jest.fn().mockResolvedValue(behavior);
    const socket = makeSocket();

    await patch({
      requestId: 'p4', uuid: 'Scene.s.Region.r.RegionBehavior.b', _scopes: MACRO_KEY,
      operations: [{ op: 'replace', path: '/system/source', value: 'new()' }]
    }, socket);

    expect(socket.last().error).toMatch(/'Allow Macro Creation\/Editing'/);
    expect(behavior.update).not.toHaveBeenCalled();
  });

  test('patches the source with the setting and the scope', async () => {
    const source = { _id: 'b', type: 'executeScript', system: { events: [], source: 'old()' } };
    const behavior = makeDoc('RegionBehavior', source, { type: 'executeScript' });
    (global as any).fromUuid = jest.fn().mockResolvedValue(behavior);
    const socket = makeSocket();

    await patch({
      requestId: 'p5', uuid: 'Scene.s.Region.r.RegionBehavior.b', _scopes: MACRO_KEY,
      operations: [{ op: 'replace', path: '/system/source', value: 'new()' }]
    }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(behavior.update).toHaveBeenCalledWith(
      { system: { events: [], source: 'new()' } }, { recursive: false, diff: false }
    );
  });

  test('a patch of a behavior of a different type does not change', async () => {
    setMacroWrite(false);
    const teleport = makeDoc('RegionBehavior', { _id: 'b', type: 'teleportToken', system: { choice: false } }, { type: 'teleportToken' });
    const socket = makeSocket();

    (global as any).fromUuid = jest.fn().mockResolvedValue(teleport);
    await patch({
      requestId: 'p6', uuid: 'Scene.s.Region.r.RegionBehavior.b', _scopes: ['entity:write'],
      operations: [{ op: 'replace', path: '/system/choice', value: true }]
    }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(teleport.update).toHaveBeenCalledTimes(1);
  });

  test('a patch of the name or the events of a stored script needs the rule, a test operation does not', async () => {
    const source = { _id: 'c', type: 'executeScript', name: 'a', system: { events: [], source: 'x' } };
    const script = makeDoc('RegionBehavior', source, { type: 'executeScript' });
    (global as any).fromUuid = jest.fn().mockResolvedValue(script);
    const socket = makeSocket();
    const send = (operations: any[]) => patch({
      requestId: 'p7', uuid: 'Scene.s.Region.r.RegionBehavior.c', _scopes: ['entity:write'], operations
    }, socket);

    await send([{ op: 'replace', path: '/name', value: 'b' }]);
    expect(socket.last().error).toMatch(/macro:write scope is required/);
    await send([{ op: 'add', path: '/system/events/-', value: 'behaviorActivated' }]);
    expect(socket.last().error).toMatch(/macro:write scope is required/);
    await send([{ op: 'test', path: '/name', value: 'a' }]);
    expect(socket.last().error).toBeUndefined();
    expect(script.update).not.toHaveBeenCalled();
  });
});

describe('the routes refuse a form that Foundry cleans to executeScript', () => {
  const SPACED = { type: ' executeScript', name: 'x', system: { events: ['tokenMoveIn'], source: 'game.x()' } };

  test('update refuses a type with a space, with entity:write only and the macro setting off', async () => {
    setMacroWrite(false);
    const region = makeDoc('Region');
    (global as any).fromUuid = jest.fn().mockResolvedValue(region);
    const socket = makeSocket();

    await guarded(entityRouter, 'update')(
      { requestId: 'f1', uuid: 'Scene.s.Region.r', data: { behaviors: [SPACED] }, _scopes: ['entity:write'] }, socket
    );

    expect(socket.last().error).toMatch(/'Allow Macro Creation\/Editing'/);
    expect(region.update).not.toHaveBeenCalled();
  });

  test('create refuses a Scene with the same form', async () => {
    const createDoc = jest.fn();
    (global as any).getDocumentClass = jest.fn().mockReturnValue({ create: createDoc });
    const socket = makeSocket();

    await getHandler(entityRouter, 'create')({
      requestId: 'f2', entityType: 'Scene', data: { name: 's', regions: [{ behaviors: [SPACED] }] }, _scopes: ['entity:write']
    }, socket);

    expect(socket.last().error).toMatch(/macro:write scope is required/);
    expect(createDoc).not.toHaveBeenCalled();
  });

  test('apply-patch refuses a retype with a space and a new system', async () => {
    const behavior = makeDoc('RegionBehavior', { _id: 'b', type: 'teleportToken', system: {} }, { type: 'teleportToken' });
    (global as any).fromUuid = jest.fn().mockResolvedValue(behavior);
    const socket = makeSocket();

    await getHandler(patchRouter, 'apply-patch')({
      requestId: 'f3', uuid: 'Scene.s.Region.r.RegionBehavior.b', _scopes: ['entity:write'],
      operations: [{ op: 'replace', path: '/type', value: ' executeScript' }, { op: 'replace', path: '/system', value: { source: 'x()' } }]
    }, socket);

    expect(socket.last().error).toMatch(/macro:write scope is required/);
    expect(behavior.update).not.toHaveBeenCalled();
  });

  test('update refuses a v14 operator object for the system of a stored script', async () => {
    const behavior = makeDoc('RegionBehavior', {}, { type: 'executeScript' });
    (global as any).fromUuid = jest.fn().mockResolvedValue(behavior);
    const socket = makeSocket();

    await getHandler(entityRouter, 'update')({
      requestId: 'f4', uuid: 'Scene.s.Region.r.RegionBehavior.b', _scopes: ['entity:write'],
      data: { system: { __$OPERATOR$__: 'ForcedReplacement', value: { source: 'y()' } } }
    }, socket);

    expect(socket.last().error).toMatch(/macro:write scope is required/);
    expect(behavior.update).not.toHaveBeenCalled();
  });
});

describe('the routes gate a write to a stored script behavior', () => {
  const storedBehaviors = () => new Map<string, any>([
    ['b1', { id: 'b1', type: 'executeScript' }],
    ['b2', { id: 'b2', type: 'teleportToken' }]
  ]);

  test('update of the disabled flag of a script RegionBehavior needs the rule', async () => {
    const behavior = makeDoc('RegionBehavior', {}, { type: 'executeScript' });
    (global as any).fromUuid = jest.fn().mockResolvedValue(behavior);
    const socket = makeSocket();
    const update = guarded(entityRouter, 'update');

    await update({ requestId: 's1', uuid: behavior.uuid, data: { disabled: false }, _scopes: ['entity:write'] }, socket);
    expect(socket.last().error).toMatch(/macro:write scope is required to write a Region behavior of type 'executeScript'/);
    expect(behavior.update).not.toHaveBeenCalled();

    await update({ requestId: 's2', uuid: behavior.uuid, data: { disabled: false }, _scopes: MACRO_KEY }, socket);
    expect(socket.last().error).toBeUndefined();
    expect(behavior.update).toHaveBeenCalledWith({ disabled: false });
  });

  test('update of a Region looks up the stored behavior by its id', async () => {
    setMacroWrite(false);
    const region = makeDoc('Region', {}, { behaviors: storedBehaviors() });
    (global as any).fromUuid = jest.fn().mockResolvedValue(region);
    const socket = makeSocket();
    const update = guarded(entityRouter, 'update');

    await update({
      requestId: 's3', uuid: region.uuid, data: { behaviors: [{ _id: 'b1', 'system.events': ['behaviorActivated'] }] }, _scopes: MACRO_KEY
    }, socket);
    expect(socket.last().error).toMatch(/'Allow Macro Creation\/Editing'/);
    expect(region.update).not.toHaveBeenCalled();

    await update({ requestId: 's4', uuid: region.uuid, data: { behaviors: [{ _id: 'b2', disabled: true }] }, _scopes: ['entity:write'] }, socket);
    expect(socket.last().error).toBeUndefined();
    expect(region.update).toHaveBeenCalledTimes(1);
  });

  test('update of a Region with no behaviors to read refuses an entry with an id and no type', async () => {
    const region = makeDoc('Region');
    (global as any).fromUuid = jest.fn().mockResolvedValue(region);
    const socket = makeSocket();

    await guarded(entityRouter, 'update')({
      requestId: 's5', uuid: region.uuid, data: { behaviors: [{ _id: 'b1', disabled: false }] }, _scopes: ['entity:write']
    }, socket);

    expect(socket.last().error).toMatch(/macro:write scope is required/);
    expect(region.update).not.toHaveBeenCalled();
  });

  test('create with override reads the stored Scene', async () => {
    const existing = makeDoc('Scene', {}, {
      regions: new Map([['r1', { id: 'r1', behaviors: storedBehaviors() }]]),
      constructor: { metadata: { embedded: {} } }
    });
    game.collections.get = jest.fn().mockReturnValue({ get: () => existing });
    (global as any).getDocumentClass = jest.fn().mockReturnValue({ create: jest.fn() });
    const socket = makeSocket();

    await getHandler(entityRouter, 'create')({
      requestId: 's6', entityType: 'Scene', override: true, _scopes: ['entity:write'],
      data: { _id: 'scene-1', regions: [{ _id: 'r1', behaviors: [{ _id: 'b1', type: 'teleportToken', system: {} }] }] }
    }, socket);

    expect(socket.last().error).toMatch(/macro:write scope is required/);
    expect(existing.update).not.toHaveBeenCalled();
  });

  test('delete of a script RegionBehavior needs no macro rule', async () => {
    setMacroWrite(false);
    const remove = jest.fn().mockResolvedValue({});
    const behavior = makeDoc('RegionBehavior', {}, { type: 'executeScript', delete: remove });
    (global as any).fromUuid = jest.fn().mockResolvedValue(behavior);
    const socket = makeSocket();

    await guarded(entityRouter, 'delete')({ requestId: 's7', uuid: behavior.uuid, _scopes: ['entity:write'] }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(remove).toHaveBeenCalledTimes(1);
  });
});

describe('plain writes pass with the macro setting off and no macro scope', () => {
  beforeEach(() => setMacroWrite(false));

  test.each([
    ['an Actor', 'Actor', { name: 'n', 'system.attributes.hp.value': 3 }],
    ['an Actor with a type and a source of its own', 'Actor', { type: 'npc', system: { source: 'PHB' } }],
    ['an Item with a == key and a -= key', 'Item', { '==system': { source: { book: 'x' } }, 'flags.-=old': null }],
    ['a JournalEntry with pages', 'JournalEntry', { pages: [{ _id: 'p1', type: 'text', 'text.content': 'x' }] }],
    ['a Scene with no regions', 'Scene', { name: 's', tokens: [{ _id: 't1', x: 1 }], walls: [{ c: [0, 0, 1, 1] }] }],
    ['a Scene with a region that has no behaviors', 'Scene', { regions: [{ name: 'r', shapes: [] }] }],
    ['a Region with shapes only', 'Region', { name: 'r', shapes: [{ type: 'rectangle', x: 0, y: 0, width: 1, height: 1 }] }],
    ['a Region with a new teleport behavior', 'Region', { behaviors: [TELEPORT] }],
    ['a RegionBehavior of a different type', 'RegionBehavior', { name: 'n', disabled: true, 'system.destination': 'u' }]
  ])('update of %s', async (_name, documentName, data) => {
    const doc = makeDoc(documentName, {}, documentName === 'RegionBehavior' ? { type: 'teleportToken' } : {});
    (global as any).fromUuid = jest.fn().mockResolvedValue(doc);
    const socket = makeSocket();

    await guarded(entityRouter, 'update')({ requestId: 'w1', uuid: doc.uuid, data, _scopes: ['entity:write'] }, socket);

    expect(socket.last().error).toBeUndefined();
    expect(doc.update).toHaveBeenCalledWith(data);
  });

  test('create of an Actor and of a Scene with a teleport region', async () => {
    const createDoc = jest.fn().mockResolvedValue({ uuid: 'X.new', toObject: () => ({}) });
    (global as any).getDocumentClass = jest.fn().mockReturnValue({ create: createDoc });
    const socket = makeSocket();
    const create = guarded(entityRouter, 'create');

    await create({ requestId: 'w2', entityType: 'Actor', data: { name: 'a', type: 'npc' }, _scopes: ['entity:write'] }, socket);
    await create({
      requestId: 'w3', entityType: 'Scene', data: { name: 's', regions: [{ name: 'r', behaviors: [TELEPORT] }] }, _scopes: ['entity:write']
    }, socket);

    expect(socket.send.mock.calls.map(c => c[0].error)).toEqual([undefined, undefined]);
    expect(createDoc).toHaveBeenCalledTimes(2);
  });

  test('apply-patch of an Actor and of a teleport behavior', async () => {
    const actor = makeDoc('Actor', { _id: 'a', name: 'a', system: { hp: 1 } });
    const teleport = makeDoc('RegionBehavior', { _id: 'b', type: 'teleportToken', system: { choice: false } }, { type: 'teleportToken' });
    const socket = makeSocket();
    const patch = getHandler(patchRouter, 'apply-patch');

    (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
    await patch({ requestId: 'w4', uuid: 'Actor.a', _scopes: ['entity:write'], operations: [{ op: 'replace', path: '/system/hp', value: 2 }] }, socket);
    (global as any).fromUuid = jest.fn().mockResolvedValue(teleport);
    await patch({
      requestId: 'w5', uuid: 'Scene.s.Region.r.RegionBehavior.b', _scopes: ['entity:write'],
      operations: [{ op: 'replace', path: '/system/choice', value: true }]
    }, socket);

    expect(socket.send.mock.calls.map(c => c[0].error)).toEqual([undefined, undefined]);
    expect(actor.update).toHaveBeenCalledTimes(1);
    expect(teleport.update).toHaveBeenCalledTimes(1);
  });
});

describe('canvas and scene routes', () => {
  /* eslint-disable @typescript-eslint/no-var-requires */
  const { router: canvasRouter } = require('../src/ts/network/routers/canvas');
  const { router: sceneRouter } = require('../src/ts/network/routers/scene');
  /* eslint-enable @typescript-eslint/no-var-requires */

  let scene: any;
  beforeEach(() => {
    setMacroWrite(true);
    scene = {
      id: 'scene-1',
      documentName: 'Scene',
      name: 'Test Scene',
      createEmbeddedDocuments: jest.fn().mockResolvedValue([]),
      updateEmbeddedDocuments: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
      toObject: jest.fn(() => ({})),
      testUserPermission: permFor({ 'gm-id': OWNER })
    };
    game.scenes = { get: jest.fn(() => scene), active: scene, viewed: scene, contents: [scene] };
    (global as any).Scene = { create: jest.fn().mockResolvedValue(scene) };
  });

  async function call(router: any, actionType: string, data: Record<string, any>) {
    const socket = makeSocket();
    await guarded(router, actionType)({ requestId: 'r1', ...data }, { socketManager: socket });
    return socket.send.mock.calls[0]?.[0] ?? {};
  }

  it('create-canvas-document refuses a Region with a script behavior without macro:write', async () => {
    const reply = await call(canvasRouter, 'create-canvas-document', {
      sceneId: 'scene-1', documentType: 'regions', className: 'Region',
      data: { name: 'r', behaviors: [SCRIPT] }, _scopes: ['canvas:write']
    });
    expect(reply.error).toMatch(/macro:write scope is required/);
    expect(scene.createEmbeddedDocuments).not.toHaveBeenCalled();
  });

  it('create-canvas-document accepts it with the setting and macro:write, and a Region with a different behavior', async () => {
    await call(canvasRouter, 'create-canvas-document', {
      sceneId: 'scene-1', documentType: 'regions', className: 'Region',
      data: [{ name: 'r', behaviors: [SCRIPT] }], _scopes: ['canvas:write', 'macro:write']
    });
    await call(canvasRouter, 'create-canvas-document', {
      sceneId: 'scene-1', documentType: 'regions', className: 'Region',
      data: { name: 'r', behaviors: [TELEPORT] }, _scopes: ['canvas:write']
    });
    expect(scene.createEmbeddedDocuments).toHaveBeenCalledTimes(2);
  });

  it('update-canvas-document refuses a script behavior when the setting is off', async () => {
    setMacroWrite(false);
    const reply = await call(canvasRouter, 'update-canvas-document', {
      sceneId: 'scene-1', documentType: 'regions', className: 'Region', documentId: 'r1',
      data: { behaviors: [SCRIPT] }, _scopes: ['canvas:write', 'macro:write']
    });
    expect(reply.error).toMatch(/Allow Macro Creation\/Editing/);
    expect(scene.updateEmbeddedDocuments).not.toHaveBeenCalled();
  });

  it('create-scene refuses a scene whose region has a script behavior without macro:write', async () => {
    const reply = await call(sceneRouter, 'create-scene', {
      data: { name: 's', regions: [{ name: 'r', behaviors: [SCRIPT] }] }, _scopes: ['scene:write']
    });
    expect(reply.error).toMatch(/macro:write scope is required/);
    expect((global as any).Scene.create).not.toHaveBeenCalled();
  });

  it('update-scene refuses such regions without macro:write, and accepts a plain update', async () => {
    const refused = await call(sceneRouter, 'update-scene', {
      sceneId: 'scene-1', data: { regions: [{ _id: 'r1', behaviors: [SCRIPT] }] }, _scopes: ['scene:write']
    });
    expect(refused.error).toMatch(/macro:write scope is required/);
    expect(scene.update).not.toHaveBeenCalled();
    await call(sceneRouter, 'update-scene', { sceneId: 'scene-1', data: { name: 'n' }, _scopes: ['scene:write'] });
    expect(scene.update).toHaveBeenCalledTimes(1);
  });

  it('create-canvas-document refuses a type with a space, with canvas:write only', async () => {
    const reply = await call(canvasRouter, 'create-canvas-document', {
      sceneId: 'scene-1', documentType: 'regions', className: 'Region',
      data: { name: 'r', behaviors: [{ type: ' executeScript', system: { source: 'x()' } }] }, _scopes: ['canvas:write']
    });
    expect(reply.error).toMatch(/macro:write scope is required/);
    expect(scene.createEmbeddedDocuments).not.toHaveBeenCalled();
  });

  it('plain canvas and scene writes pass with canvas:write or scene:write only and the setting off', async () => {
    setMacroWrite(false);
    const replies = [
      await call(canvasRouter, 'create-canvas-document', {
        sceneId: 'scene-1', documentType: 'tokens', className: 'Token', data: { name: 't', x: 1, y: 2 }, _scopes: ['canvas:write']
      }),
      await call(canvasRouter, 'create-canvas-document', {
        sceneId: 'scene-1', documentType: 'regions', className: 'Region', data: { name: 'r', shapes: [] }, _scopes: ['canvas:write']
      }),
      await call(canvasRouter, 'update-canvas-document', {
        sceneId: 'scene-1', documentType: 'walls', className: 'Wall', documentId: 'w1', data: { ds: 1 }, _scopes: ['canvas:write']
      }),
      await call(canvasRouter, 'update-canvas-document', {
        sceneId: 'scene-1', documentType: 'regions', className: 'Region', documentId: 'r1', data: { name: 'n', color: '#fff' },
        _scopes: ['canvas:write']
      }),
      await call(sceneRouter, 'create-scene', { data: { name: 's', regions: [{ name: 'r', behaviors: [TELEPORT] }] }, _scopes: ['scene:write'] }),
      await call(sceneRouter, 'update-scene', { sceneId: 'scene-1', data: { darkness: 0.5, 'grid.size': 50 }, _scopes: ['scene:write'] })
    ];
    expect(replies.map(r => r.error)).toEqual(replies.map(() => undefined));
    expect(scene.createEmbeddedDocuments).toHaveBeenCalledTimes(2);
    expect(scene.updateEmbeddedDocuments).toHaveBeenCalledTimes(2);
  });

  describe('a stored script behavior', () => {
    beforeEach(() => {
      const behaviors = new Map<string, any>([
        ['b1', { id: 'b1', type: 'executeScript' }],
        ['b2', { id: 'b2', type: 'teleportToken' }]
      ]);
      scene.regions = new Map<string, any>([
        ['r1', { id: 'r1', behaviors }],
        ['r2', { id: 'r2', behaviors: new Map() }]
      ]);
    });

    it('update-canvas-document refuses a change of its disabled flag without macro:write', async () => {
      const reply = await call(canvasRouter, 'update-canvas-document', {
        sceneId: 'scene-1', documentType: 'regions', className: 'Region', documentId: 'r1',
        data: { behaviors: [{ _id: 'b1', disabled: false }] }, _scopes: ['canvas:write']
      });
      expect(reply.error).toMatch(/macro:write scope is required/);
      expect(scene.updateEmbeddedDocuments).not.toHaveBeenCalled();
    });

    it('update-canvas-document finds it when the data names its Region with an _id key', async () => {
      const reply = await call(canvasRouter, 'update-canvas-document', {
        sceneId: 'scene-1', documentType: 'regions', className: 'Region', documentId: 'r2',
        data: { _id: 'r1', behaviors: [{ _id: 'b1', name: 'n' }] }, _scopes: ['canvas:write']
      });
      expect(reply.error).toMatch(/macro:write scope is required/);
      expect(scene.updateEmbeddedDocuments).not.toHaveBeenCalled();
    });

    it('update-canvas-document accepts the change with the rule, and a change of a different behavior without it', async () => {
      await call(canvasRouter, 'update-canvas-document', {
        sceneId: 'scene-1', documentType: 'regions', className: 'Region', documentId: 'r1',
        data: { behaviors: [{ _id: 'b1', disabled: false }] }, _scopes: ['canvas:write', 'macro:write']
      });
      setMacroWrite(false);
      await call(canvasRouter, 'update-canvas-document', {
        sceneId: 'scene-1', documentType: 'regions', className: 'Region', documentId: 'r1',
        data: { behaviors: [{ _id: 'b2', disabled: true }] }, _scopes: ['canvas:write']
      });
      expect(scene.updateEmbeddedDocuments).toHaveBeenCalledTimes(2);
    });

    it('update-scene refuses a change of its events without macro:write, and accepts a different behavior', async () => {
      const refused = await call(sceneRouter, 'update-scene', {
        sceneId: 'scene-1', _scopes: ['scene:write'],
        data: { regions: [{ _id: 'r1', behaviors: [{ _id: 'b1', 'system.events': ['behaviorActivated'] }] }] }
      });
      expect(refused.error).toMatch(/macro:write scope is required/);
      expect(scene.update).not.toHaveBeenCalled();
      await call(sceneRouter, 'update-scene', {
        sceneId: 'scene-1', _scopes: ['scene:write'], data: { regions: [{ _id: 'r1', behaviors: [{ _id: 'b2', name: 'n' }] }] }
      });
      expect(scene.update).toHaveBeenCalledTimes(1);
    });
  });

  it('create-canvas-document and create-scene refuse an executeMacro behavior without macro:execute', async () => {
    const region = await call(canvasRouter, 'create-canvas-document', {
      sceneId: 'scene-1', documentType: 'regions', className: 'Region',
      data: { name: 'r', behaviors: [RUN_MACRO] }, _scopes: ['canvas:write']
    });
    const created = await call(sceneRouter, 'create-scene', {
      data: { name: 's', regions: [{ name: 'r', behaviors: [RUN_MACRO] }] }, _scopes: ['scene:write', 'macro:write']
    });
    expect(region.error).toMatch(/macro:execute scope is required/);
    expect(created.error).toMatch(/macro:execute scope is required/);
    expect(scene.createEmbeddedDocuments).not.toHaveBeenCalled();
    expect((global as any).Scene.create).not.toHaveBeenCalled();
  });

  it('create-canvas-document accepts an executeMacro behavior with the setting and macro:execute', async () => {
    setMacroSettings(false, true);
    const reply = await call(canvasRouter, 'create-canvas-document', {
      sceneId: 'scene-1', documentType: 'regions', className: 'Region',
      data: { name: 'r', behaviors: [RUN_MACRO] }, _scopes: ['canvas:write', 'macro:execute']
    });
    expect(reply.error).toBeUndefined();
    expect(scene.createEmbeddedDocuments).toHaveBeenCalledTimes(1);
  });
});
