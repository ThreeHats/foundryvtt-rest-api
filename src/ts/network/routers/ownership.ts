import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { resolveUser, assertGM, hasPermission, nameForUser } from "../../utils/permissions";

export const router = new Router("ownershipRouter");

/** Document ownership levels (CONST.DOCUMENT_OWNERSHIP_LEVELS). */
const OWNERSHIP_LEVELS: Record<string, number> = {
  NONE: 0,
  LIMITED: 1,
  OBSERVER: 2,
  OWNER: 3
};

const LEVEL_NAMES: Record<number, string> = {
  0: "NONE",
  1: "LIMITED",
  2: "OBSERVER",
  3: "OWNER"
};

function parseOwnershipLevel(level: any): number {
  if (typeof level === "string") {
    const text = level.trim();
    const named = OWNERSHIP_LEVELS[text.toUpperCase()];
    if (named !== undefined) return named;
    // One decimal digit only: Number() also reads "0x3" and "3e0".
    if (/^[0-3]$/.test(text)) return Number(text);
    throw new Error(`Invalid ownership level: '${level}'. Use NONE, LIMITED, OBSERVER, OWNER or 0-3`);
  }
  if (typeof level === "number" && Number.isInteger(level) && level >= 0 && level <= 3) {
    return level;
  }
  throw new Error(`Invalid ownership level: '${level}'. Use NONE, LIMITED, OBSERVER, OWNER or 0-3`);
}

async function resolveOwnershipDocument(uuid: string): Promise<any> {
  if (typeof uuid !== "string" || !uuid) {
    throw new Error(`Document not found: ${uuid}`);
  }
  if (uuid.startsWith("Compendium.")) {
    throw new Error("Cannot change ownership of compendium documents");
  }

  const doc = await fromUuid(uuid as any);
  if (!doc) {
    throw new Error(`Document not found: ${uuid}`);
  }
  if ((doc as any).pack) {
    throw new Error("Cannot change ownership of compendium documents");
  }
  if ((doc as any).isEmbedded) {
    throw new Error("Cannot change ownership of embedded documents (set ownership on the parent document)");
  }
  if ((doc as any).ownership === undefined) {
    const type = (doc as any).documentName ?? "unknown";
    throw new Error(`Document type '${type}' does not support ownership`);
  }
  return doc;
}

/** Selectors match actors only. */
function expandSelector(selector: string): any[] {
  if (selector === "party") {
    return game.actors?.filter((a: any) => a.type === "character") || [];
  }
  if (selector === "friendly-npcs") {
    const friendly = (globalThis as any).CONST?.TOKEN_DISPOSITIONS?.FRIENDLY ?? 1;
    return game.actors?.filter(
      (a: any) => a.type !== "character" && (a.prototypeToken?.disposition ?? 0) === friendly
    ) || [];
  }
  throw new Error(`Unknown selector: '${selector}'. Use 'party' or 'friendly-npcs'`);
}

/**
 * A single `uuid` that fails to resolve throws, but a bad entry in `uuids` goes
 * to `failed` instead, so a bulk request can partly succeed.
 */
async function resolveTargetDocuments(
  data: any
): Promise<{ documents: any[]; failed: { identifier: string; error: string }[] }> {
  const provided = [
    data.uuid !== undefined && data.uuid !== null && data.uuid !== "" ? "uuid" : null,
    data.uuids !== undefined && data.uuids !== null ? "uuids" : null,
    data.selector !== undefined && data.selector !== null && data.selector !== "" ? "selector" : null
  ].filter(Boolean);

  if (provided.length !== 1) {
    throw new Error("Pass exactly one of uuid, uuids, selector");
  }

  if (provided[0] === "uuid") {
    return { documents: [await resolveOwnershipDocument(data.uuid)], failed: [] };
  }

  if (provided[0] === "selector") {
    return { documents: expandSelector(data.selector), failed: [] };
  }

  if (!Array.isArray(data.uuids)) {
    throw new Error("'uuids' must be an array of document UUIDs");
  }
  const documents: any[] = [];
  const failed: { identifier: string; error: string }[] = [];
  const seen = new Set<string>();
  for (const uuid of data.uuids) {
    try {
      const doc = await resolveOwnershipDocument(uuid);
      if (!seen.has(doc.uuid)) {
        seen.add(doc.uuid);
        documents.push(doc);
      }
    } catch (err) {
      failed.push({ identifier: String(uuid), error: (err as Error).message });
    }
  }
  return { documents, failed };
}

/** A reply with no `error` is a success for the relay, thus a request where each document failed must throw. */
function assertSomeUpdated(updated: object[], failed: { identifier: string; error: string }[]): void {
  if (updated.length > 0 || failed.length === 0) return;
  const more = failed.length > 1 ? ` (and ${failed.length - 1} more)` : "";
  throw new Error(`No document was updated. ${failed[0].identifier}: ${failed[0].error}${more}`);
}

