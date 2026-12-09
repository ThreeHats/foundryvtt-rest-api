/**
 * The structural guard: a route that declares `writesDocuments` gets the
 * document-class rule from `Router.reflect`, not from its own handler. A
 * handler that forgets the rule therefore cannot let a privileged write pass.
 */
import * as fs from 'fs';
import * as path from 'path';
import { loggerMock, makeSocket, setupFoundryGlobals } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

const game = setupFoundryGlobals({
  globals: {
    CONST: {
      TOKEN_DISPOSITIONS: { FRIENDLY: 1, NEUTRAL: 0, HOSTILE: -1, SECRET: -2 },
      DOCUMENT_OWNERSHIP_LEVELS: { NONE: 0, LIMITED: 1, OBSERVER: 2, OWNER: 3 },
      DICE_ROLL_MODES: { PUBLIC: 'publicroll', PRIVATE: 'gmroll' }
    },
    Roll: jest.fn(),
    ChatMessage: { create: jest.fn(), getSpeaker: jest.fn().mockReturnValue({}) }
  }
});

/* eslint-disable @typescript-eslint/no-var-requires */
const { Router } = require('../src/ts/network/routers/baseRouter');
/* eslint-enable @typescript-eslint/no-var-requires */

const ROUTER_DIR = path.join(__dirname, '..', 'src', 'ts', 'network', 'routers');
/** The framework itself, not routes. */
const FRAMEWORK_FILES = ['baseRouter.ts', 'documentWriteGuard.ts'];

/** Registers the router and answers with the handler `reflect` installed. */
function reflectOne(router: any, actionType: string) {
  const onMessageType = jest.fn();
  router.reflect({ send: jest.fn(), reserveMessageType: onMessageType });
  const call = onMessageType.mock.calls.find(c => c[0] === actionType);
  if (!call) throw new Error(`reflect did not register: ${actionType}`);
  return call[1];
}

/** A route that declares the write but never calls the rule itself. */
function forgetfulRouter(writesDocuments: any, ran: string[]) {
  const router = new Router('forgetfulRouter');
  router.addRoute({
    actionType: 'forgetful-write',
    writesDocuments,
    handler: async (data: any) => { ran.push(data.uuid ?? 'no-uuid'); }
  });
  return router;
}

beforeEach(() => {
  (global as any).fromUuid = jest.fn();
  (global as any).canvas = undefined;
  game.settings.get = jest.fn().mockReturnValue(false);
});

describe('writesDocuments declaration', () => {
  test('an unknown operation throws at registration, not at request time', () => {
    const router = new Router('badRouter');
    expect(() => router.addRoute({
      actionType: 'bad-op',
      writesDocuments: { operation: 'frobnicate', uuidFields: ['uuid'] },
      handler: () => undefined
    })).toThrow(/unknown write operation 'frobnicate'/);
    expect(router.routes).toHaveLength(0);
  });

  test('a declaration that names no target throws at registration', () => {
    const router = new Router('badRouter');
    expect(() => router.addRoute({
      actionType: 'no-target',
      writesDocuments: { operation: 'update' },
      handler: () => undefined
    })).toThrow(/names no target/);
  });

  test('an empty uuid field name throws at registration', () => {
    const router = new Router('badRouter');
    expect(() => router.addRoute({
      actionType: 'empty-field',
      writesDocuments: { operation: 'update', uuidFields: [''] },
      handler: () => undefined
    })).toThrow(/empty uuid field name/);
  });
});

