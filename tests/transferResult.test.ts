/**
 * transfer-result notifications.
 *
 * Every field of the result comes from the relay, and ui.notifications renders
 * its message as HTML. v12 renders it raw: `client/ui/notifications.js` builds
 * the list item with jQuery from an interpolated string, so an unescaped payload
 * runs script in the browser of the GM. v13 and v14 clean the message against an
 * allowlist (`foundry.utils.cleanHTML`), which stops script but still renders
 * markup. Escaping at the sink holds on all three.
 */
import { getHandler, setupFoundryGlobals, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals({
  globals: {
    ui: { notifications: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } },
  },
});

/* eslint-disable @typescript-eslint/no-var-requires */
const { router } = require('../src/ts/network/routers/transfer');
/* eslint-enable @typescript-eslint/no-var-requires */

const handler = getHandler(router, 'transfer-result');
const PAYLOAD = '<img src=x onerror="alert(1)">';

beforeEach(() => {
  jest.clearAllMocks();
});

test('a script payload in a failed transfer is escaped', () => {
  handler({ requestId: 'r1', success: false, error: PAYLOAD }, undefined);

  const message = ((global as any).ui.notifications.error as jest.Mock).mock.calls[0][0];
  expect(message).not.toContain('<img');
  expect(message).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
});

test('a script payload in a successful transfer is escaped', () => {
  handler({
    requestId: 'r2',
    success: true,
    data: { entityType: PAYLOAD, targetClientId: '<script>alert(2)</script>' },
  }, undefined);

  const message = ((global as any).ui.notifications.info as jest.Mock).mock.calls[0][0];
  expect(message).not.toContain('<img');
  expect(message).not.toContain('<script');
  expect(message).toContain('&lt;script&gt;');
});
