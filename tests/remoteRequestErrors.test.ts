/**
 * A module can compare the error text of module.api.remoteRequest(), thus the
 * two texts of release 3.4.1 stay.
 */
import { loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

import { remoteRequest } from '../src/ts/network/remoteRequest';

test('no socket manager gives the 3.4.1 text', async () => {
  await expect(remoteRequest(null, 'other-world', 'create')).rejects.toThrow(
    /^WebSocketManager is not initialized — module is not connected to the relay$/
  );
});

test('no relay connection gives the 3.4.1 text', async () => {
  const manager = { isConnected: () => false, send: jest.fn() } as any;

  await expect(remoteRequest(manager, 'other-world', 'create')).rejects.toThrow(
    /^Not connected to the relay — cannot send remote-request$/
  );
  expect(manager.send).not.toHaveBeenCalled();
});
