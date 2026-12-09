// The `fields` parameter of the `entity` read: a list of dot paths, and the
// selection of those paths from serialized data.
//
// The selection only removes keys. Its one input is the data that the permission
// step made, thus it cannot give a caller more than the caller gets with no
// `fields`. It does not read a Foundry document.

import { hasMoreCodePoints } from "./values";

/** The largest number of paths in one `fields` value. */
export const MAX_FIELD_PATHS = 50;

/** The largest number of characters in one path. One Unicode code point is one character. */
export const MAX_FIELD_PATH_LENGTH = 200;

/** The keys that stay in the top-level object and in each object of an array. */
export const KEPT_KEYS: readonly string[] = ["_id", "uuid"];

/** A path with one of these segments selects nothing. They are not data keys. */
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

/** One parsed path: its segments. */
export type FieldPath = string[];

interface PathNode {
  /** True when a path ends here. The value then stays complete. */
  whole: boolean;
  children: Map<string, PathNode>;
}

/** False for a path that selects nothing: no segment, an empty segment or a forbidden segment. */
function isUsablePath(path: FieldPath): boolean {
  return path.length > 0 && !path.some(segment => segment === "" || FORBIDDEN_SEGMENTS.has(segment));
}

/**
 * The paths of a `fields` value, or null when the value names no path.
 *
 * The value is a string with commas between the paths, or an array of such
 * strings. Spaces around a path are removed. An empty entry is ignored. Null
 * means that the caller gets the full data.
 *
 * A path with an empty segment (`a..b`), or with the segment `__proto__`,
 * `constructor` or `prototype`, selects nothing. It is not in the result, but
 * the result is still a list. Thus `fields=__proto__` gives only the kept keys,
 * not the full data.
 *
 * @throws Error when the value has a wrong type, more than 50 paths, or a path
 * of more than 200 characters.
 */
export function parseFields(raw: unknown): FieldPath[] | null {
  if (raw === undefined || raw === null) return null;

  const entries = Array.isArray(raw) ? raw : [raw];
  const names: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string") {
      throw new Error("'fields' must be a comma list of paths or an array of strings");
    }
    for (const part of entry.split(",")) {
      const name = part.trim();
      if (!name) continue;
      names.push(name);
      // The count check is here, thus a very long list stops at path 51.
      if (names.length > MAX_FIELD_PATHS) {
        throw new Error(`'fields' can hold ${MAX_FIELD_PATHS} paths at most`);
      }
    }
  }
  if (names.length === 0) return null;

  const paths: FieldPath[] = [];
  for (const name of names) {
    if (hasMoreCodePoints(name, MAX_FIELD_PATH_LENGTH)) {
      throw new Error(`A path in 'fields' can hold ${MAX_FIELD_PATH_LENGTH} characters at most`);
    }
    const segments = name.split(".");
    if (isUsablePath(segments)) paths.push(segments);
  }
  return paths;
}

function buildTree(paths: FieldPath[]): PathNode {
  const root: PathNode = { whole: false, children: new Map() };
  for (const path of paths) {
    // parseFields removes these paths. This line protects a direct caller.
    if (!isUsablePath(path)) continue;
    let node = root;
    for (const segment of path) {
      let child = node.children.get(segment);
      if (!child) {
        child = { whole: false, children: new Map() };
        node.children.set(segment, child);
      }
      node = child;
    }
    node.whole = true;
  }
  return root;
}

/** The elements of an array, each one with the selection of `node`. An element that is not an object has no key, thus it goes. */
function selectFromArray(list: unknown[], node: PathNode): unknown[] {
  const result: unknown[] = [];
  for (const element of list) {
    if (Array.isArray(element)) result.push(selectFromArray(element, node));
    else if (element !== null && typeof element === "object") result.push(selectFromObject(element, node, true));
  }
  return result;
}

/** A new object with the selected keys of `source`, in the sequence of `source`. */
function selectFromObject(source: object, node: PathNode, keepIds: boolean): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    const value = (source as Record<string, unknown>)[key];
    const child = node.children.get(key);
    if (child?.whole || (keepIds && KEPT_KEYS.includes(key))) {
      result[key] = value;
      continue;
    }
    if (!child || value === null || typeof value !== "object") continue;
    if (Array.isArray(value)) {
      result[key] = selectFromArray(value, child);
      continue;
    }
    const selected = selectFromObject(value, child, false);
    if (Object.keys(selected).length > 0) result[key] = selected;
  }
  return result;
}

/**
 * The data with only the keys that `paths` names. The input does not change.
 *
 * - `data` is one serialized document, or an array of them. An array keeps its
 *   length and its sequence: each document gives one result.
 * - A path is a list of keys from the document root: `system.attributes.hp`.
 *   The value at the end of a path stays complete.
 * - A segment that meets an array applies to each element. `items.name` gives
 *   `items: [{_id, name}, ...]`. An index is not a segment: `items.0` selects
 *   nothing. An element that is not an object goes when the path continues
 *   below the array.
 * - `_id` and `uuid` stay when the data has them, in the top-level object and
 *   in each object of an array.
 * - A path that the data does not have gives no key. An object that gets no key
 *   is not in the result. An array stays, also when it is empty.
 * - Only the own keys of the data are read. A key that the data does not have,
 *   such as a key that the permission step removed, cannot come back.
 */
export function pickFields(data: unknown, paths: FieldPath[]): unknown {
  const tree = buildTree(paths);
  if (Array.isArray(data)) {
    return data.map(element =>
      element !== null && typeof element === "object" && !Array.isArray(element)
        ? selectFromObject(element, tree, true)
        : element
    );
  }
  if (data === null || typeof data !== "object") return data;
  return selectFromObject(data, tree, true);
}
