/**
 * General-purpose JournalEntryPage CRUD: list, read, create (text and media
 * page types), update, delete and reorder.
 */
import {
  mockUsers,
  makeSocket,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => ({
  ModuleLogger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));


(global as any).Hooks = { once: jest.fn(), on: jest.fn(), callAll: jest.fn() };
(global as any).CONST = { SORT_INTEGER_DENSITY: 100000 };
(global as any).game = {
  system: { id: 'dnd5e' },
  users: {
    get: jest.fn((id: string) => mockUsers.find(u => u.id === id)),
    find: jest.fn((fn: (u: any) => boolean) => mockUsers.find(fn)),
  },
};

/* eslint-disable @typescript-eslint/no-var-requires */
const { router } = require('../src/ts/network/routers/journal');
/* eslint-enable @typescript-eslint/no-var-requires */

function getHandler(actionType: string) {
  const route = router.routes.find((r: any) => r.actionType === actionType);
  if (!route) throw new Error(`Route not registered: ${actionType}`);
  return route.handler;
}


/** A JournalEntry mock with a pages collection and OWNER-permitting entry. */
function makeEntry(overrides: any = {}) {
  const pages = [
    { id: 'page-0', uuid: 'JournalEntry.j1.JournalEntryPage.page-0', name: 'Recap', type: 'text', sort: 100, text: { content: '<p>Session <b>one</b></p>' }, update: jest.fn() },
    { id: 'page-1', uuid: 'JournalEntry.j1.JournalEntryPage.page-1', name: 'Notes', type: 'text', sort: 200, text: { content: '<p>notes</p>' }, update: jest.fn() },
  ];
  for (const p of pages) {
    p.update = jest.fn(async (changes: any) => {
      if (changes.name !== undefined) p.name = changes.name;
      if (changes['text.content'] !== undefined) p.text.content = changes['text.content'];
    });
  }
  return {
    documentName: 'JournalEntry',
    id: 'j1',
    uuid: 'JournalEntry.j1',
    name: 'Adventure Log',
    testUserPermission: jest.fn(() => true),
    pages: {
      contents: pages,
      get: (id: string) => pages.find(p => p.id === id) || null,
    },
    createEmbeddedDocuments: jest.fn(async (_type: string, arr: any[]) =>
      arr.map((d, i) => ({ id: `new-${i}`, uuid: `JournalEntry.j1.JournalEntryPage.new-${i}`, name: d.name, type: d.type, text: d.text, src: d.src, image: d.image }))
    ),
    deleteEmbeddedDocuments: jest.fn(async (_type: string, ids: string[]) => {
      for (const id of ids) {
        const i = pages.findIndex(p => p.id === id);
        if (i >= 0) pages.splice(i, 1);
      }
      return [];
    }),
    updateEmbeddedDocuments: jest.fn(async (_type: string, updates: any[]) => {
      for (const u of updates) {
        const page: any = pages.find(p => p.id === u._id);
        if (page) page.sort = u.sort;
      }
      return [];
    }),
    ...overrides,
  };
}

let entry: any;
beforeEach(() => {
  jest.clearAllMocks();
  entry = makeEntry();
  (global as any).fromUuid = jest.fn(async (uuid: string) => (uuid === 'JournalEntry.j1' ? entry : null));
});

describe('journal-pages-get', () => {
  test('lists pages with stripped text previews', async () => {
    const socket = makeSocket();
    await getHandler('journal-pages-get')({ requestId: '1', uuid: 'JournalEntry.j1' }, socket);
    const msg = socket.last();
    expect(msg.error).toBeUndefined();
    expect(msg.pages).toHaveLength(2);
    expect(msg.pages[0]).toMatchObject({ id: 'page-0', name: 'Recap', type: 'text', sort: 100 });
    expect(msg.pages[0].textPreview).toBe('Session one');
    expect(msg.pages[0].textPreview).not.toContain('<');
  });

  test('rejects a non-journal uuid and a missing entry', async () => {
    const socket = makeSocket();
    (global as any).fromUuid = jest.fn(async () => ({ documentName: 'Actor', uuid: 'Actor.x' }));
    await getHandler('journal-pages-get')({ requestId: '2', uuid: 'Actor.x' }, socket);
    expect(socket.last().error).toMatch(/Not a journal entry/);

    (global as any).fromUuid = jest.fn(async () => null);
    await getHandler('journal-pages-get')({ requestId: '3', uuid: 'JournalEntry.missing' }, socket);
    expect(socket.last().error).toMatch(/not found/);
  });
});

describe('journal-page-get', () => {
  test('returns full page content', async () => {
    const socket = makeSocket();
    await getHandler('journal-page-get')({ requestId: '1', uuid: 'JournalEntry.j1', pageId: 'page-0' }, socket);
    expect(socket.last().page.content).toBe('<p>Session <b>one</b></p>');
  });

  test('errors on unknown page', async () => {
    const socket = makeSocket();
    await getHandler('journal-page-get')({ requestId: '2', uuid: 'JournalEntry.j1', pageId: 'nope' }, socket);
    expect(socket.last().error).toMatch(/Page not found/);
  });
});

describe('page visibility for a player-bound request', () => {
  /** page-0 grants the player OBSERVER, page-1 grants nothing. */
  function hidePageOne() {
    const [visible, hidden] = entry.pages.contents;
    visible.testUserPermission = jest.fn((user: any, level: number) => user.id === 'player-id' && level <= 2);
    hidden.testUserPermission = jest.fn(() => false);
  }

  test('journal-pages-get leaves out a page the player cannot observe', async () => {
    hidePageOne();
    const socket = makeSocket();
    await getHandler('journal-pages-get')({ requestId: '1', uuid: 'JournalEntry.j1', userId: 'player-id' }, socket);
    const msg = socket.last();
    expect(msg.error).toBeUndefined();
    expect(msg.pages.map((p: any) => p.id)).toEqual(['page-0']);
  });

  test('journal-page-get refuses a hidden page with the unknown-page text, by id and by name', async () => {
    hidePageOne();
    const socket = makeSocket();
    await getHandler('journal-page-get')({ requestId: '2', uuid: 'JournalEntry.j1', pageId: 'page-1', userId: 'player-id' }, socket);
    expect(socket.last().error).toBe('Page not found: page-1');

    await getHandler('journal-page-get')({ requestId: '3', uuid: 'JournalEntry.j1', pageId: 'Notes', userId: 'player-id' }, socket);
    expect(socket.last().error).toBe('Page not found: Notes');
  });

  test('journal-page-get returns a page the player can observe', async () => {
    hidePageOne();
    const socket = makeSocket();
    await getHandler('journal-page-get')({ requestId: '4', uuid: 'JournalEntry.j1', pageId: 'page-0', userId: 'player-id' }, socket);
    expect(socket.last().page).toMatchObject({ id: 'page-0', name: 'Recap' });
  });

  test('a GM and an unclaimed request see every page', async () => {
    hidePageOne();
    const socket = makeSocket();
    await getHandler('journal-pages-get')({ requestId: '5', uuid: 'JournalEntry.j1', userId: 'gm-id' }, socket);
    expect(socket.last().pages).toHaveLength(2);

    await getHandler('journal-page-get')({ requestId: '6', uuid: 'JournalEntry.j1', pageId: 'page-1' }, socket);
    expect(socket.last().page).toMatchObject({ id: 'page-1' });
  });
});

describe('page visibility on writes for a player who owns the entry', () => {
  /** The entry grants the player OWNER. page-0 grants OWNER, page-1 grants nothing. */
  function hidePageOne() {
    const [visible, hidden] = entry.pages.contents;
    visible.testUserPermission = jest.fn((user: any) => user.id === 'player-id');
    hidden.testUserPermission = jest.fn(() => false);
    return { visible, hidden };
  }

  test('journal-page-update cannot append to a hidden page and does not return its content', async () => {
    const { hidden } = hidePageOne();
    const socket = makeSocket();
    await getHandler('journal-page-update')(
      { requestId: '1', uuid: 'JournalEntry.j1', pageId: 'page-1', content: '', mode: 'append', userId: 'player-id' }, socket
    );
    const msg = socket.last();
    expect(msg.error).toBe('Page not found: page-1');
    expect(msg.page).toBeUndefined();
    expect(JSON.stringify(msg)).not.toContain('<p>notes</p>');
    expect(hidden.update).not.toHaveBeenCalled();
  });

  test('journal-page-update refuses a page the player can observe but not own', async () => {
    const { visible } = hidePageOne();
    visible.testUserPermission = jest.fn((user: any, level: number) => user.id === 'player-id' && level <= 2);
    const socket = makeSocket();
    await getHandler('journal-page-update')(
      { requestId: '2', uuid: 'JournalEntry.j1', pageId: 'page-0', content: 'x', userId: 'player-id' }, socket
    );
    expect(socket.last().error).toMatch(/does not have permission to update 'Recap'/);
    expect(visible.update).not.toHaveBeenCalled();
  });

  test('journal-page-update writes a page the player owns', async () => {
    hidePageOne();
    const socket = makeSocket();
    await getHandler('journal-page-update')(
      { requestId: '3', uuid: 'JournalEntry.j1', pageId: 'page-0', content: '<p>more</p>', mode: 'append', userId: 'player-id' }, socket
    );
    expect(socket.last().error).toBeUndefined();
    expect(entry.pages.get('page-0').text.content).toBe('<p>Session <b>one</b></p><p>more</p>');
  });

  test('journal-page-delete refuses a hidden page and deletes nothing', async () => {
    hidePageOne();
    const socket = makeSocket();
    await getHandler('journal-page-delete')(
      { requestId: '4', uuid: 'JournalEntry.j1', pageId: 'Notes', userId: 'player-id' }, socket
    );
    expect(socket.last().error).toBe('Page not found: Notes');
    expect(entry.deleteEmbeddedDocuments).not.toHaveBeenCalled();
  });

  test('journal-pages-reorder refuses a page the player can observe but not own', async () => {
    const { visible, hidden } = hidePageOne();
    hidden.testUserPermission = jest.fn((user: any, level: number) => user.id === 'player-id' && level <= 2);
    const socket = makeSocket();

    await getHandler('journal-pages-reorder')(
      { requestId: '7', uuid: 'JournalEntry.j1', pageIds: ['page-1', 'page-0'], userId: 'player-id' }, socket
    );

    expect(socket.last().error).toBe("User 'PlayerOne' does not have permission to reorder 'Notes'");
    expect(entry.updateEmbeddedDocuments).not.toHaveBeenCalled();
    expect([visible.sort, hidden.sort]).toEqual([100, 200]);
  });

  test('journal-pages-reorder refuses a hidden page and leaves it out of unchanged', async () => {
    hidePageOne();
    const socket = makeSocket();
    await getHandler('journal-pages-reorder')(
      { requestId: '5', uuid: 'JournalEntry.j1', pageIds: ['page-1', 'page-0'], userId: 'player-id' }, socket
    );
    expect(socket.last().error).toBe('Page not found: page-1');
    expect(entry.updateEmbeddedDocuments).not.toHaveBeenCalled();

    await getHandler('journal-pages-reorder')(
      { requestId: '6', uuid: 'JournalEntry.j1', pageIds: ['page-0'], userId: 'player-id' }, socket
    );
    const msg = socket.last();
    expect(msg.error).toBeUndefined();
    expect(msg.unchanged).toEqual([]);
    expect(JSON.stringify(msg)).not.toContain('Notes');
  });
});

describe('journal-page-create', () => {
  test('creates a text page with HTML format and returns its id', async () => {
    const socket = makeSocket();
    await getHandler('journal-page-create')({ requestId: '1', uuid: 'JournalEntry.j1', name: 'Session 2', content: '<p>hi</p>' }, socket);
    const msg = socket.last();
    expect(msg.error).toBeUndefined();
    expect(msg.pageId).toBe('new-0');
    const arg = entry.createEmbeddedDocuments.mock.calls[0];
    expect(arg[0]).toBe('JournalEntryPage');
    expect(arg[1][0]).toMatchObject({ name: 'Session 2', type: 'text' });
    expect(arg[1][0].text).toEqual({ content: '<p>hi</p>', format: 1 });
  });

  test('a page with no sort goes after the last page, as in the Foundry UI', async () => {
    const [recap, notes] = entry.pages.contents;
    recap.sort = 100000;
    notes.sort = 200000;
    const create = (data: any) => getHandler('journal-page-create')(
      { requestId: '1', uuid: 'JournalEntry.j1', name: 'Appendix', ...data }, makeSocket());

    await create({});
    await create({ sort: 5 });
    entry.pages.contents.length = 0;
    await create({});

    expect(entry.createEmbeddedDocuments.mock.calls.map((c: any[]) => c[1][0].sort)).toEqual([300000, 5, 100000]);
  });

  test('never reads the WS envelope type as the page type', async () => {
    const socket = makeSocket();
    await getHandler('journal-page-create')({ requestId: '2', uuid: 'JournalEntry.j1', name: 'P', type: 'journal-page-create' }, socket);
    expect(entry.createEmbeddedDocuments.mock.calls[0][1][0].type).toBe('text');
  });

  test('requires a name', async () => {
    const socket = makeSocket();
    await getHandler('journal-page-create')({ requestId: '3', uuid: 'JournalEntry.j1' }, socket);
    expect(socket.last().error).toMatch(/'name' is required/);
    expect(entry.createEmbeddedDocuments).not.toHaveBeenCalled();
  });
});

describe('journal-page-update', () => {
  test('replace overwrites the content, append adds to it', async () => {
    const socket = makeSocket();
    await getHandler('journal-page-update')({ requestId: '1', uuid: 'JournalEntry.j1', pageId: 'page-1', content: '<p>replaced</p>' }, socket);
    expect(entry.pages.get('page-1').text.content).toBe('<p>replaced</p>');

    await getHandler('journal-page-update')({ requestId: '2', uuid: 'JournalEntry.j1', pageId: 'page-1', content: '<p>added</p>', mode: 'append' }, socket);
    expect(entry.pages.get('page-1').text.content).toBe('<p>replaced</p><p>added</p>');
  });

  test('rejects an invalid mode and an empty update', async () => {
    const socket = makeSocket();
    await getHandler('journal-page-update')({ requestId: '3', uuid: 'JournalEntry.j1', pageId: 'page-0', mode: 'prepend', content: 'x' }, socket);
    expect(socket.last().error).toMatch(/Invalid mode/);

    await getHandler('journal-page-update')({ requestId: '4', uuid: 'JournalEntry.j1', pageId: 'page-0' }, socket);
    expect(socket.last().error).toMatch(/Nothing to update/);
  });

  test('a claimed player who can see the entry but does not own it is rejected', async () => {
    const socket = makeSocket();
    entry.testUserPermission = jest.fn((_user: any, level: number) => level <= 2);
    await getHandler('journal-page-update')({ requestId: '5', uuid: 'JournalEntry.j1', pageId: 'page-0', content: 'x', userId: 'player-id' }, socket);
    expect(socket.last().error).toBe("User 'PlayerOne' does not have permission to update pages on 'Adventure Log'");
  });
});

describe('an entry that the player cannot see', () => {
  const calls: [string, any][] = [
    ['journal-pages-get', {}],
    ['journal-page-get', { pageId: 'page-0' }],
    ['journal-page-create', { name: 'New' }],
    ['journal-page-update', { pageId: 'page-0', content: 'x' }],
    ['journal-page-delete', { pageId: 'page-0' }],
    ['journal-pages-reorder', { pageIds: ['page-0'] }],
  ];

  test.each(calls)('%s replies as for an entry that does not exist, with no name', async (action, data) => {
    entry.testUserPermission = jest.fn(() => false);
    const socket = makeSocket();

    await getHandler(action)({ requestId: '1', uuid: 'JournalEntry.j1', userId: 'player-id', ...data }, socket);

    expect(socket.last().error).toBe('Journal entry not found: JournalEntry.j1');
    expect(JSON.stringify(socket.last())).not.toContain('Adventure Log');
    expect(entry.createEmbeddedDocuments).not.toHaveBeenCalled();
    expect(entry.deleteEmbeddedDocuments).not.toHaveBeenCalled();
    expect(entry.updateEmbeddedDocuments).not.toHaveBeenCalled();
  });

  test('a GM and a request with no user still get the entry', async () => {
    entry.testUserPermission = jest.fn(() => false);
    const socket = makeSocket();

    await getHandler('journal-pages-get')({ requestId: '1', uuid: 'JournalEntry.j1', userId: 'gm-id' }, socket);
    expect(socket.last().name).toBe('Adventure Log');
    await getHandler('journal-pages-get')({ requestId: '2', uuid: 'JournalEntry.j1' }, socket);
    expect(socket.last().name).toBe('Adventure Log');
  });
});


describe('journal-page-delete', () => {
  test('deletes the page and reports it', async () => {
    const socket = makeSocket();
    await getHandler('journal-page-delete')({ requestId: '1', uuid: 'JournalEntry.j1', pageId: 'page-0' }, socket);

    const msg = socket.last();
    expect(msg.error).toBeUndefined();
    expect(entry.deleteEmbeddedDocuments).toHaveBeenCalledWith('JournalEntryPage', ['page-0']);
    expect(msg).toMatchObject({ deleted: true, pageId: 'page-0', page: { name: 'Recap' } });
  });

  test('resolves the page by name as well as id', async () => {
    const socket = makeSocket();
    await getHandler('journal-page-delete')({ requestId: '1', uuid: 'JournalEntry.j1', pageId: 'notes' }, socket);
    expect(entry.deleteEmbeddedDocuments).toHaveBeenCalledWith('JournalEntryPage', ['page-1']);
  });

  test('errors on an unknown page and deletes nothing', async () => {
    const socket = makeSocket();
    await getHandler('journal-page-delete')({ requestId: '1', uuid: 'JournalEntry.j1', pageId: 'ghost' }, socket);
    expect(socket.last().error).toMatch(/Page not found/);
    expect(entry.deleteEmbeddedDocuments).not.toHaveBeenCalled();
  });
});

describe('journal-pages-reorder', () => {
  test('assigns ascending sort values in the requested order', async () => {
    const socket = makeSocket();
    await getHandler('journal-pages-reorder')(
      { requestId: '1', uuid: 'JournalEntry.j1', pageIds: ['page-1', 'page-0'] }, socket
    );

    const msg = socket.last();
    expect(msg.error).toBeUndefined();
    expect(entry.updateEmbeddedDocuments).toHaveBeenCalledWith('JournalEntryPage', [
      { _id: 'page-1', sort: 100000 },
      { _id: 'page-0', sort: 200000 },
    ]);
    expect(msg.order.map((p: any) => p.id)).toEqual(['page-1', 'page-0']);
  });

  /** The page names in the order that Foundry shows them. */
  const shownOrder = () => [...entry.pages.contents].sort((a: any, b: any) => a.sort - b.sort).map((p: any) => p.name);

  test('a page that the request does not list stays after the listed pages, with its sort', async () => {
    const [recap, notes] = entry.pages.contents;
    recap.sort = 100000;
    notes.sort = 200000;
    // A page with the schema default sort, lower than each value that a plain 1..n reorder writes.
    entry.pages.contents.push({ id: 'page-2', name: 'Appendix', type: 'text', sort: 0, text: { content: '' } });
    const socket = makeSocket();

    await getHandler('journal-pages-reorder')(
      { requestId: '1', uuid: 'JournalEntry.j1', pageIds: ['page-1', 'page-0'] }, socket
    );

    expect(shownOrder()).toEqual(['Notes', 'Recap', 'Appendix']);
    expect(entry.pages.get('page-2').sort).toBe(0);
    expect(notes.sort - recap.sort).toBe(-100000);
    expect(socket.last().unchanged).toEqual([{ id: 'page-2', name: 'Appendix' }]);
  });

  test('listed pages keep the plain values when the other pages are far above them', async () => {
    const [recap, notes] = entry.pages.contents;
    recap.sort = 900000;
    notes.sort = 800000;
    entry.pages.contents.push({ id: 'page-2', name: 'Appendix', type: 'text', sort: 700000, text: { content: '' } });

    await getHandler('journal-pages-reorder')(
      { requestId: '1', uuid: 'JournalEntry.j1', pageIds: ['page-0', 'page-1'] }, makeSocket()
    );

    expect([recap.sort, notes.sort]).toEqual([100000, 200000]);
    expect(shownOrder()).toEqual(['Recap', 'Notes', 'Appendix']);
  });

  test('pages left out keep their order and are reported as unchanged', async () => {
    const socket = makeSocket();
    await getHandler('journal-pages-reorder')(
      { requestId: '1', uuid: 'JournalEntry.j1', pageIds: ['page-1'] }, socket
    );

    expect(socket.last().unchanged).toEqual([{ id: 'page-0', name: 'Recap' }]);
  });

  test('a bad id rejects the whole reorder rather than half-applying it', async () => {
    const socket = makeSocket();
    await getHandler('journal-pages-reorder')(
      { requestId: '1', uuid: 'JournalEntry.j1', pageIds: ['page-1', 'ghost'] }, socket
    );

    expect(socket.last().error).toMatch(/Page not found/);
    expect(entry.updateEmbeddedDocuments).not.toHaveBeenCalled();
  });

  test('rejects a duplicated page and a missing list', async () => {
    const socket = makeSocket();
    await getHandler('journal-pages-reorder')(
      { requestId: '1', uuid: 'JournalEntry.j1', pageIds: ['page-0', 'page-0'] }, socket
    );
    expect(socket.last().error).toMatch(/more than once/);

    await getHandler('journal-pages-reorder')({ requestId: '2', uuid: 'JournalEntry.j1' }, socket);
    expect(socket.last().error).toMatch(/'pageIds' is required/);
  });
});

describe('non-text page types', () => {
  test('creates an image page with src and caption', async () => {
    const socket = makeSocket();
    await getHandler('journal-page-create')(
      { requestId: '1', uuid: 'JournalEntry.j1', name: 'Map', pageType: 'image', src: 'worlds/x/map.webp', caption: 'The keep' },
      socket
    );

    expect(socket.last().error).toBeUndefined();
    const created = entry.createEmbeddedDocuments.mock.calls[0][1][0];
    expect(created).toMatchObject({ name: 'Map', type: 'image', src: 'worlds/x/map.webp', image: { caption: 'The keep' } });
    expect(created.text).toBeUndefined();
  });

  test('a media page without src is an error, not a blank page', async () => {
    const socket = makeSocket();
    await getHandler('journal-page-create')(
      { requestId: '1', uuid: 'JournalEntry.j1', name: 'Handout', pageType: 'pdf' }, socket
    );

    expect(socket.last().error).toMatch(/requires 'src'/);
    expect(entry.createEmbeddedDocuments).not.toHaveBeenCalled();
  });

  test('rejects an unknown page type', async () => {
    const socket = makeSocket();
    await getHandler('journal-page-create')(
      { requestId: '1', uuid: 'JournalEntry.j1', name: 'X', pageType: 'hologram' }, socket
    );
    expect(socket.last().error).toMatch(/Invalid pageType/);
  });

  test('content and src are not interchangeable across page types', async () => {
    const socket = makeSocket();
    await getHandler('journal-page-update')(
      { requestId: '1', uuid: 'JournalEntry.j1', pageId: 'page-0', src: 'a.webp' }, socket
    );
    expect(socket.last().error).toMatch(/Cannot set 'src' on a text page/);
  });

});

describe('markdown text pages', () => {
  /** A stand-in for the showdown global that Foundry loads on each client. */
  class FakeConverter {
    constructor(public options: any) {}
    makeHtml(source: string) { return `<html tables="${this.options.tables}">${source}</html>`; }
    makeMarkdown(html: string) { return `md(${html})`; }
  }

  function markdownPage(text: any) {
    const page: any = { id: 'md', uuid: 'JournalEntry.j1.JournalEntryPage.md', name: 'MD', type: 'text', sort: 300, text };
    page.update = jest.fn();
    entry.pages.contents.push(page);
    return page;
  }

  const update = (data: any) => {
    const socket = makeSocket();
    return getHandler('journal-page-update')({ requestId: 'u', uuid: 'JournalEntry.j1', pageId: 'md', ...data }, socket)
      .then(() => socket.last());
  };

  beforeEach(() => {
    (global as any).CONST.SHOWDOWN_OPTIONS = { tables: true };
    (global as any).showdown = { Converter: FakeConverter };
  });
  afterEach(() => {
    delete (global as any).showdown;
  });

  test('create stores the source in text.markdown and the HTML in text.content', async () => {
    await getHandler('journal-page-create')(
      { requestId: '1', uuid: 'JournalEntry.j1', name: 'MD', content: '# hi', format: 'markdown' }, makeSocket()
    );

    expect(entry.createEmbeddedDocuments.mock.calls[0][1][0].text).toEqual({
      markdown: '# hi', content: '<html tables="true"># hi</html>', format: 2,
    });
  });

  test('create with no converter on the client sends the source only', async () => {
    delete (global as any).showdown;

    await getHandler('journal-page-create')(
      { requestId: '1', uuid: 'JournalEntry.j1', name: 'MD', content: '# hi', format: 'markdown' }, makeSocket()
    );

    expect(entry.createEmbeddedDocuments.mock.calls[0][1][0].text).toEqual({ markdown: '# hi', format: 2 });
  });

  test('replace and append write the two fields of a markdown page', async () => {
    const page = markdownPage({ format: 2, markdown: '# old', content: '<h1>old</h1>' });

    expect((await update({ content: '# new' })).error).toBeUndefined();
    expect(page.update).toHaveBeenLastCalledWith({
      'text.markdown': '# new', 'text.content': '<html tables="true"># new</html>',
    });

    await update({ content: '\n- more', mode: 'append' });
    expect(page.update).toHaveBeenLastCalledWith({
      'text.markdown': '# old\n- more', 'text.content': '<html tables="true"># old\n- more</html>',
    });
  });

  test('append to a markdown page with HTML only converts the HTML first', async () => {
    const page = markdownPage({ format: 2, content: ' <p>old</p> ' });

    await update({ content: '+new', mode: 'append' });

    expect(page.update.mock.calls[0][0]['text.markdown']).toBe('md(<p>old</p>)+new');
  });

  test('append with no converter and no source is refused, and writes nothing', async () => {
    delete (global as any).showdown;
    const page = markdownPage({ format: 2, content: '<p>old</p>' });

    const msg = await update({ content: '+new', mode: 'append' });

    expect(msg.error).toBe("Cannot append to 'MD': the page has no markdown source. Use mode replace.");
    expect(page.update).not.toHaveBeenCalled();
  });

  test('an HTML page still gets text.content only', async () => {
    const page = markdownPage({ format: 1, content: '<p>a</p>' });

    await update({ content: '<p>b</p>', mode: 'append' });

    expect(page.update).toHaveBeenCalledWith({ 'text.content': '<p>a</p><p>b</p>' });
  });
});
