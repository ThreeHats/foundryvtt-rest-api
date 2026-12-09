/**
 * Minimal RFC 6902 (JSON Patch): add, remove, replace, move, copy, test.
 * applyJsonPatch clones its input and throws on the first invalid operation, so a
 * patch is atomic for the caller.
 */

export interface JsonPatchOp {
  op: "add" | "remove" | "replace" | "move" | "copy" | "test";
  path: string;
  value?: any;
  from?: string;
}

const PATCH_OPS = new Set(["add", "remove", "replace", "move", "copy", "test"]);

/** Refused: assigning through these mutates the prototype chain instead of setting
 * a key. */
const UNSAFE_TOKENS = new Set(["__proto__", "constructor", "prototype"]);

/** RFC 6901 pointer to unescaped tokens. "" is the whole document (no tokens). */
export function parseJsonPointer(pointer: string): string[] {
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) {
    throw new Error(`Invalid JSON Pointer "${pointer}": must be "" or start with "/"`);
  }
  const tokens = pointer
    .substring(1)
    .split("/")
    .map((token) => token.replace(/~1/g, "/").replace(/~0/g, "~"));
  for (const token of tokens) {
    if (UNSAFE_TOKENS.has(token)) {
      throw new Error(`Invalid JSON Pointer "${pointer}": "${token}" is not an addressable key`);
    }
  }
  return tokens;
}

function clone<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value));
}

/** Order-sensitive for arrays, not for object keys. */
export function jsonDeepEqual(a: any, b: any): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((el, i) => jsonDeepEqual(el, b[i]));
  }
  if (typeof a === "object") {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((k) => Object.prototype.hasOwnProperty.call(b, k) && jsonDeepEqual(a[k], b[k]));
  }
  return false;
}

function arrayIndex(token: string, length: number, opName: string, allowEnd: boolean): number {
  if (token === "-") {
    if (!allowEnd) throw new Error(`"${opName}" cannot target "-" (past-the-end) here`);
    return length;
  }
  if (!/^(0|[1-9][0-9]*)$/.test(token)) {
    throw new Error(`"${opName}": invalid array index "${token}"`);
  }
  const idx = parseInt(token, 10);
  const max = allowEnd ? length : length - 1;
  if (idx > max) throw new Error(`"${opName}": array index ${idx} out of bounds (length ${length})`);
  return idx;
}

function resolveParent(doc: any, tokens: string[], pointer: string): { parent: any; token: string } {
  let node = doc;
  for (let i = 0; i < tokens.length - 1; i++) {
    const token = tokens[i];
    if (Array.isArray(node)) {
      node = node[arrayIndex(token, node.length, "traverse", false)];
    } else if (node !== null && typeof node === "object") {
      if (!Object.prototype.hasOwnProperty.call(node, token)) {
        throw new Error(`Path "${pointer}" does not exist (missing "${token}")`);
      }
      node = node[token];
    } else {
      throw new Error(`Path "${pointer}" cannot traverse a non-container value at "${token}"`);
    }
  }
  return { parent: node, token: tokens[tokens.length - 1] };
}

function getAtPointer(doc: any, pointer: string): any {
  const tokens = parseJsonPointer(pointer);
  if (tokens.length === 0) return doc;
  const { parent, token } = resolveParent(doc, tokens, pointer);
  if (Array.isArray(parent)) {
    return parent[arrayIndex(token, parent.length, "get", false)];
  }
  if (parent !== null && typeof parent === "object") {
    if (!Object.prototype.hasOwnProperty.call(parent, token)) {
      throw new Error(`Path "${pointer}" does not exist`);
    }
    return parent[token];
  }
  throw new Error(`Path "${pointer}" cannot be read from a non-container value`);
}

/** Inserts into arrays, sets on objects. Returns the (possibly new) root. */
function addAtPointer(doc: any, pointer: string, value: any): any {
  const tokens = parseJsonPointer(pointer);
  if (tokens.length === 0) return value; // whole-document replacement
  const { parent, token } = resolveParent(doc, tokens, pointer);
  if (Array.isArray(parent)) {
    parent.splice(arrayIndex(token, parent.length, "add", true), 0, value);
  } else if (parent !== null && typeof parent === "object") {
    parent[token] = value;
  } else {
    throw new Error(`"add": path "${pointer}" targets a non-container value`);
  }
  return doc;
}

