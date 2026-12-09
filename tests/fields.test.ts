/** utils/fields: the paths of the `fields` parameter, and the selection from serialized data. */
import { parseFields, pickFields, MAX_FIELD_PATHS, MAX_FIELD_PATH_LENGTH, KEPT_KEYS } from '../src/ts/utils/fields';

const actor = () => ({
  _id: 'a1',
  uuid: 'Actor.a1',
  name: 'Hero',
  type: 'character',
  img: 'hero.png',
  system: {
    attributes: { hp: { value: 7, max: 12 }, ac: { value: 15 } },
    details: { biography: { value: 'Long text', public: '' } },
  },
  items: [
    { _id: 'i1', name: 'Sword', type: 'weapon', system: { quantity: 1 } },
    { _id: 'i2', name: 'Arrow', type: 'consumable', system: { quantity: 20 } },
  ],
  flags: { core: { sheetLock: false } },
  ownership: { default: 0 },
});

const pick = (data: unknown, fields: unknown) => pickFields(data, parseFields(fields)!);

describe('parseFields', () => {
  test.each([
    ['undefined', undefined],
    ['null', null],
    ['an empty string', ''],
    ['spaces and commas only', ' , ,'],
    ['an empty array', []],
    ['an array of empty strings', ['', ' ']],
  ])('%s names no path', (_label, raw) => {
    expect(parseFields(raw)).toBeNull();
  });

  test('a string gives one path for each comma entry', () => {
    expect(parseFields('name,system.attributes.hp')).toEqual([['name'], ['system', 'attributes', 'hp']]);
  });

  test('spaces around a path and empty entries are ignored', () => {
    expect(parseFields(' name , ,items.name,')).toEqual([['name'], ['items', 'name']]);
  });

  test('an array of strings gives the same paths as the comma list', () => {
    expect(parseFields(['name', 'system.attributes.hp'])).toEqual(parseFields('name,system.attributes.hp'));
  });

  test('an array entry can hold a comma list', () => {
    expect(parseFields(['name,type', 'img'])).toEqual([['name'], ['type'], ['img']]);
  });

  test.each([
    ['a number', 5],
    ['a boolean', true],
    ['an object', { name: true }],
    ['an array with a number', ['name', 5]],
    ['an array with an array', [['name']]],
    ['an array with null', ['name', null]],
  ])('%s is refused', (_label, raw) => {
    expect(() => parseFields(raw)).toThrow("'fields' must be a comma list of paths or an array of strings");
  });

  test('the limit of paths is 50', () => {
    expect(MAX_FIELD_PATHS).toBe(50);
    const paths = Array.from({ length: 50 }, (_v, i) => `f${i}`);

    expect(parseFields(paths.join(','))).toHaveLength(50);
    expect(() => parseFields([...paths, 'more'].join(','))).toThrow("'fields' can hold 50 paths at most");
    expect(() => parseFields([...paths, 'more'])).toThrow("'fields' can hold 50 paths at most");
  });

  test('a path that selects nothing still counts for the limit', () => {
    const paths = Array.from({ length: 51 }, () => '__proto__');

    expect(() => parseFields(paths)).toThrow("'fields' can hold 50 paths at most");
  });

  test('the limit of one path is 200 characters', () => {
    expect(MAX_FIELD_PATH_LENGTH).toBe(200);

    expect(parseFields('a'.repeat(200))).toEqual([['a'.repeat(200)]]);
    expect(() => parseFields(`name,${'a'.repeat(201)}`)).toThrow("A path in 'fields' can hold 200 characters at most");
  });

  test('the limit of one path counts Unicode code points, not UTF-16 units', () => {
    const dragon = '\u{1F409}';
    expect(dragon).toHaveLength(2);

    expect(parseFields(dragon.repeat(200))).toEqual([[dragon.repeat(200)]]);
    expect(() => parseFields(dragon.repeat(201))).toThrow("A path in 'fields' can hold 200 characters at most");
  });

  test('the read stops at path 51, thus a later entry is not read', () => {
    const paths: unknown[] = Array.from({ length: 51 }, (_v, i) => `f${i}`);
    const laterEntry = { split: jest.fn() };

    expect(() => parseFields([...paths, laterEntry])).toThrow("'fields' can hold 50 paths at most");
    expect(() => parseFields([...paths.slice(0, 50), 5])).toThrow("'fields' must be a comma list of paths or an array of strings");
  });

  test.each([
    '__proto__',
    'constructor',
    'prototype',
    '__proto__.polluted',
    'system.__proto__',
    'system.constructor.prototype',
    'items.prototype.name',
    'a..b',
    '.name',
    'name.',
    '.',
  ])('the path %s selects nothing, but the result is a list', path => {
    expect(parseFields(path)).toEqual([]);
    expect(parseFields(`name,${path}`)).toEqual([['name']]);
  });
});

