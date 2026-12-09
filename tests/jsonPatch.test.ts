/** The in-repo RFC 6902 JSON Patch implementation, with the Appendix A examples. */

import {
  applyJsonPatch,
  parseJsonPointer,
  jsonDeepEqual,
  patchTouchedTopLevelKeys,
  JsonPatchOp,
} from '../src/ts/utils/jsonPatch';

describe('parseJsonPointer', () => {
  test('"" is the whole document (no tokens)', () => {
    expect(parseJsonPointer('')).toEqual([]);
  });

  test('splits on "/" and unescapes ~1 then ~0 (RFC 6901 order)', () => {
    expect(parseJsonPointer('/a/b/c')).toEqual(['a', 'b', 'c']);
    expect(parseJsonPointer('/a~1b')).toEqual(['a/b']); // ~1 -> "/"
    expect(parseJsonPointer('/m~0n')).toEqual(['m~n']); // ~0 -> "~"
    expect(parseJsonPointer('/~01')).toEqual(['~1']); // must not become "/"
    expect(parseJsonPointer('/~0~1')).toEqual(['~/']);
  });

  test('empty tokens are preserved', () => {
    expect(parseJsonPointer('/')).toEqual(['']);
    expect(parseJsonPointer('//x')).toEqual(['', 'x']);
  });

  test('rejects pointers that are not "" and do not start with "/"', () => {
    expect(() => parseJsonPointer('a/b')).toThrow(/must be ""/);
  });
});