describe('a handler that forgets the rule', () => {
  test('cannot write a User without user:write', async () => {
    (global as any).fromUuid = jest.fn().mockResolvedValue({ documentName: 'User', name: 'PlayerOne' });
    const ran: string[] = [];
    const handler = reflectOne(
      forgetfulRouter({ operation: 'update', uuidFields: ['uuid'] }, ran),
      'forgetful-write'
    );
    const socket = makeSocket();

    await handler({ requestId: 'w1', uuid: 'User.abc', _scopes: ['entity:write'] }, socket);

    expect(ran).toEqual([]);
    expect(socket.last()).toEqual({
      type: 'forgetful-write-result',
      requestId: 'w1',
      error: expect.stringContaining('user:write')
    });
  });

  test('writes a User once the key carries user:write', async () => {
    (global as any).fromUuid = jest.fn().mockResolvedValue({ documentName: 'User', name: 'PlayerOne' });
    const ran: string[] = [];
    const handler = reflectOne(
      forgetfulRouter({ operation: 'update', uuidFields: ['uuid'] }, ran),
      'forgetful-write'
    );

    await handler({ requestId: 'w2', uuid: 'User.abc', _scopes: ['user:write'] }, makeSocket());

    expect(ran).toEqual(['User.abc']);
  });

  test('cannot write a Macro while macro writing is off', async () => {
    (global as any).fromUuid = jest.fn().mockResolvedValue({ documentName: 'Macro', name: 'Nuke' });
    const ran: string[] = [];
    const handler = reflectOne(
      forgetfulRouter({ operation: 'delete', uuidFields: ['uuid'] }, ran),
      'forgetful-write'
    );
    const socket = makeSocket();

    await handler({ requestId: 'w3', uuid: 'Macro.abc', _scopes: ['macro:write'] }, socket);

    expect(ran).toEqual([]);
    expect(socket.last().error).toMatch(/disabled in the REST API module settings/);
  });

  test('cannot raise a privileged attribute path', async () => {
    (global as any).fromUuid = jest.fn().mockResolvedValue({ documentName: 'Actor', name: 'Hero' });
    const ran: string[] = [];
    const handler = reflectOne(
      forgetfulRouter(
        { operation: 'increase', uuidFields: ['uuid'], attributeField: 'attribute' },
        ran
      ),
      'forgetful-write'
    );
    const socket = makeSocket();

    await handler(
      { requestId: 'w4', uuid: 'Actor.abc', attribute: 'ownership.player-id', _scopes: ['entity:write'] },
      socket
    );

    expect(ran).toEqual([]);
    expect(socket.last().error).toMatch(/it carries privilege/);
  });

  test('cannot create a privileged class named by the request', async () => {
    const ran: string[] = [];
    const handler = reflectOne(
      forgetfulRouter({ operation: 'create', documentTypeField: 'entityType' }, ran),
      'forgetful-write'
    );
    const socket = makeSocket();

    await handler({ requestId: 'w5', entityType: 'User', _scopes: ['entity:write'] }, socket);

    expect(ran).toEqual([]);
    expect(socket.last().error).toMatch(/user:write/);
  });

  test('covers a selected token as well as an explicit uuid', async () => {
    (global as any).canvas = { tokens: { controlled: [{ actor: { documentName: 'Macro' } }] } };
    const ran: string[] = [];
    const handler = reflectOne(
      forgetfulRouter({ operation: 'update', uuidFields: ['uuid'], allowsSelected: true }, ran),
      'forgetful-write'
    );
    const socket = makeSocket();

    await handler({ requestId: 'w6', selected: true, _scopes: ['entity:write'] }, socket);

    expect(ran).toEqual([]);
    expect(socket.last().error).toMatch(/disabled in the REST API module settings/);
  });

  test('covers every uuid in an array field', async () => {
    (global as any).fromUuid = jest.fn(async (uuid: string) =>
      uuid === 'User.abc' ? { documentName: 'User' } : { documentName: 'Actor' });
    const ran: string[] = [];
    const handler = reflectOne(
      forgetfulRouter({ operation: 'update', uuidFields: ['uuids'] }, ran),
      'forgetful-write'
    );
    const socket = makeSocket();

    await handler(
      { requestId: 'w7', uuids: ['Actor.one', 'User.abc'], _scopes: ['entity:write'] },
      socket
    );

    expect(ran).toEqual([]);
    expect(socket.last().error).toMatch(/user:write/);
  });

  test('a request that names no document reaches the handler, which reports it', async () => {
    const ran: string[] = [];
    const handler = reflectOne(
      forgetfulRouter({ operation: 'update', uuidFields: ['uuid'] }, ran),
      'forgetful-write'
    );

    await handler({ requestId: 'w8', _scopes: ['entity:write'] }, makeSocket());

    expect(ran).toEqual(['no-uuid']);
  });
});

describe('reflect', () => {
  test('registers the same wrapper twice, so a repeat reflect is a no-op', () => {
    const router = forgetfulRouter({ operation: 'update', uuidFields: ['uuid'] }, []);
    const first = reflectOne(router, 'forgetful-write');
    const second = reflectOne(router, 'forgetful-write');
    expect(second).toBe(first);
  });

  test('leaves a route without the declaration untouched', () => {
    const router = new Router('plainRouter');
    const handler = () => undefined;
    router.addRoute({ actionType: 'plain', handler });
    expect(reflectOne(router, 'plain')).toBe(handler);
  });

  test('a handled route keeps its custom result type in the refusal envelope', async () => {
    (global as any).fromUuid = jest.fn().mockResolvedValue({ documentName: 'User' });
    const router = new Router('handledRouter');
    router.addHandledRoute({
      actionType: 'handled-write',
      resultType: 'custom-result',
      writesDocuments: { operation: 'update', uuidFields: ['uuid'] },
      handler: async () => ({ ok: true })
    });
    const socket = makeSocket();

    await reflectOne(router, 'handled-write')(
      { requestId: 'w9', uuid: 'User.abc', _scopes: ['entity:write'] },
      socket
    );

    expect(socket.last().type).toBe('custom-result');
    expect(socket.last().ok).toBeUndefined();
  });
});

describe('the declared set', () => {
  /**
   * A route belongs here when the caller picks the document CLASS, not only the
   * instance. Changing this list is a security decision, so the test makes it a
   * deliberate edit.
   */
  const EXPECTED_DECLARED = [
    'apply-patch',
    'clear-ownership',
    'create',
    'create-user',
    'decrease',
    'delete',
    'delete-user',
    'increase',
    'set-ownership',
    'update',
    'update-user'
  ];

  test('matches the routes the routers declare', () => {
    /* eslint-disable @typescript-eslint/no-var-requires */
    const { routers } = require('../src/ts/network/routers/all');
    /* eslint-enable @typescript-eslint/no-var-requires */
    const declared = routers
      .flatMap((r: any) => r.routes)
      .filter((route: any) => route.writesDocuments)
      .map((route: any) => route.actionType)
      .sort();
    expect(declared).toEqual(EXPECTED_DECLARED);
  });

  /**
   * delete-folder learns the class from the folder it deletes, thus no
   * declaration can name it. The handler calls the rule before it deletes.
   */
  const RUNTIME_CLASS_FILES = ['structure.ts'];

  test('a router that calls the rule by hand also declares it', () => {
    const offenders: string[] = [];
    const files = fs.readdirSync(ROUTER_DIR)
      .filter(f => f.endsWith('.ts') && !FRAMEWORK_FILES.includes(f) && !RUNTIME_CLASS_FILES.includes(f));
    for (const file of files) {
      const source = fs.readFileSync(path.join(ROUTER_DIR, file), 'utf8');
      if (source.includes('assertDocumentWriteAllowed(') && !source.includes('writesDocuments')) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});
