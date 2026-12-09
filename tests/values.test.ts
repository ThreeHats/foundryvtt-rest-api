/** Value helpers: the limit of a page. */
import { resolveLimit } from '../src/ts/utils/values';

describe('resolveLimit', () => {
  test('a limit between 0 and 1 gives the fallback, not a page of 0', () => {
    expect(resolveLimit(0.5, 100)).toBe(100);
    expect(resolveLimit('0.9', 100)).toBe(100);
  });

  test('a fraction above 1 rounds down', () => {
    expect(resolveLimit(2.7, 100)).toBe(2);
  });

  test.each([0, -1, null, undefined, '', 'ten', true])('%p gives the fallback', value => {
    expect(resolveLimit(value, 100)).toBe(100);
  });

  test('the maximum applies to the limit and to the fallback', () => {
    expect(resolveLimit(5000, 100)).toBe(1000);
    expect(resolveLimit(600, 200, 500)).toBe(500);
    expect(resolveLimit(undefined, 800, 500)).toBe(500);
  });
});
