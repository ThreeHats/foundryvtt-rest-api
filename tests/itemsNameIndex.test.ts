/** add-item by name with the real search index: embedded copies do not hide the source item. */
import { gmUser, mockUsers, docCollection, loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

const srdPack = {
  collection: 'dnd5e.items', title: 'Items (SRD)', documentName: 'Item',
  getIndex: async () => ({
    contents: [{ _id: 'arrow0', name: 'Arrows', type: 'consumable', uuid: 'Compendium.dnd5e.items.Item.arrow0' }],
  }),
};

const g = global as any;
g.Hooks = { once: jest.fn(), on: jest.fn(), callAll: jest.fn() };
g.game = {
  system: { id: 'dnd5e', version: '4.0.0' },
  user: { ...gmUser },
  users: docCollection(mockUsers),
  packs: { contents: [srdPack], get: (id: string) => (id === srdPack.collection ? srdPack : undefined) },
};
g.fromUuid = jest.fn(async (uuid: string) => ({ documentName: 'Item', uuid, name: 'Arrows' }));

/* eslint-disable @typescript-eslint/no-var-requires */
const { resolveSourceItem } = require('../src/ts/network/routers/items');
const { searchIndex } = require('../src/ts/utils/searchIndex');
/* eslint-enable @typescript-eslint/no-var-requires */

/** The createItem and updateItem hooks put each embedded copy in the index. */
function indexCopies(count: number) {
  for (let i = 0; i < count; i++) {
    searchIndex.updateFromDocument({
      documentName: 'Item', id: `i${i}`, uuid: `Actor.actor${i}.Item.i${i}`, name: 'Arrows', type: 'consumable',
    });
  }
}

beforeEach(() => searchIndex.build());

test('the name resolves to the compendium source after 20 copies are in the index', async () => {
  indexCopies(20);
  const found = await resolveSourceItem({ itemName: 'Arrows' }, null);
  expect(found.uuid).toBe('Compendium.dnd5e.items.Item.arrow0');
});

test('the index keeps the copies, thus the search action does not change', async () => {
  indexCopies(3);
  const hits = await searchIndex.search('Arrows', { filters: { documentType: 'Item' } });
  expect(hits.map((h: any) => h.entry.uuid)).toEqual([
    'Actor.actor0.Item.i0', 'Actor.actor1.Item.i1', 'Actor.actor2.Item.i2', 'Compendium.dnd5e.items.Item.arrow0',
  ]);
});