describe('jsonDeepEqual', () => {
  test('primitives, null, arrays (order-sensitive), objects (order-insensitive)', () => {
    expect(jsonDeepEqual(1, 1)).toBe(true);
    expect(jsonDeepEqual('1', 1)).toBe(false);
    expect(jsonDeepEqual(null, null)).toBe(true);
    expect(jsonDeepEqual(null, {})).toBe(false);
    expect(jsonDeepEqual([1, 2], [1, 2])).toBe(true);
    expect(jsonDeepEqual([1, 2], [2, 1])).toBe(false);
    expect(jsonDeepEqual([1, 2], [1, 2, 3])).toBe(false);
    expect(jsonDeepEqual({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
    expect(jsonDeepEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(jsonDeepEqual({ a: [{ b: 'c' }] }, { a: [{ b: 'c' }] })).toBe(true);
    expect(jsonDeepEqual({}, [])).toBe(false);
  });
});

describe('applyJsonPatch — RFC 6902 Appendix A examples', () => {
  test('A.1 adding an object member', () => {
    expect(applyJsonPatch({ foo: 'bar' }, [{ op: 'add', path: '/baz', value: 'qux' }]))
      .toEqual({ foo: 'bar', baz: 'qux' });
  });

  test('A.2 adding an array element (inserts, does not overwrite)', () => {
    expect(applyJsonPatch({ foo: ['bar', 'baz'] }, [{ op: 'add', path: '/foo/1', value: 'qux' }]))
      .toEqual({ foo: ['bar', 'qux', 'baz'] });
  });

  test('A.3 removing an object member', () => {
    expect(applyJsonPatch({ baz: 'qux', foo: 'bar' }, [{ op: 'remove', path: '/baz' }]))
      .toEqual({ foo: 'bar' });
  });

  test('A.4 removing an array element', () => {
    expect(applyJsonPatch({ foo: ['bar', 'qux', 'baz'] }, [{ op: 'remove', path: '/foo/1' }]))
      .toEqual({ foo: ['bar', 'baz'] });
  });

  test('A.5 replacing a value', () => {
    expect(applyJsonPatch({ baz: 'qux', foo: 'bar' }, [{ op: 'replace', path: '/baz', value: 'boo' }]))
      .toEqual({ baz: 'boo', foo: 'bar' });
  });

  test('A.6 moving a value', () => {
    const doc = { foo: { bar: 'baz', waldo: 'fred' }, qux: { corge: 'grault' } };
    expect(applyJsonPatch(doc, [{ op: 'move', from: '/foo/waldo', path: '/qux/thud' }]))
      .toEqual({ foo: { bar: 'baz' }, qux: { corge: 'grault', thud: 'fred' } });
  });

  test('A.7 moving an array element', () => {
    expect(applyJsonPatch({ foo: ['all', 'grass', 'cows', 'eat'] }, [{ op: 'move', from: '/foo/1', path: '/foo/3' }]))
      .toEqual({ foo: ['all', 'cows', 'eat', 'grass'] });
  });

  test('A.8 testing a value: success', () => {
    const doc = { baz: 'qux', foo: ['a', 2, 'c'] };
    expect(applyJsonPatch(doc, [
      { op: 'test', path: '/baz', value: 'qux' },
      { op: 'test', path: '/foo/1', value: 2 },
    ])).toEqual(doc);
  });

  test('A.9 testing a value: error', () => {
    expect(() => applyJsonPatch({ baz: 'qux' }, [{ op: 'test', path: '/baz', value: 'bar' }]))
      .toThrow(/"test" failed/);
  });

  test('A.10 adding a nested member object', () => {
    expect(applyJsonPatch({ foo: 'bar' }, [{ op: 'add', path: '/child', value: { grandchild: {} } }]))
      .toEqual({ foo: 'bar', child: { grandchild: {} } });
  });

  test('A.12 adding to a nonexistent target is an error', () => {
    expect(() => applyJsonPatch({ foo: 'bar' }, [{ op: 'add', path: '/baz/bat', value: 'qux' }]))
      .toThrow(/does not exist/);
  });

  test('A.14 ~ escape ordering', () => {
    const doc = { '/': 9, '~1': 10 };
    expect(applyJsonPatch(doc, [{ op: 'test', path: '/~01', value: 10 }])).toEqual(doc);
  });

  test('A.16 adding an array value appends the whole array as one element', () => {
    expect(applyJsonPatch({ foo: ['bar'] }, [{ op: 'add', path: '/foo/-', value: ['abc', 'def'] }]))
      .toEqual({ foo: ['bar', ['abc', 'def']] });
  });
});

describe('applyJsonPatch — behavior and edge cases', () => {
  test('"-" appends to the end of an array', () => {
    expect(applyJsonPatch({ a: [1, 2] }, [{ op: 'add', path: '/a/-', value: 3 }]))
      .toEqual({ a: [1, 2, 3] });
  });

  test('add at index == length appends; index > length is out of bounds', () => {
    expect(applyJsonPatch({ a: [1] }, [{ op: 'add', path: '/a/1', value: 2 }])).toEqual({ a: [1, 2] });
    expect(() => applyJsonPatch({ a: [1] }, [{ op: 'add', path: '/a/2', value: 2 }]))
      .toThrow(/out of bounds/);
  });

  test('remove/replace/test at an out-of-bounds index is an error', () => {
    expect(() => applyJsonPatch({ a: [1] }, [{ op: 'remove', path: '/a/1' }])).toThrow(/out of bounds/);
    expect(() => applyJsonPatch({ a: [1] }, [{ op: 'replace', path: '/a/1', value: 0 }])).toThrow(/out of bounds/);
    expect(() => applyJsonPatch({ a: [1] }, [{ op: 'test', path: '/a/1', value: 0 }])).toThrow(/out of bounds/);
  });

  test('array indices must be canonical (no leading zeros, no "01", no "1e0")', () => {
    expect(() => applyJsonPatch({ a: [1, 2] }, [{ op: 'remove', path: '/a/01' }])).toThrow(/invalid array index/);
    expect(() => applyJsonPatch({ a: [1, 2] }, [{ op: 'remove', path: '/a/x' }])).toThrow(/invalid array index/);
  });

  test('replace requires the path to exist', () => {
    expect(() => applyJsonPatch({ a: 1 }, [{ op: 'replace', path: '/b', value: 2 }]))
      .toThrow(/does not exist/);
  });

  test('remove requires the path to exist', () => {
    expect(() => applyJsonPatch({ a: 1 }, [{ op: 'remove', path: '/b' }])).toThrow(/does not exist/);
  });

  test('nested paths traverse arrays and objects', () => {
    const doc = { items: [{ name: 'Sword', tags: ['sharp'] }] };
    expect(applyJsonPatch(doc, [
      { op: 'replace', path: '/items/0/name', value: 'Axe' },
      { op: 'add', path: '/items/0/tags/-', value: 'heavy' },
    ])).toEqual({ items: [{ name: 'Axe', tags: ['sharp', 'heavy'] }] });
  });

  test('traversing through a scalar is an error', () => {
    expect(() => applyJsonPatch({ a: 1 }, [{ op: 'add', path: '/a/b', value: 2 }]))
      .toThrow(/non-container/);
  });

  test('move cannot move a value into its own child', () => {
    expect(() => applyJsonPatch({ a: { b: 1 } }, [{ op: 'move', from: '/a', path: '/a/b' }]))
      .toThrow(/proper prefix/);
  });

  test('move onto itself is a no-op', () => {
    expect(applyJsonPatch({ a: { b: 1 } }, [{ op: 'move', from: '/a', path: '/a' }]))
      .toEqual({ a: { b: 1 } });
  });

  test('move with a similarly-prefixed sibling key is allowed', () => {
    expect(applyJsonPatch({ a: 1 }, [{ op: 'move', from: '/a', path: '/ab' }]))
      .toEqual({ ab: 1 });
  });

  test('copy deep-clones: mutating the copy does not affect the original location', () => {
    const result = applyJsonPatch({ a: { n: 1 } }, [{ op: 'copy', from: '/a', path: '/b' }]);
    expect(result).toEqual({ a: { n: 1 }, b: { n: 1 } });
    result.b.n = 99;
    expect(result.a.n).toBe(1);
  });

  test('whole-document add returns the replacement value', () => {
    expect(applyJsonPatch({ a: 1 }, [{ op: 'add', path: '', value: { b: 2 } }])).toEqual({ b: 2 });
  });

  test('whole-document replace returns the replacement value', () => {
    expect(applyJsonPatch({ a: 1 }, [{ op: 'replace', path: '', value: [1, 2] }])).toEqual([1, 2]);
  });

  test('whole-document remove is an error', () => {
    expect(() => applyJsonPatch({ a: 1 }, [{ op: 'remove', path: '' }]))
      .toThrow(/whole document/);
  });

  test('the input document is never mutated', () => {
    const doc = { a: [1, 2], b: { c: 3 } };
    const before = JSON.parse(JSON.stringify(doc));
    applyJsonPatch(doc, [
      { op: 'add', path: '/a/-', value: 9 },
      { op: 'remove', path: '/b/c' },
      { op: 'replace', path: '/a/0', value: 0 },
    ]);
    expect(doc).toEqual(before);
  });

  test('atomicity: a failing op mid-patch throws and leaves the input untouched', () => {
    const doc = { a: 1, b: 2 };
    const before = JSON.parse(JSON.stringify(doc));
    expect(() => applyJsonPatch(doc, [
      { op: 'replace', path: '/a', value: 100 },      // would succeed
      { op: 'test', path: '/b', value: 999 },          // fails
      { op: 'replace', path: '/b', value: 200 },       // never reached
    ])).toThrow(/Operation 1/);
    expect(doc).toEqual(before);
  });

  test('validation errors: unknown op, missing path, missing value, missing from, non-array patch', () => {
    expect(() => applyJsonPatch({}, [{ op: 'frobnicate', path: '/a' }])).toThrow(/unknown op/);
    expect(() => applyJsonPatch({}, [{ op: 'add', value: 1 } as any])).toThrow(/"path" is required/);
    expect(() => applyJsonPatch({ a: 1 }, [{ op: 'replace', path: '/a' } as any])).toThrow(/requires a "value"/);
    expect(() => applyJsonPatch({ a: 1 }, [{ op: 'move', path: '/b' } as any])).toThrow(/requires a "from"/);
    expect(() => applyJsonPatch({}, { op: 'add', path: '/a', value: 1 } as any)).toThrow(/must be an array/);
    expect(() => applyJsonPatch({}, ['nope' as any])).toThrow(/must be an object/);
    expect(() => applyJsonPatch({}, [{ op: 'add', path: 'a', value: 1 }])).toThrow(/must be ""/);
  });

  test('add with a null value is valid (value presence, not truthiness)', () => {
    expect(applyJsonPatch({}, [{ op: 'add', path: '/a', value: null }])).toEqual({ a: null });
  });

  test('operations apply sequentially, each seeing the previous result', () => {
    expect(applyJsonPatch({}, [
      { op: 'add', path: '/a', value: {} },
      { op: 'add', path: '/a/b', value: [] },
      { op: 'add', path: '/a/b/-', value: 1 },
      { op: 'test', path: '/a', value: { b: [1] } },
    ])).toEqual({ a: { b: [1] } });
  });
});

describe('patchTouchedTopLevelKeys', () => {
  test('collects first tokens of path and (move/copy) from pointers, deduped', () => {
    const ops: JsonPatchOp[] = [
      { op: 'replace', path: '/system/hp/value', value: 1 },
      { op: 'add', path: '/system/xp', value: 0 },
      { op: 'move', from: '/flags/foo', path: '/name' },
      { op: 'copy', from: '/name', path: '/prototypeToken' },
      { op: 'test', path: '/system/hp/value', value: 1 },
    ];
    expect(patchTouchedTopLevelKeys(ops).sort())
      .toEqual(['flags', 'name', 'prototypeToken', 'system']);
  });

  test('a whole-document pointer contributes ""', () => {
    expect(patchTouchedTopLevelKeys([{ op: 'add', path: '', value: {} }])).toEqual(['']);
  });

  test('remove/test "from" is not consulted (only move/copy have from)', () => {
    expect(patchTouchedTopLevelKeys([{ op: 'remove', path: '/a' } as any])).toEqual(['a']);
  });
});

describe('prototype-chain safety', () => {
  test('rejects __proto__, constructor and prototype pointer tokens', () => {
    // Assigning through these would mutate the prototype chain rather than set
    // an own key, so they are not addressable at all.
    for (const token of ['__proto__', 'constructor', 'prototype']) {
      expect(() => parseJsonPointer(`/${token}`)).toThrow(/not an addressable key/);
      expect(() => parseJsonPointer(`/a/${token}/b`)).toThrow(/not an addressable key/);
      expect(() => applyJsonPatch({ a: {} }, [{ op: 'add', path: `/${token}`, value: {} }]))
        .toThrow(/not an addressable key/);
    }
  });

  test('a document is not polluted by an escaped proto-ish key', () => {
    // "~0" unescapes to "~", so this is a normal key and must still work.
    const out = applyJsonPatch({}, [{ op: 'add', path: '/~0proto', value: 1 }]);
    expect(out).toEqual({ '~proto': 1 });
    expect(({} as any).polluted).toBeUndefined();
  });
});
