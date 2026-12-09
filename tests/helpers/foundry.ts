/**
 * Shared Foundry test scaffolding.
 *
 * Routers register their routes at import time (several also run
 * `Hooks.once("init"/"ready")` as an import side effect), so the globals they
 * touch must exist *before* the router module is required. Call
 * `setupFoundryGlobals()` at the top of a test file, then `require()` the
 * routers under test.
 */

export const gmUser = { id: 'gm-id', name: 'GameMaster', isGM: true, role: 4, active: true };
export const playerUser = { id: 'player-id', name: 'PlayerOne', isGM: false, role: 1, active: true };
export const mockUsers = [gmUser, playerUser];

/** Permission levels, mirroring CONST.DOCUMENT_OWNERSHIP_LEVELS. */
export const NONE = 0;
export const LIMITED = 1;
export const OBSERVER = 2;
export const OWNER = 3;

/**
 * A stand-in for a Foundry DocumentCollection: the `get`/`find`/`filter`/
 * `contents`/`size` surface the routers actually use.
 */
export function docCollection(docs: any[] = []) {
  return {
    get: jest.fn((id: string) => docs.find(d => d.id === id)),
    find: jest.fn((fn: (d: any) => boolean) => docs.find(fn)),
    filter: jest.fn((fn: (d: any) => boolean) => docs.filter(fn)),
    map: jest.fn((fn: (d: any) => any) => docs.map(fn)),
    forEach: jest.fn((fn: (d: any) => void) => docs.forEach(fn)),
    contents: docs,
    size: docs.length,
    [Symbol.iterator]: () => docs[Symbol.iterator](),
  };
}

/**
 * `testUserPermission` mock built from a userId -> granted level map.
 * Levels follow CONST.DOCUMENT_OWNERSHIP_LEVELS (0 none .. 3 owner).
 */
export function permFor(levels: Record<string, number>) {
  return jest.fn((user: any, level: number) => (levels[user?.id] ?? 0) >= level);
}

/**
 * A socketManager double plus helpers for asserting on what was sent.
 *
 * The returned object *is* the handler context (routers only read
 * `context.socketManager`), so pass it straight to a handler:
 * `await handler(data, makeSocket())`.
 */
export function makeSocket() {
  const send = jest.fn();
  return {
    socketManager: { send },
    /** The most recent payload sent. */
    last: () => send.mock.calls[send.mock.calls.length - 1][0],
    send,
  };
}

/** Look up a registered route handler, failing loudly if it isn't registered. */
export function getHandler(router: any, actionType: string) {
  const route = router.routes.find((r: any) => r.actionType === actionType);
  if (!route) throw new Error(`Route not registered: ${actionType}`);
  return route.handler;
}

/** Assert a router registered exactly the expected set of action types. */
export function expectRoutes(router: any, actionTypes: string[]) {
  const registered = router.routes.map((r: any) => r.actionType);
  for (const actionType of actionTypes) {
    expect(registered).toContain(actionType);
  }
}

export interface FoundryGlobalsOptions {
  /** Extra keys merged onto the `game` global (overrides the defaults). */
  game?: Record<string, any>;
  /** Extra globals to define alongside `game` (ChatMessage, RollTable, ...). */
  globals?: Record<string, any>;
  /** Foundry core version string. Defaults to v12. */
  version?: string;
  /** Game system id/version. Defaults to dnd5e 4.0.0. */
  system?: { id: string; version: string };
}

/**
 * Install the baseline Foundry globals every router assumes. Returns the
 * `game` object so callers can mutate it in `beforeEach`.
 */
export function setupFoundryGlobals(options: FoundryGlobalsOptions = {}): any {
  const g = global as any;

  g.Hooks = {
    once: jest.fn((_event: string, cb: () => void) => cb()),
    on: jest.fn(),
    off: jest.fn(),
    call: jest.fn(),
    callAll: jest.fn(),
  };

  g.CONST = {
    TOKEN_DISPOSITIONS: { FRIENDLY: 1, NEUTRAL: 0, HOSTILE: -1, SECRET: -2 },
    DOCUMENT_OWNERSHIP_LEVELS: { NONE, LIMITED, OBSERVER, OWNER },
    DICE_ROLL_MODES: { PUBLIC: 'publicroll', PRIVATE: 'gmroll', BLIND: 'blindroll', SELF: 'selfroll' },
  };

  g.game = {
    system: options.system ?? { id: 'dnd5e', version: '4.0.0' },
    version: options.version ?? '12.331',
    user: { ...gmUser },
    users: docCollection(mockUsers),
    settings: { get: jest.fn(), set: jest.fn() },
    actors: docCollection([]),
    items: docCollection([]),
    scenes: docCollection([]),
    ...options.game,
  };

  g.fromUuid = jest.fn();
  g.foundry = {
    utils: {
      getProperty: (obj: any, path: string) =>
        path.split('.').reduce((node: any, key: string) => (node == null ? undefined : node[key]), obj),
      setProperty: jest.fn(),
      hasProperty: (obj: any, path: string) =>
        path.split('.').reduce((node: any, key: string) => (node == null ? undefined : node[key]), obj) !== undefined,
      deepClone: (v: any) => JSON.parse(JSON.stringify(v)),
      mergeObject: (a: any, b: any) => ({ ...a, ...b }),
      isNewerVersion: (a: string, b: string) => a > b,
    },
  };

  for (const [key, value] of Object.entries(options.globals ?? {})) {
    g[key] = value;
  }

  return g.game;
}

/** Reset `game.user` to the GM between tests. */
export function resetToGM(): void {
  (global as any).game.user = { ...gmUser };
}

/** Replace a world collection (`actors`, `items`, `scenes`, ...) with `docs`. */
export function setCollection(name: string, docs: any[]): void {
  (global as any).game[name] = docCollection(docs);
}

/** The standard ModuleLogger mock: pass to `jest.mock`. */
export function loggerMock() {
  return {
    ModuleLogger: {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    },
  };
}

/**
 * Assert that a FogExploration.load argument is a document, not an id string.
 *
 * Foundry reads a field off both values it gets: v12
 * `client/data/documents/fog-exploration.js:16-17`, v13 and v14
 * `client/documents/fog-exploration.mjs:23-26`. An id string gives `undefined`
 * there, so the load answers null for every scene and every user. A loose stub
 * that accepted a string is how that defect reached a release.
 */
function assertFogDocument(value: any, kind: 'scene' | 'user'): void {
  if (typeof value === 'string' || typeof value?.id !== 'string') {
    throw new Error(
      `FogExploration.load needs a ${kind} document, it received ${JSON.stringify(value)}`
    );
  }
}

/**
 * A stand-in for `FogExploration.load` that refuses id strings.
 * `lookup` answers with the stored record for a (sceneId, userId) pair.
 */
export function fogLoadStub(lookup: (sceneId: string, userId: string) => any) {
  return jest.fn(async ({ scene, user }: any) => {
    assertFogDocument(scene, 'scene');
    assertFogDocument(user, 'user');
    return lookup(scene.id, user.id) ?? null;
  });
}
