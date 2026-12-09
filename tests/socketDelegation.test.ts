/**
 * Socket delegation (`ws-send-and-wait`, `remoteRequest-delegate`).
 *
 * A full GM whose browser does not hold the relay slot asks the GM that holds it
 * to send on its behalf, so the delegated call runs with the relay credentials of
 * the answering GM. Every client in the world can write to the module socket
 * channel, so the handler gates on the sender id that the Foundry server
 * stamps as the second listener argument, never on the payload.
 */
import { mockUsers, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

/* eslint-disable @typescript-eslint/no-var-requires */
const { handleDelegateMessage, registerDelegateListener } = require('../src/ts/network/remoteRequest');
const { moduleId } = require('../src/ts/constants');
/* eslint-enable @typescript-eslint/no-var-requires */

let emit: jest.Mock;
let send: jest.Mock;
let onMessageType: jest.Mock;
let addMessageWaiter: jest.Mock;
let removeMessageWaiter: jest.Mock;
let isConnected: jest.Mock;

// Foundry's User#isGM is true for role 3 as well, so the users list needs one.
const assistantGM = { id: 'assistant-id', name: 'Assistant', isGM: true, role: 3, active: true };
const users = [...mockUsers, assistantGM];

function lastEmit() {
  return emit.mock.calls[emit.mock.calls.length - 1];
}

beforeEach(() => {
  jest.clearAllMocks();
  emit = jest.fn();
  send = jest.fn(() => true);
  onMessageType = jest.fn(() => true);
  addMessageWaiter = jest.fn(() => true);
  removeMessageWaiter = jest.fn();
  isConnected = jest.fn(() => true);

  (global as any).window = { setTimeout, clearTimeout };
  (global as any).game = {
    user: { id: 'gm-id', isGM: true },
    users: { get: (id: string) => users.find(u => u.id === id) },
    modules: { get: () => ({ socketManager: { isConnected, send, onMessageType, addMessageWaiter, removeMessageWaiter } }) },
    socket: { emit, on: jest.fn() },
  };
});

const sendAndWait = {
  type: 'ws-send-and-wait',
  delegateId: 'd1',
  responseType: 'entity-result',
  message: { type: 'entity', requestId: 'entity_1' },
};

describe('sender gate', () => {
  test('a player cannot make the GM send on the relay connection', async () => {
    await handleDelegateMessage(sendAndWait, 'player-id');

    expect(send).not.toHaveBeenCalled();
    expect(addMessageWaiter).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  test('a message with no server-stamped sender is ignored', async () => {
    await handleDelegateMessage(sendAndWait);

    expect(send).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  test('a payload that claims a GM id is still ignored', async () => {
    await handleDelegateMessage({ ...sendAndWait, userId: 'gm-id', isGM: true }, 'player-id');

    expect(send).not.toHaveBeenCalled();
  });

  test('a player cannot run a remote request with the GM relay credentials', async () => {
    await handleDelegateMessage({
      type: 'remoteRequest-delegate',
      delegateId: 'd2',
      targetClientId: 'other-world',
      action: 'create',
      payload: {},
    }, 'player-id');

    expect(send).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  test('an Assistant GM cannot drive the relay connection of the full GM', async () => {
    // role 3 passes User#isGM, but the relay slot belongs to a full GM.
    await handleDelegateMessage(sendAndWait, 'assistant-id');

    expect(send).not.toHaveBeenCalled();
    expect(addMessageWaiter).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  test('an Assistant GM cannot run a cross-world remote request', async () => {
    await handleDelegateMessage({
      type: 'remoteRequest-delegate',
      delegateId: 'd4',
      targetClientId: 'other-world',
      action: 'create-user',
      payload: { name: 'Mallory', role: 4 },
    }, 'assistant-id');

    expect(send).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  test('an unknown sender id is ignored', async () => {
    await handleDelegateMessage(sendAndWait, 'no-such-user');

    expect(send).not.toHaveBeenCalled();
  });
});

describe('GM delegation', () => {
  test('ws-send-and-wait sends the message and answers the sender alone', async () => {
    await handleDelegateMessage(sendAndWait, 'gm-id');

    expect(send).toHaveBeenCalledWith(sendAndWait.message);
    expect(addMessageWaiter).toHaveBeenCalledWith('entity-result', expect.any(Function));
    // The wait must not replace the handler of the type.
    expect(onMessageType).not.toHaveBeenCalled();

    const relayCallback = addMessageWaiter.mock.calls[0][1];
    relayCallback({ type: 'entity-result', requestId: 'entity_1', data: { name: 'Hero' } });

    const [channel, payload, options] = lastEmit();
    expect(channel).toBe(`module.${moduleId}`);
    expect(payload).toMatchObject({ type: 'ws-delegate-result', delegateId: 'd1', success: true });
    // The result carries world data, so it goes to the GM that asked, not to
    // every client on the channel.
    expect(options).toEqual({ recipients: ['gm-id'] });
  });

  test('remoteRequest-delegate reports a failure to the sender alone', async () => {
    send.mockReturnValue(false); // the relay send fails

    await handleDelegateMessage({
      type: 'remoteRequest-delegate',
      delegateId: 'd3',
      targetClientId: 'other-world',
      action: 'create',
      payload: {},
    }, 'gm-id');

    const [, payload, options] = lastEmit();
    expect(payload).toMatchObject({ type: 'ws-delegate-result', delegateId: 'd3', success: false });
    expect(options).toEqual({ recipients: ['gm-id'] });
  });

  test('a message with no delegateId is ignored', async () => {
    await handleDelegateMessage({ type: 'ws-send-and-wait', message: {} }, 'gm-id');

    expect(send).not.toHaveBeenCalled();
  });

  test('a GM browser with no relay connection does not answer', async () => {
    isConnected.mockReturnValue(false);

    await handleDelegateMessage(sendAndWait, 'gm-id');

    expect(send).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });
});

test('the listener passes the server-stamped sender to the handler', async () => {
  registerDelegateListener();

  const [channel, listener] = ((global as any).game.socket.on as jest.Mock).mock.calls[0];
  expect(channel).toBe(`module.${moduleId}`);

  // A short timeout keeps no timer alive after the test.
  const message = { ...sendAndWait, timeoutMs: 1 };

  listener(message, 'player-id');
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(send).not.toHaveBeenCalled();

  listener(message, 'gm-id');
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(send).toHaveBeenCalledWith(message.message);
});

describe('responseType cannot capture a router handler', () => {
  test('a refused wait answers with an error and sends nothing', async () => {
    // The manager refuses a waiter for a type that a route holds.
    addMessageWaiter.mockReturnValue(false);

    await handleDelegateMessage({ ...sendAndWait, responseType: 'execute-js' }, 'gm-id');

    expect(send).not.toHaveBeenCalled();
    expect(onMessageType).not.toHaveBeenCalled();
    expect(lastEmit()[1]).toEqual({
      type: 'ws-delegate-result',
      delegateId: 'd1',
      success: false,
      error: "Response type 'execute-js' is already handled and cannot be delegated",
    });

    // The timer is clear: no second answer comes.
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(emit).toHaveBeenCalledTimes(1);
  });

  test('a settled request removes its waiter', async () => {
    await handleDelegateMessage(sendAndWait, 'gm-id');

    const waiter = addMessageWaiter.mock.calls[0][1];
    waiter({ type: 'entity-result', requestId: 'entity_1', data: {} });

    expect(removeMessageWaiter).toHaveBeenCalledWith('entity-result', waiter);
  });

  test('a missing responseType is refused', async () => {
    await handleDelegateMessage({ type: 'ws-send-and-wait', delegateId: 'd5', message: {} }, 'gm-id');

    expect(send).not.toHaveBeenCalled();
    const [, payload] = lastEmit();
    expect(payload).toMatchObject({ success: false });
  });
});

describe('two waits for one response type', () => {
  // The rule of WebSocketManager.addMessageWaiter and removeMessageWaiter.
  let waiters: Set<any>;
  const deliver = (msg: any) => [...waiters].forEach(waiter => waiter(msg));

  beforeEach(() => {
    waiters = new Set();
    addMessageWaiter.mockImplementation((_type: string, waiter: any) => {
      waiters.add(waiter);
      return true;
    });
    removeMessageWaiter.mockImplementation((_type: string, waiter: any) => {
      waiters.delete(waiter);
    });
  });

  const wait = (delegateId: string, requestId: string, timeoutMs = 1000) => ({
    type: 'ws-send-and-wait',
    delegateId,
    responseType: 'known-clients-result',
    timeoutMs,
    message: { type: 'get-known-clients', requestId },
  });

  test('each wait gets the reply with its own requestId', async () => {
    await handleDelegateMessage(wait('d1', 'a'), 'gm-id');
    await handleDelegateMessage(wait('d2', 'b'), 'gm-id');

    expect(send).toHaveBeenCalledTimes(2);
    expect(emit).not.toHaveBeenCalled();

    deliver({ type: 'known-clients-result', requestId: 'b' });
    expect(emit).toHaveBeenCalledTimes(1);
    expect(lastEmit()[1]).toMatchObject({ delegateId: 'd2', success: true, data: { requestId: 'b' } });

    deliver({ type: 'known-clients-result', requestId: 'a' });
    expect(emit).toHaveBeenCalledTimes(2);
    expect(lastEmit()[1]).toMatchObject({ delegateId: 'd1', success: true, data: { requestId: 'a' } });
    expect(waiters.size).toBe(0);
  });

  test('a timeout removes the waiter', async () => {
    await handleDelegateMessage(wait('d1', 'a', 1), 'gm-id');
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(lastEmit()[1]).toMatchObject({ delegateId: 'd1', success: false, error: 'Relay request timed out' });
    expect(waiters.size).toBe(0);
  });

  test('a failed send answers at once and removes the waiter', async () => {
    send.mockReturnValueOnce(false);

    await handleDelegateMessage(wait('d1', 'a', 30), 'gm-id');

    expect(emit).toHaveBeenCalledTimes(1);
    expect(lastEmit()[1]).toEqual({
      type: 'ws-delegate-result',
      delegateId: 'd1',
      success: false,
      error: 'Failed to send the message over WebSocket',
    });
    expect(waiters.size).toBe(0);

    // The timer is clear: no second answer comes.
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(emit).toHaveBeenCalledTimes(1);
  });
});