function serializeOwnership(doc: any): object {
  const ownership = doc.ownership || {};
  const users: object[] = [];
  for (const [userId, level] of Object.entries(ownership)) {
    if (userId === "default") continue;
    const user = game.users?.get(userId);
    users.push({
      userId,
      name: user?.name ?? null,
      level,
      levelName: LEVEL_NAMES[level as number] ?? String(level)
    });
  }
  return {
    uuid: doc.uuid,
    type: doc.documentName ?? null,
    id: doc.id,
    name: doc.name,
    ownership: { ...ownership },
    default: ownership.default ?? 0,
    defaultName: LEVEL_NAMES[ownership.default ?? 0] ?? String(ownership.default),
    users
  };
}

router.addHandledRoute({
  actionType: "get-ownership",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received get-ownership request for: ${data.uuid}`);

    if (!data.uuid) {
      throw new Error("'uuid' is required");
    }
    const doc = await resolveOwnershipDocument(data.uuid);

    if (user && !hasPermission(doc, user, "OBSERVER")) {
      throw new Error(`User '${user.name}' does not have permission to view ownership of '${nameForUser(doc, user)}'`);
    }

    // Spread first: the wrapper stamps the envelope fields after it, so the
    // envelope type wins over the document's own `type` field.
    return { ...serializeOwnership(doc) };
  }
});

// The caller names any document by uuid, and ownership carries privilege, thus both
// write routes declare the class rule. A `selector` expands to world Actors only.
router.addHandledRoute({
  actionType: "set-ownership",
  writesDocuments: { operation: "update", uuidFields: ["uuid", "uuids"] },
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received set-ownership request`);

    if (user) {
      assertGM(user, "change document ownership");
    }

    if (data.level === undefined || data.level === null) {
      throw new Error("'level' is required (NONE, LIMITED, OBSERVER, OWNER or 0-3)");
    }
    const level = parseOwnershipLevel(data.level);

    if (!data.targetUserId) {
      throw new Error("'targetUserId' is required (a user id/name, or 'default')");
    }

    // "default" is the fallback level for users with no entry of their own.
    let ownershipKey: string;
    let targetUser: User | null = null;
    if (data.targetUserId === "default") {
      ownershipKey = "default";
    } else {
      targetUser = resolveUser(data.targetUserId);
      if (!targetUser) {
        throw new Error(`Target user not found: ${data.targetUserId}`);
      }
      ownershipKey = targetUser.id as string;
    }

    const { documents, failed } = await resolveTargetDocuments(data);

    const updated: object[] = [];
    for (const doc of documents) {
      try {
        await doc.update({ ownership: { [ownershipKey]: level } });
        updated.push(serializeOwnership(doc));
      } catch (err) {
        failed.push({ identifier: doc.uuid, error: (err as Error).message });
      }
    }

    assertSomeUpdated(updated, failed);

    return {
      targetUserId: ownershipKey,
      targetUserName: targetUser?.name ?? null,
      level,
      levelName: LEVEL_NAMES[level],
      updated,
      failed
    };
  }
});

router.addHandledRoute({
  actionType: "clear-ownership",
  writesDocuments: { operation: "update", uuidFields: ["uuid", "uuids"] },
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received clear-ownership request`);

    if (user) {
      assertGM(user, "change document ownership");
    }

    if (data.targetUserId === "default") {
      throw new Error("'default' is not a valid clear target. Use set-ownership with a level to change the fallback level");
    }
    let targetUser: User | null = null;
    if (data.targetUserId) {
      targetUser = resolveUser(data.targetUserId);
      if (!targetUser) {
        throw new Error(`Target user not found: ${data.targetUserId}`);
      }
    }

    const { documents, failed } = await resolveTargetDocuments(data);

    const updated: object[] = [];
    for (const doc of documents) {
      try {
        const keysToRemove = targetUser
          ? [targetUser.id as string]
          : Object.keys(doc.ownership || {}).filter(k => k !== "default");
        if (keysToRemove.length > 0) {
          const removal: Record<string, null> = {};
          for (const key of keysToRemove) {
            removal[`-=${key}`] = null;
          }
          await doc.update({ ownership: removal });

          // v14 ignores the '-=' deletion syntax for ownership, so check and fall
          // back to replacing the whole object (recursive:false = replace, not merge).
          const lingering = keysToRemove.filter(
            key => Object.prototype.hasOwnProperty.call(doc.ownership || {}, key)
          );
          if (lingering.length > 0) {
            const replacement: Record<string, number> = {};
            for (const [key, level] of Object.entries(doc.ownership || {})) {
              if (!keysToRemove.includes(key)) {
                replacement[key] = level as number;
              }
            }
            await doc.update(
              { ownership: replacement },
              { recursive: false, diff: false } as any
            );
          }
        }
        updated.push(serializeOwnership(doc));
      } catch (err) {
        failed.push({ identifier: doc.uuid, error: (err as Error).message });
      }
    }

    assertSomeUpdated(updated, failed);

    return {
      targetUserId: targetUser?.id ?? null,
      targetUserName: targetUser?.name ?? null,
      updated,
      failed
    };
  }
});
