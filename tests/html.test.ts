/** HTML helpers: escaping for output, and stripping for previews/exports. */
import { escapeHtml, decodeHtmlEntities, stripHtml, htmlExcerpt } from '../src/ts/utils/html';

describe('escapeHtml', () => {
  test('escapes the five characters that break HTML text and attributes', () => {
    expect(escapeHtml(`<img src=x onerror="alert('1')">&`))
      .toBe('&lt;img src=x onerror=&quot;alert(&#39;1&#39;)&quot;&gt;&amp;');
  });

  test('null and undefined become an empty string, not "null"', () => {
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(undefined)).toBe('');
    expect(escapeHtml(0)).toBe('0');
  });
});

describe('decodeHtmlEntities', () => {
  test('reverses escapeHtml', () => {
    const raw = `<b>"a" & 'b'</b>`;
    expect(decodeHtmlEntities(escapeHtml(raw))).toBe(raw);
  });

  test('decodes the ampersand last so double-escaping survives one pass', () => {
    expect(decodeHtmlEntities('&amp;lt;')).toBe('&lt;');
  });
});

describe('stripHtml', () => {
  test('collapses to a single line by default', () => {
    expect(stripHtml('<p>Hello</p>\n<p>world</p>')).toBe('Hello world');
  });

  test('tags become separators, so words are not run together', () => {
    expect(stripHtml('<b>one</b><i>two</i>')).toBe('one two');
  });

  test('preserveLineBreaks keeps paragraph structure', () => {
    expect(stripHtml('<p>one</p><p>two</p><br>three', { preserveLineBreaks: true }))
      .toBe('one\ntwo\nthree');
  });

  test('decodes entities in both modes', () => {
    expect(stripHtml('<p>a &amp; b &nbsp;c</p>')).toBe('a & b c');
    expect(stripHtml('<p>a &amp; b</p>', { preserveLineBreaks: true })).toBe('a & b');
  });

  test('null becomes an empty string and plain text is unchanged', () => {
    expect(stripHtml(null)).toBe('');
    expect(stripHtml('just text')).toBe('just text');
  });
});

describe('htmlExcerpt', () => {
  test('truncates with an ellipsis so partial text is recognizable', () => {
    const long = `<p>${'a'.repeat(250)}</p>`;
    const out = htmlExcerpt(long);
    expect(out).toHaveLength(201); // 200 chars + ellipsis
    expect(out.endsWith('…')).toBe(true);
  });

  test('short text is returned whole, with no ellipsis', () => {
    expect(htmlExcerpt('<p>short</p>')).toBe('short');
  });

  test('respects a custom length', () => {
    expect(htmlExcerpt('<p>abcdefghij</p>', 4)).toBe('abcd…');
  });
});
