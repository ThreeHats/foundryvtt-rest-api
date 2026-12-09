import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { assertWritePermission, assertDocumentWriteAllowed, assertScriptBehaviorWriteAllowed, isGMOnlyKeyPath } from "../../utils/permissions";
import {
  applyJsonPatch,
  jsonDeepEqual,
  parseJsonPointer,
  patchPointers,
  patchTouchedTopLevelKeys,
  validateJsonPatch,
  JsonPatchOp
} from "../../utils/jsonPatch";
import { canUserReadEntity, readEntityFor } from "./entity";

export const router = new Router("patchRouter");

/** The embedded collection keys for a document whose class has no metadata. */
const DEFAULT_EMBEDDED_KEYS = new Set([
  "items", "effects", "pages", "results", "sounds", "cards",
  "tokens", "walls", "lights", "templates", "tiles",
  "drawings", "notes", "regions", "behaviors", "combatants"
]);

/** The top-level keys that hold embedded documents. Each class names its own in its metadata. */
function embeddedCollectionKeys(entity: any): Set<string> {
  const embedded = entity?.constructor?.metadata?.embedded;
  if (!embedded || typeof embedded !== "object") return DEFAULT_EMBEDDED_KEYS;
  return new Set(Object.values(embedded).filter((field): field is string => typeof field === "string"));
}

/**
 * Patching an embedded collection would push the whole rebuilt array through
 * `Document#update({recursive:false})`, which can lose embedded documents. The
 * embedded-document endpoints exist for that.
 */
function assertNoEmbeddedCollections(ops: JsonPatchOp[], entity: any): void {
  const embeddedKeys = embeddedCollectionKeys(entity);
  for (const op of ops) {
    for (const pointer of patchPointers(op)) {
      const [first] = parseJsonPointer(pointer);
      if (first !== undefined && embeddedKeys.has(first)) {
        throw new Error(
          `Patch pointer "${pointer}" targets the embedded collection "${first}". ` +
          `apply-patch cannot write embedded documents. Use the dedicated ` +
          `embedded document endpoints instead.`
        );
      }
    }
  }
}

/**
 * A non-GM caller cannot touch "ownership", "_id", "_stats" or a GM-only key of
 * the document class by a pointer. The pointer check covers every write, because
 * the handler refuses a root path ("") for all callers. A claimed GM and an
 * unclaimed request are exempt.
 */
function assertPatchPointersAllowed(ops: JsonPatchOp[], entity: any): void {
  for (const op of ops) {
    for (const pointer of patchPointers(op)) {
      const keys = parseJsonPointer(pointer);
      if (isGMOnlyKeyPath(keys)) {
        throw new Error(
          `Patch pointer "${pointer}" touches _id/ownership/_stats, which requires GM privileges`
        );
      }
      if (isGMOnlyKeyPath(keys, entity)) {
        throw new Error(
          `Patch pointer "${pointer}" touches a key of a ${entity.documentName} that requires GM privileges`
        );
      }
    }
  }
}

/** The last patch of each document. A patch writes whole top-level keys from its own read. */
const patchQueues = new Map<string, Promise<unknown>>();

/** Runs one patch at a time for a document, so a patch reads what the patch before it wrote. */
function inPatchQueue<T>(uuid: string, task: () => Promise<T>): Promise<T> {
  const result = (patchQueues.get(uuid) ?? Promise.resolve()).then(task);
  const tail = result.catch(() => undefined);
  patchQueues.set(uuid, tail);
  void tail.then(() => {
    if (patchQueues.get(uuid) === tail) patchQueues.delete(uuid);
  });
  return result;
}

/**
 * RFC 6902 patch over a document's source. The touched top-level keys are
 * written with { recursive: false, diff: false }, or Foundry would merge an
 * inner-key removal back. applyJsonPatch throws before any update runs, so a
 * document is never half-patched.
 */