/** Splices from arrays, deletes from objects. Returns the removed value. */
function removeAtPointer(doc: any, pointer: string): any {
  const tokens = parseJsonPointer(pointer);
  if (tokens.length === 0) throw new Error(`"remove" cannot target the whole document`);
  const { parent, token } = resolveParent(doc, tokens, pointer);
  if (Array.isArray(parent)) {
    const idx = arrayIndex(token, parent.length, "remove", false);
    return parent.splice(idx, 1)[0];
  }
  if (parent !== null && typeof parent === "object") {
    if (!Object.prototype.hasOwnProperty.call(parent, token)) {
      throw new Error(`"remove": path "${pointer}" does not exist`);
    }
    const removed = parent[token];
    delete parent[token];
    return removed;
  }
  throw new Error(`"remove": path "${pointer}" targets a non-container value`);
}

function validateOp(op: any, index: number): JsonPatchOp {
  if (op === null || typeof op !== "object" || Array.isArray(op)) {
    throw new Error(`Operation ${index}: must be an object`);
  }
  if (!PATCH_OPS.has(op.op)) {
    throw new Error(`Operation ${index}: unknown op "${op.op}" (supported: add, remove, replace, move, copy, test)`);
  }
  if (typeof op.path !== "string") {
    throw new Error(`Operation ${index}: "path" is required and must be a string`);
  }
  // The pointer syntax, with the index of the operation in the error.
  const checkPointer = (pointer: string) => {
    try {
      parseJsonPointer(pointer);
    } catch (error) {
      throw new Error(`Operation ${index}: ${(error as Error).message}`);
    }
  };
  checkPointer(op.path);
  if ((op.op === "add" || op.op === "replace" || op.op === "test") && !("value" in op)) {
    throw new Error(`Operation ${index}: "${op.op}" requires a "value"`);
  }
  if (op.op === "move" || op.op === "copy") {
    if (typeof op.from !== "string") {
      throw new Error(`Operation ${index}: "${op.op}" requires a "from" pointer`);
    }
    checkPointer(op.from);
  }
  return op as JsonPatchOp;
}

/** Checks the shape of each operation, so a caller can read the pointers before it applies the patch. */
export function validateJsonPatch(ops: any[]): JsonPatchOp[] {
  if (!Array.isArray(ops)) throw new Error("Patch must be an array of operations");
  return ops.map((op, index) => validateOp(op, index));
}

/** The pointers that an operation uses. Only move and copy use "from". */
export function patchPointers(op: JsonPatchOp): string[] {
  return op.op === "move" || op.op === "copy" ? [op.path, op.from as string] : [op.path];
}

/** Returns a patched deep clone. It never mutates the input. */
export function applyJsonPatch(doc: any, ops: any[]): any {
  if (!Array.isArray(ops)) throw new Error("Patch must be an array of operations");
  let result = clone(doc);
  ops.forEach((raw, i) => {
    const op = validateOp(raw, i);
    try {
      switch (op.op) {
        case "add":
          result = addAtPointer(result, op.path, clone(op.value));
          break;
        case "remove":
          removeAtPointer(result, op.path);
          break;
        case "replace":
          getAtPointer(result, op.path); // must exist per RFC
          if (parseJsonPointer(op.path).length === 0) {
            result = clone(op.value); // whole-document replacement
          } else {
            removeAtPointer(result, op.path);
            result = addAtPointer(result, op.path, clone(op.value));
          }
          break;
        case "move": {
          if (op.path.startsWith(op.from + "/")) {
            throw new Error(`"move": "from" (${op.from}) cannot be a proper prefix of "path" (${op.path})`);
          }
          if (op.from === op.path) break; // no-op per RFC semantics
          const moved = removeAtPointer(result, op.from!);
          result = addAtPointer(result, op.path, moved);
          break;
        }
        case "copy": {
          const copied = clone(getAtPointer(result, op.from!));
          result = addAtPointer(result, op.path, copied);
          break;
        }
        case "test": {
          const actual = getAtPointer(result, op.path);
          if (!jsonDeepEqual(actual, op.value)) {
            throw new Error(`"test" failed at "${op.path}": values are not equal`);
          }
          break;
        }
      }
    } catch (error) {
      throw new Error(`Operation ${i} (${op.op} ${op.path}): ${(error as Error).message.replace(/^Operation \d+ [^:]*: /, "")}`);
    }
  });
  return result;
}

/** Top-level keys a patch touches, for a minimal Document#update payload. An empty
 * string entry means an op targeted the whole document. */
export function patchTouchedTopLevelKeys(ops: JsonPatchOp[]): string[] {
  const keys = new Set<string>();
  for (const op of ops) {
    for (const pointer of patchPointers(op)) {
      const tokens = parseJsonPointer(pointer);
      keys.add(tokens.length === 0 ? "" : tokens[0]);
    }
  }
  return [...keys];
}