describe('pickFields', () => {
  test('the kept keys are _id and uuid', () => {
    expect(KEPT_KEYS).toEqual(['_id', 'uuid']);
  });

  test('a top-level path keeps that key, with _id and uuid', () => {
    expect(pick(actor(), 'name')).toEqual({ _id: 'a1', uuid: 'Actor.a1', name: 'Hero' });
  });

  test('a nested path keeps only that branch', () => {
    expect(pick(actor(), 'system.attributes.hp')).toEqual({
      _id: 'a1',
      uuid: 'Actor.a1',
      system: { attributes: { hp: { value: 7, max: 12 } } },
    });
  });

  test('the value at the end of a path stays complete', () => {
    const data = actor();

    expect((pick(data, 'system') as any).system).toEqual(data.system);
    expect((pick(data, 'items') as any).items).toEqual(data.items);
  });

  test('two paths below one key give the two branches', () => {
    expect(pick(actor(), 'system.attributes.hp.value,system.attributes.ac')).toEqual({
      _id: 'a1',
      uuid: 'Actor.a1',
      system: { attributes: { hp: { value: 7 }, ac: { value: 15 } } },
    });
  });

  test('a short path wins against a longer path below it', () => {
    const data = actor();

    expect((pick(data, 'system.attributes.hp.value,system') as any).system).toEqual(data.system);
    expect((pick(data, 'system,system.attributes.hp.value') as any).system).toEqual(data.system);
  });

  test('a segment that meets an array applies to each element, and each element keeps _id', () => {
    expect(pick(actor(), 'items.name,items.type')).toEqual({
      _id: 'a1',
      uuid: 'Actor.a1',
      items: [
        { _id: 'i1', name: 'Sword', type: 'weapon' },
        { _id: 'i2', name: 'Arrow', type: 'consumable' },
      ],
    });
  });

  test('a path continues below an array element', () => {
    expect((pick(actor(), 'items.system.quantity') as any).items).toEqual([
      { _id: 'i1', system: { quantity: 1 } },
      { _id: 'i2', system: { quantity: 20 } },
    ]);
  });

  test('an array element keeps uuid when it has one', () => {
    const data = { _id: 's1', tokens: [{ _id: 't1', uuid: 'Scene.s1.Token.t1', x: 1, y: 2 }] };

    expect(pick(data, 'tokens.x')).toEqual({ _id: 's1', tokens: [{ _id: 't1', uuid: 'Scene.s1.Token.t1', x: 1 }] });
  });

  test('an array keeps its length when no element has the key', () => {
    expect((pick(actor(), 'items.nothing') as any).items).toEqual([{ _id: 'i1' }, { _id: 'i2' }]);
  });

  test('an empty array stays', () => {
    expect(pick({ _id: 'a1', items: [] }, 'items.name')).toEqual({ _id: 'a1', items: [] });
  });

  test('an index is not a segment', () => {
    expect((pick(actor(), 'items.0.name') as any).items).toEqual([{ _id: 'i1' }, { _id: 'i2' }]);
  });

  test('an element that is not an object goes when the path continues below the array', () => {
    const data = { _id: 'a1', list: ['text', 5, null, { _id: 'x', name: 'N', more: 1 }] };

    expect(pick(data, 'list.name')).toEqual({ _id: 'a1', list: [{ _id: 'x', name: 'N' }] });
  });

  test('an array in an array gets the same path', () => {
    const data = { _id: 'a1', grid: [[{ name: 'A', more: 1 }], [{ name: 'B', more: 2 }]] };

    expect(pick(data, 'grid.name')).toEqual({ _id: 'a1', grid: [[{ name: 'A' }], [{ name: 'B' }]] });
  });

  test('a nested object that is not in an array does not keep its _id', () => {
    const data = { _id: 'a1', prototypeToken: { _id: 'p1', name: 'Hero', sight: { range: 5 } } };

    expect(pick(data, 'prototypeToken.name')).toEqual({ _id: 'a1', prototypeToken: { name: 'Hero' } });
  });

  test('a path that the data does not have gives no key and no error', () => {
    expect(pick(actor(), 'nothing,system.nothing.deep,name.deep,system.attributes.hp.value.deep')).toEqual({
      _id: 'a1',
      uuid: 'Actor.a1',
    });
  });

  test('a path with no usable segment gives only the kept keys', () => {
    expect(pick(actor(), '__proto__')).toEqual({ _id: 'a1', uuid: 'Actor.a1' });
  });

  test('data with no _id and no uuid gets none', () => {
    expect(pick({ name: 'Hero', type: 'Actor' }, 'name')).toEqual({ name: 'Hero' });
  });

  test('a falsy value at the end of a path stays', () => {
    const data = { _id: 'a1', folder: null, count: 0, text: '', flag: false };

    expect(pick(data, 'folder,count,text,flag')).toEqual(data);
  });

  test('the keys keep the sequence of the data', () => {
    expect(Object.keys(pick(actor(), 'type,name,uuid') as object)).toEqual(['_id', 'uuid', 'name', 'type']);
  });

  test('an array of documents gives one result for each document, in the same sequence', () => {
    const list = [actor(), { _id: 'a2', uuid: 'Actor.a2', name: 'Other' }, { uuid: 'Actor.a3' }];

    expect(pick(list, 'name')).toEqual([
      { _id: 'a1', uuid: 'Actor.a1', name: 'Hero' },
      { _id: 'a2', uuid: 'Actor.a2', name: 'Other' },
      { uuid: 'Actor.a3' },
    ]);
  });

  test.each([[null], [undefined], ['text'], [5]])('data that is not an object stays as it is: %p', value => {
    expect(pick(value, 'name')).toBe(value);
  });

  test('the input does not change', () => {
    const data = actor();
    const copy = JSON.parse(JSON.stringify(data));

    pick(data, 'name,items.name,system.attributes.hp.value');

    expect(data).toEqual(copy);
  });

  test('a direct caller with a forbidden or empty path gets nothing for that path', () => {
    const data = actor();

    expect(pickFields(data, [['__proto__'], ['system', 'constructor'], [], ['items', ''], ['name']])).toEqual({
      _id: 'a1',
      uuid: 'Actor.a1',
      name: 'Hero',
    });
  });
});

