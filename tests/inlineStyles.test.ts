/**
 * inlineDocumentStyles with a small stand-in for the DOM: the Jest environment
 * has no document.
 */
import { loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

/* eslint-disable @typescript-eslint/no-var-requires */
const { inlineDocumentStyles } = require('../src/ts/utils/inlineStyles');
/* eslint-enable @typescript-eslint/no-var-requires */

interface FakeStyle {
  textContent: string;
  attributes: Record<string, string>;
  setAttribute(name: string, value: string): void;
  remove(): void;
}

let styles: FakeStyle[];

function makeStyle(textContent = ''): FakeStyle {
  const el: FakeStyle = {
    textContent,
    attributes: {},
    setAttribute(name, value) { el.attributes[name] = value; },
    remove() { styles = styles.filter(s => s !== el); },
  };
  return el;
}

/** A sheet element: `prepend` puts the style block into the document. */
function makeSheetElement() {
  return { prepend: (el: FakeStyle) => { styles.push(el); } };
}

beforeEach(() => {
  styles = [makeStyle('.core { color: red; }')];
  (global as any).window = { location: { origin: 'http://localhost:30000' } };
  (global as any).document = {
    createElement: () => makeStyle(),
    querySelectorAll: (selector: string) => {
      if (selector.startsWith('link')) return [];
      const not = /^style:not\(\[([^\]]+)\]\)$/.exec(selector);
      if (not) return styles.filter(s => !(not[1] in s.attributes));
      if (selector === 'style') return styles;
      throw new Error(`Selector not in the stand-in: ${selector}`);
    },
  };
});

afterEach(() => {
  delete (global as any).window;
  delete (global as any).document;
});

test('the block of a second sheet does not copy the block of the first sheet', async () => {
  await inlineDocumentStyles(makeSheetElement());
  await inlineDocumentStyles(makeSheetElement());

  expect(styles).toHaveLength(3);
  expect(styles[1].textContent).toBe('.core { color: red; }');
  expect(styles[2].textContent).toBe('.core { color: red; }');
});

test('the cleanup removes only its own block', async () => {
  const cleanupFirst = await inlineDocumentStyles(makeSheetElement());
  await inlineDocumentStyles(makeSheetElement());

  cleanupFirst();

  expect(styles).toHaveLength(2);
  expect(styles[0].textContent).toBe('.core { color: red; }');
});
