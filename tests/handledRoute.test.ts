/**
 * Router.addHandledRoute: the shared wrapper that owns the try/catch, the
 * userId resolution, and the response envelope for handled routes.
 */
import { loggerMock, makeSocket, setupFoundryGlobals } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { Router } = require('../src/ts/network/routers/baseRouter');
/* eslint-enable @typescript-eslint/no-var-requires */

function handledRouter(handler: any, resultType?: string) {
  const router = new Router('testRouter');
  router.addHandledRoute({ actionType: 'unit-test', resultType, handler });
  return router;
}

describe('Router.addHandledRoute', () => {
  test('sends the payload with the envelope stamped on top', async () => {
    // The payload's own `type` must lose to the envelope type.
    const router = handledRouter(async () => ({ value: 42, type: 'payload-type' }));
    const socket = makeSocket();

    await router.routes[0].handler({ requestId: 'r1' }, socket as any);

    expect(socket.last()).toEqual({ type: 'unit-test-result', requestId: 'r1', value: 42 });
  });

  test('a thrown error becomes { type, requestId, error } and nothing else', async () => {
    const router = handledRouter(async () => { throw new Error('boom'); });
    const socket = makeSocket();

    await router.routes[0].handler({ requestId: 'r2' }, socket as any);

    expect(socket.last()).toEqual({ type: 'unit-test-result', requestId: 'r2', error: 'boom' });
  });

  test('a non-Error throw still reports an error string', async () => {
    // A string throw must not send `error: undefined`: JSON.stringify drops the
    // key, and the relay reads a reply with no `error` as a success.
    const router = handledRouter(async () => { throw 'plain string failure'; });
    const socket = makeSocket();

    await router.routes[0].handler({ requestId: 'r7' }, socket as any);

    expect(socket.last()).toEqual({
      type: 'unit-test-result',
      requestId: 'r7',
      error: 'plain string failure'
    });
  });

  test('a thrown object without a message keeps the error key on the wire', async () => {
    const router = handledRouter(async () => { throw { code: 42 }; });
    const socket = makeSocket();

    await router.routes[0].handler({ requestId: 'r8' }, socket as any);

    const onTheWire = JSON.parse(JSON.stringify(socket.last()));
    expect(typeof onTheWire.error).toBe('string');
    expect(onTheWire.error.length).toBeGreaterThan(0);
  });

  test('a message with no data still gets an error reply', async () => {
    const router = handledRouter(async (data: any) => ({ value: data.value }));
    const socket = makeSocket();

    await router.routes[0].handler(undefined, socket as any);

    expect(socket.last().type).toBe('unit-test-result');
    expect(socket.last().error).toMatch(/undefined/);
  });

  test('an unknown userId is denied with the same unified error shape', async () => {
    const handler = jest.fn();
    const router = handledRouter(handler);
    const socket = makeSocket();

    await router.routes[0].handler({ requestId: 'r3', userId: 'nobody' }, socket as any);

    expect(handler).not.toHaveBeenCalled();
    expect(socket.last()).toEqual({
      type: 'unit-test-result',
      requestId: 'r3',
      error: 'User not found: nobody'
    });
  });

  test('a known userId is resolved and handed to the handler', async () => {
    const router = handledRouter(async (_data: any, { user }: any) => ({ userName: user?.name ?? null }));
    const socket = makeSocket();

    await router.routes[0].handler({ requestId: 'r4', userId: 'gm-id' }, socket as any);

    expect(socket.last()).toEqual({ type: 'unit-test-result', requestId: 'r4', userName: 'GameMaster' });
  });

  test('no userId leaves the user null', async () => {
    const router = handledRouter(async (_data: any, { user }: any) => ({ claimed: user !== null }));
    const socket = makeSocket();

    await router.routes[0].handler({ requestId: 'r5' }, socket as any);

    expect(socket.last()).toEqual({ type: 'unit-test-result', requestId: 'r5', claimed: false });
  });

  test('an explicit resultType overrides the derived one', async () => {
    const router = handledRouter(async () => ({ ok: true }), 'custom-result');
    const socket = makeSocket();

    await router.routes[0].handler({ requestId: 'r6' }, socket as any);

    expect(socket.last()).toEqual({ type: 'custom-result', requestId: 'r6', ok: true });
  });
});

test('reflect reserves each route type, so that onMessageType cannot replace a route handler', () => {
  /* eslint-disable-next-line @typescript-eslint/no-var-requires */
  const { Router: RouterClass } = require('../src/ts/network/routers/baseRouter');
  const router = new RouterClass('reserveTest');
  router.addRoute({ actionType: 'reserve-test', handler: jest.fn() });
  const manager = { send: jest.fn(), onMessageType: jest.fn(), reserveMessageType: jest.fn() };

  router.reflect(manager);

  expect(manager.reserveMessageType).toHaveBeenCalledWith('reserve-test', expect.any(Function));
  expect(manager.onMessageType).not.toHaveBeenCalled();
});
