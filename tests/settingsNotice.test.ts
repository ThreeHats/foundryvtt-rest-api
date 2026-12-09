/**
 * The settings-change notice. The updateSetting hook fires on every client, thus
 * only the client of the user who made the change posts the GM whisper.
 */
import { setupFoundryGlobals, docCollection, gmUser, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

const otherGm = { id: 'gm-2', name: 'SecondGM', isGM: true, role: 4, active: true };
const create = jest.fn(async (data: any) => data);
setupFoundryGlobals({ globals: { ChatMessage: { create } } });

/* eslint-disable @typescript-eslint/no-var-requires */
const { onSensitiveSettingChange, moduleNoticeFlags } = require('../src/ts/utils/moduleNotify');
/* eslint-enable @typescript-eslint/no-var-requires */

let send: jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  send = jest.fn();
  (global as any).game.users = docCollection([gmUser, otherGm]);
  (global as any).game.modules = docCollection([
    { id: 'foundry-rest-api', socketManager: { isConnected: () => true, send } },
  ]);
  (global as any).ui = { notifications: { warn: jest.fn() } };
});

const flush = () => new Promise(r => setImmediate(r));

test('the client of the changer posts one flagged whisper that names the changer', async () => {
  (global as any).game.user = otherGm;
  onSensitiveSettingChange({ key: 'foundry-rest-api.allowExecuteJs' }, 'gm-2');
  await flush();

  expect(create).toHaveBeenCalledTimes(1);
  const message = create.mock.calls[0][0];
  expect(message.content).toContain('SecondGM changed');
  expect(message.flags).toEqual({ 'foundry-rest-api': { notice: 'settings-change' } });
});

test('another client posts no whisper, and the relay event names the changer', async () => {
  (global as any).game.user = { ...gmUser };
  onSensitiveSettingChange({ key: 'foundry-rest-api.allowExecuteJs' }, 'gm-2');
  await flush();

  expect(create).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledWith(expect.objectContaining({
    type: 'module-notify', event: 'settings-change', actor: 'SecondGM',
  }));
});

test.each([
  'wsRelayUrl', 'pairedRelayUrl', 'clientId', 'serverFingerprint',
  'allowExecuteJs', 'allowMacroExecute', 'allowMacroWrite',
  'codeExecutionPermission', 'notifyOnExecuteJs', 'notifyOnMacroExecute',
])('a change of %s posts the whisper', async (key) => {
  onSensitiveSettingChange({ key: `foundry-rest-api.${key}` }, 'gm-id');
  await flush();
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0].content).toContain(`<code>${key}</code>`);
});

test('a setting that is not sensitive posts nothing', async () => {
  onSensitiveSettingChange({ key: 'foundry-rest-api.logLevel' }, 'gm-id');
  await flush();
  expect(create).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

test('moduleNoticeFlags puts the kind under flags[moduleId].notice', () => {
  expect(moduleNoticeFlags('macro-execute')).toEqual({ 'foundry-rest-api': { notice: 'macro-execute' } });
});
