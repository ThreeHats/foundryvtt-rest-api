/**
 * Scene events. Foundry has no "activateScene" hook, thus the activate event
 * comes from updateScene (and createScene) with active: true.
 */
import { setupFoundryGlobals, docCollection, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { enableEventChannel, disableEventChannel } = require('../src/ts/network/eventChannels');
/* eslint-enable @typescript-eslint/no-var-requires */

let send: jest.Mock;

function registeredHooks(): Record<string, (...args: any[]) => void> {
  const out: Record<string, (...args: any[]) => void> = {};
  for (const [name, fn] of ((global as any).Hooks.on as jest.Mock).mock.calls) out[name] = fn;
  return out;
}

beforeEach(() => {
  jest.clearAllMocks();
  send = jest.fn();
  (global as any).game.modules = docCollection([
    { id: 'foundry-rest-api', socketManager: { isConnected: () => true, send } },
  ]);
  disableEventChannel('scene-events');
  enableEventChannel('scene-events');
});

test('the channel does not register the activateScene hook', () => {
  expect(registeredHooks().activateScene).toBeUndefined();
});

test('updateScene with active true sends scene-activate', () => {
  registeredHooks().updateScene({ id: 's1', name: 'Cave' }, { active: true }, {}, 'gm-id');
  expect(send).toHaveBeenCalledWith({
    type: 'scene-event',
    data: { sceneId: 's1', eventType: 'scene-activate', name: 'Cave' },
  });
});

test('updateScene for other changes or a deactivation sends nothing', () => {
  const hook = registeredHooks().updateScene;
  hook({ id: 's1', name: 'Cave' }, { name: 'Cavern' }, {}, 'gm-id');
  hook({ id: 's2', name: 'Old' }, { active: false }, {}, 'gm-id');
  expect(send).not.toHaveBeenCalled();
});

test('createScene of an active scene sends scene-activate', () => {
  const hook = registeredHooks().createScene;
  hook({ id: 's3', name: 'Inactive', active: false }, {}, 'gm-id');
  hook({ id: 's4', name: 'New', active: true }, {}, 'gm-id');
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0].data).toMatchObject({ sceneId: 's4', eventType: 'scene-activate' });
});