router.addHandledRoute({
  actionType: "apply-patch",
  writesDocuments: { operation: "patch", uuidFields: ["uuid"] },
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received apply-patch request for UUID: ${data.uuid}`);

    if (typeof data.uuid !== "string" || !data.uuid) {
      throw new Error("uuid is required");
    }
    if (!Array.isArray(data.operations) || data.operations.length === 0) {
      throw new Error("operations must be a non-empty array of RFC 6902 operations");
    }

    // The shape of each operation, before a check reads a pointer.
    const operations = validateJsonPatch(data.operations);

    const entity: any = await fromUuid(data.uuid);
    if (!entity) {
      throw new Error(`Entity not found: ${data.uuid}`);
    }

    // The Macro gate and the privileged-document scope rule, shared with the
    // entity write paths. A claimed user also needs the Foundry update rule, and
    // GM for a User or Setting (assertWriteOrNotFound).
    assertDocumentWriteAllowed(entity, data, "patch");

    // A "test" operation tells the caller a value, thus it needs the read rule also.
    if (user && !user.isGM && operations.some(op => op.op === "test") && !canUserReadEntity(entity, user)) {
      throw new Error(`Entity not found: ${data.uuid}`);
    }

    // This first test has no data. It must run before the patch, or a "test" operation reads the document.
    if (user) {
      assertWritePermission(entity, user, "patch", { action: "update" });
    }
    const isGMLevel = user === null || user.isGM;
    if (!isGMLevel) {
      assertPatchPointersAllowed(operations, entity);
    }
    assertNoEmbeddedCollections(operations, entity);

    const touched = patchTouchedTopLevelKeys(operations);
    // A "test" operation reads a key. It does not write it.
    const written = patchTouchedTopLevelKeys(operations.filter(op => op.op !== "test"));
    if (touched.includes("")) {
      throw new Error(`Patch operations cannot target the whole document (path "")`);
    }
    // Foundry expands such a key, and recursive:false then replaces the whole nested value.
    const special = touched.find(key => key.includes(".") || key.startsWith("-=") || key.startsWith("=="));
    if (special !== undefined) {
      throw new Error(
        `The top-level key "${special}" is not a document key. A JSON Pointer divides the keys ` +
        `with "/", not ".", and a key cannot start with "-=" or "==".`
      );
    }

    await inPatchQueue(entity.uuid ?? data.uuid, async () => {
      const source = entity.toObject();
      const patched = applyJsonPatch(source, operations);

      const payload: Record<string, any> = {};
      for (const key of written) {
        if (key === "_id") {
          // Foundry does not change an id, thus a success reply would be false.
          if (!jsonDeepEqual(patched._id, source._id)) throw new Error(`A patch cannot change "_id"`);
          continue;
        }
        if (!Object.prototype.hasOwnProperty.call(patched, key)) {
          if (Object.prototype.hasOwnProperty.call(source, key)) {
            throw new Error(
              `A patch cannot remove the top-level document key "${key}". Remove the keys inside it instead.`
            );
          }
          continue; // e.g. a move/copy "from" under a key that never existed
        }
        payload[key] = patched[key];
      }

      // The Foundry field rules read the changes, and the payload holds each touched key whole.
      if (user) {
        const diff = (globalThis as any).foundry?.utils?.diffObject;
        const changes = typeof diff === "function" ? diff(source, payload) : payload;
        assertWritePermission(entity, user, "patch", { action: "update", data: changes });
      }

      // The patched keys go whole to the update, thus the scan reads the result, not the pointers.
      assertScriptBehaviorWriteAllowed(entity, payload, data);

      // A patch of "test" operations only writes nothing.
      if (Object.keys(payload).length > 0) {
        await entity.update(payload, { recursive: false, diff: false });
      }
    });

    // A player gets the data of the entity read, or null when that read hides the document.
    const updated: any = await fromUuid(data.uuid);
    return {
      uuid: data.uuid,
      applied: operations.length,
      entity: user && !user.isGM ? readEntityFor(updated, user) : updated?.toObject()
    };
  }
});
