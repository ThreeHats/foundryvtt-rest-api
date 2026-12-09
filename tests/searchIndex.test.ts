/** The search index: formattedMatch is HTML, thus each part of the name is escaped. */
import { docCollection, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

const names = [
  '<img src=x onerror=alert(1)>',
  'Bow & Arrow',
  'Staff of <b>Power</b>',
  'Old "Quoted" Rope',
];
const items = names.map((name, i) => ({ documentName: 'Item', id: `i${i}`, uuid: `Item.i${i}`, name, type: 'loot' }));

(global as any).game = { items: docCollection(items), packs: { contents: [] } };

/* eslint-disable @typescript-eslint/no-var-requires */
const { searchIndex } = require('../src/ts/utils/searchIndex');
/* eslint-enable @typescript-eslint/no-var-requires */

async function formatted(query: string): Promise<Record<string, string>> {
  const hits = await searchIndex.search(query);
  return Object.fromEntries(hits.map((h: any) => [h.entry.name, h.formattedMatch]));
}

beforeAll(() => searchIndex.build());

test('an exact match escapes the name', async () => {
  expect((await formatted(names[0]))[names[0]]).toBe('<strong>&lt;img src=x onerror=alert(1)&gt;</strong>');
});

test('a prefix match escapes the two parts', async () => {
  expect((await formatted('bow &'))['Bow & Arrow']).toBe('<strong>Bow &amp;</strong> Arrow');
});

test('a substring match escapes the three parts', async () => {
  expect((await formatted('of <b>'))['Staff of <b>Power</b>'])
    .toBe('Staff <strong>of &lt;b&gt;</strong>Power&lt;/b&gt;');
});

test('a subsequence match escapes the name', async () => {
  expect((await formatted('sfp'))['Staff of <b>Power</b>']).toBe('Staff of &lt;b&gt;Power&lt;/b&gt;');
  expect((await formatted('oqr'))['Old "Quoted" Rope']).toBe('Old &quot;Quoted&quot; Rope');
});

test('an empty query escapes the name', async () => {
  expect((await formatted(''))['Bow & Arrow']).toBe('Bow &amp; Arrow');
});

test('the entry keeps the raw name', async () => {
  const hits = await searchIndex.search('Bow & Arrow');
  expect(hits[0].entry.name).toBe('Bow & Arrow');
});

describe('exclude', () => {
  const all = async () => (await searchIndex.search('o')).map((h: any) => h.entry.name);

  test('an entry that exclude drops uses no place in the limit', async () => {
    const ranked = await all();
    expect(ranked.length).toBeGreaterThan(2);
    const exclude = (entry: any) => entry.name === ranked[0];

    const hits = await searchIndex.search('o', { limit: 2, exclude });

    expect(hits.map((h: any) => h.entry.name)).toEqual(ranked.slice(1, 3));
  });

  test('the result with exclude is the first N of the list with no dropped entry', async () => {
    const ranked = await all();
    for (const dropped of ranked) {
      const kept = ranked.filter((name: string) => name !== dropped);
      for (let limit = 1; limit <= ranked.length; limit++) {
        const hits = await searchIndex.search('o', { limit, exclude: (entry: any) => entry.name === dropped });
        expect(hits.map((h: any) => h.entry.name)).toEqual(kept.slice(0, limit));
      }
    }
  });

  test('exclude runs only for an entry that matches the query, and it stops at the limit', async () => {
    const exclude = jest.fn(() => false);

    await searchIndex.search('Bow & Arrow', { exclude });
    expect(exclude.mock.calls.map((call: any[]) => call[0].name)).toEqual(['Bow & Arrow']);

    exclude.mockClear();
    await searchIndex.search('', { limit: 2, exclude });
    expect(exclude).toHaveBeenCalledTimes(2);
  });
});