describe('pickFields adds nothing to the data of the permission step', () => {
  /** Each leaf path of a value, with an array as one step. */
  function leafPaths(value: any, prefix = ''): string[] {
    if (Array.isArray(value)) return value.flatMap(element => leafPaths(element, prefix));
    if (value === null || typeof value !== 'object') return [prefix];
    return Object.keys(value).flatMap(key => leafPaths(value[key], prefix ? `${prefix}.${key}` : key));
  }

  test('a hidden field named in fields does not come back', () => {
    // The data of a user with LIMITED permission: toLimitedData made it.
    const limited = { uuid: 'Actor.a1', name: 'Hero', type: 'Actor', img: null };

    expect(pick(limited, 'system,system.attributes.hp,items,items.name,ownership,flags')).toEqual({ uuid: 'Actor.a1' });
  });

  test('an element that the permission step removed does not come back', () => {
    // The scene of a player: the hidden token is not in the list.
    const scene = { _id: 's1', name: 'Keep', tokens: [{ _id: 'shown', name: 'Guard', x: 1 }], walls: [] };

    expect(pick(scene, 'tokens,tokens.name,walls,notes')).toEqual({
      _id: 's1',
      tokens: [{ _id: 'shown', name: 'Guard', x: 1 }],
      walls: [],
    });
  });

  test('a redacted value keeps the redaction', () => {
    const redacted = {
      _id: 't1',
      name: 'Unknown',
      actorId: null,
      bar1: { attribute: null },
      system: { attributes: { hp: null }, secret: '[redacted]' },
      items: [{ _id: 'i1', name: null, system: { description: { value: '' } } }],
    };

    expect(pick(redacted, 'name,actorId,bar1,system.attributes.hp,system.secret,items.name,items.system.description')).toEqual({
      _id: 't1',
      name: 'Unknown',
      actorId: null,
      bar1: { attribute: null },
      system: { attributes: { hp: null }, secret: '[redacted]' },
      items: [{ _id: 'i1', name: null, system: { description: { value: '' } } }],
    });
    // A path below a redacted value finds nothing.
    expect(pick(redacted, 'system.attributes.hp.value,actorId.name')).toEqual({ _id: 't1' });
  });

  test.each([
    'name',
    'system',
    'system.attributes.hp',
    'items.name,items.system',
    'flags.core,ownership,nothing',
    '__proto__,constructor.prototype,toString,hasOwnProperty,valueOf',
    'name,type,img,system.details.biography.value,items,flags,ownership',
  ])('each leaf of the result for %s is a leaf of the input with the same value', fields => {
    const data = actor();
    const result: any = pick(data, fields);
    const getProperty = (node: any, path: string): any[] =>
      path.split('.').reduce<any[]>((nodes, key) => nodes.flatMap(n => (Array.isArray(n) ? n : [n])).map(n => n?.[key]), [node])
        .flatMap(n => (Array.isArray(n) ? n : [n]));

    const allowed = new Set(leafPaths(data));
    for (const path of leafPaths(result)) {
      expect(allowed).toContain(path);
      expect(getProperty(data, path)).toEqual(getProperty(result, path));
    }
  });

  test('an inherited key is not a field', () => {
    const data = Object.create({ inherited: 'from the prototype' });
    data._id = 'a1';
    data.own = 1;

    expect(pick(data, 'inherited,own,toString')).toEqual({ _id: 'a1', own: 1 });
    expect(Object.keys(pick(data, 'inherited,toString') as object)).toEqual(['_id']);
  });
});

