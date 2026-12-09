import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import {
  parseFilterString,
  readPlayerFilters,
  hasPlayerFilter,
  passesPlayerFiltersWith,
  type PlayerFilterUser,
  type SearchEntry
} from "../../utils/search";
import { searchIndex } from "../../utils/searchIndex";
import { resolveRequestUser, hasPermission, resolveUser } from "../../utils/permissions";
import { resolveLimit } from "../../utils/values";

export const router = new Router("searchRouter");

/** The users who are not a GM, each one with the fields that the player filters read. */
function playerFilterUsers(): { fields: PlayerFilterUser[]; byId: Map<string, User> } {
  const users: any[] = (game.users as any)?.contents ?? [];
  const byId = new Map<string, User>();
  const fields: PlayerFilterUser[] = [];
  for (const user of users) {
    if (user.isGM === true) continue;
    byId.set(user.id, user);
    fields.push({ id: user.id, isGM: false, active: user.active === true, characterId: user.character?.id ?? null });
  }
  return { fields, byId };
}

/** The document of a world collection for an index entry. Null for a compendium entry and for an embedded document. */
function worldDocument(entry: SearchEntry): any {
  if (entry.resultType !== "WorldEntity" || entry.pack) return null;
  return (game as any).collections?.get(entry.documentType)?.get(entry.id) ?? null;
}

/**
 * False when the user cannot see the entry. A world entry needs LIMITED
 * permission on its document. A compendium entry needs LIMITED permission on
 * its pack, which is the permission of each document in the pack. This function
 * makes no database read, thus it can run for each entry before the limit.
 */
function canSeeEntry(entry: SearchEntry, user: User): boolean {
  if (entry.pack) {
    const pack: any = game.packs?.get(entry.pack);
    if (!pack) return false;
    return user.isGM || pack.getUserLevel(user) >= 1;
  }
  let doc = worldDocument(entry);
  // An embedded document, such as the item of an actor, is not in a world collection.
  if (doc?.uuid !== entry.uuid) doc = (globalThis as any).fromUuidSync?.(entry.uuid) ?? null;
  return hasPermission(doc, user, "LIMITED");
}

router.addRoute({
  actionType: "search",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received search request:`, data);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "search-result");
      if (shouldReturn) return;

      if (!searchIndex.isReady) {
        searchIndex.build();
      }

      const filters = data.filter
        ? (typeof data.filter === 'string' ? parseFilterString(data.filter) : data.filter)
        : undefined;

      const excludeCompendiums = data.excludeCompendiums === true || data.excludeCompendiums === "true";
      const minified = data.minified === true || data.minified === "true";
      const limit = resolveLimit(data.limit, 200, 500);

      let ownerUser: User | null = null;
      if (data.ownedByUserId) {
        ownerUser = resolveUser(data.ownedByUserId);
        // With no owner, the filter would give each document.
        if (!ownerUser) throw new Error(`User not found: ${data.ownedByUserId}`);
      }

      // `exclude` runs before the cut at `limit`, and it only removes entries.
      // A document that the request user cannot see gets no place in the limit.
      const playerFilters = readPlayerFilters(data);
      const filterOn = hasPlayerFilter(playerFilters);
      let exclude: ((entry: SearchEntry) => boolean) | undefined;
      if (user || filterOn) {
        const players = filterOn ? playerFilterUsers() : null;
        exclude = (entry) => {
          try {
            if (user && !canSeeEntry(entry, user)) return true;
            if (!players) return false;
            const doc = worldDocument(entry);
            if (!doc) return true;
            const target = { documentType: entry.documentType, id: entry.id, isCompendium: false };
            return !passesPlayerFiltersWith(target, players.fields, playerFilters,
              player => hasPermission(doc, players.byId.get(player.id) as User, "OWNER"));
          } catch {
            return true;
          }
        };
      }

      const rawResults = await searchIndex.search(data.query, {
        limit,
        excludeCompendiums,
        filters,
        ...(exclude ? { exclude } : {})
      });

      // Parallel: sequential fromUuid awaits timed out on result sets full of
      // compendium entries, each of which costs an IndexedDB read.
      const resolved = await Promise.all(
        rawResults.map(async ({ entry, formattedMatch }) => {
          let include = true;
          let limited = false;
          // Fail closed: anything that will not resolve and verify is dropped. With
          // no userId there is no per-user filter, the relay gates by scope instead.
          if (user || ownerUser) {
            try {
              const doc = await fromUuid(entry.uuid);
              if (!doc) {
                include = false;
              } else if (!user || hasPermission(doc, user, "OBSERVER")) {
                // OBSERVER or better: keep the whole entry.
              } else if (hasPermission(doc, user, "LIMITED")) {
                limited = true;
              } else {
                include = false;
              }
              if (include && ownerUser && !hasPermission(doc, ownerUser, "OWNER")) include = false;
            } catch {
              // Unresolvable, so unverifiable.
              include = false;
            }
          }
          return { entry, formattedMatch, include, limited };
        })
      );

      const mappedResults: any[] = [];
      const seenUUIDs = new Set<string>();

      for (const { entry, formattedMatch, include, limited } of resolved) {
        if (!include) continue;
        if (entry.uuid && seenUUIDs.has(entry.uuid)) continue;
        if (entry.uuid) seenUUIDs.add(entry.uuid);

        if (minified || limited) {
          mappedResults.push({
            uuid: entry.uuid,
            id: entry.id,
            name: entry.name,
            img: entry.icon,
            documentType: entry.documentType
          });
        } else {
          mappedResults.push({
            documentType: entry.documentType,
            folder: entry.folder,
            id: entry.id,
            name: entry.name,
            package: entry.pack,
            packageName: entry.packageName,
            subType: entry.subType,
            uuid: entry.uuid,
            icon: entry.icon,
            journalLink: `@UUID[${entry.uuid}]{${entry.name}}`,
            tagline: entry.tagline,
            formattedMatch,
            resultType: entry.resultType
          });
        }
      }

      socketManager?.send({
        type: "search-result",
        requestId: data.requestId,
        clientId: data.clientId,
        query: data.query,
        filter: data.filter,
        results: mappedResults
      });
    } catch (error) {
      ModuleLogger.error(`Error performing search:`, error);
      socketManager?.send({
        type: "search-result",
        requestId: data.requestId,
        query: data.query,
        error: (error as Error).message,
        results: []
      });
    }
  }
});
