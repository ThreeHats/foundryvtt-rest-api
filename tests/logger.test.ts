/**
 * The log level setting keeps the 3.4.1 meaning of each stored value: 0 and 1
 * print each line, 2 (the default) prints info and up, 3 prints warn and up.
 */
import { setupFoundryGlobals } from './helpers/foundry';

let level = 2;
setupFoundryGlobals({ game: { settings: { get: jest.fn(() => level) } } });

import { ModuleLogger } from '../src/ts/utils/logger';
import { SETTINGS } from '../src/ts/constants';

function printed(): string[] {
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  ModuleLogger.debug('debug');
  ModuleLogger.info('info');
  ModuleLogger.warn('warn');
  ModuleLogger.error('error');
  const lines = [...log.mock.calls, ...warn.mock.calls, ...error.mock.calls]
    .map(call => String(call[0]).replace('foundry-rest-api | ', ''));
  jest.restoreAllMocks();
  return lines;
}

test.each([
  [0, 'Debug', ['debug', 'info', 'warn', 'error']],
  [1, 'Info', ['debug', 'info', 'warn', 'error']],
  [2, 'Warn', ['info', 'warn', 'error']],
  [3, 'Error', ['warn', 'error']],
])('level %i keeps the 3.4.1 label %s and prints %j', (setting, label, expected) => {
  level = setting;
  expect(printed()).toEqual(expected);
  const choices = (SETTINGS.DEFAULTS() as any)[SETTINGS.LOG_LEVEL].choices;
  expect(choices[setting]).toBe(`FOUNDRYRESTAPI.Settings.LogLevel.Choices.${label}`);
});

test('the default level prints the info lines', () => {
  level = (SETTINGS.DEFAULTS() as any)[SETTINGS.LOG_LEVEL].default;
  expect(printed()).toContain('info');
});