describe('pickFields and the prototype', () => {
  afterEach(() => {
    delete (Object.prototype as any).polluted;
  });

  test('an own __proto__ key in the data is not copied and changes no prototype', () => {
    const data = JSON.parse('{"_id":"a1","__proto__":{"polluted":true},"system":{"__proto__":{"polluted":true},"hp":1}}');

    const result: any = pick(data, '__proto__,__proto__.polluted,system.__proto__,system.__proto__.polluted,system.hp');

    expect(result).toEqual({ _id: 'a1', system: { hp: 1 } });
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(result.system)).toBe(Object.prototype);
    expect(result.polluted).toBeUndefined();
    expect(({} as any).polluted).toBeUndefined();
  });

  test('a path through constructor or prototype reads nothing', () => {
    const result: any = pick(actor(), 'constructor,constructor.prototype,constructor.name,system.constructor.name,prototype');

    expect(result).toEqual({ _id: 'a1', uuid: 'Actor.a1' });
    expect(Object.prototype.hasOwnProperty.call(result, 'constructor')).toBe(false);
  });

  test('a whole value that holds an own __proto__ key stays the same object', () => {
    const data = JSON.parse('{"_id":"a1","flags":{"__proto__":{"polluted":true}}}');

    const result: any = pick(data, 'flags');

    expect(result.flags).toBe(data.flags);
    expect(({} as any).polluted).toBeUndefined();
  });
});
