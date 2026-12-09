import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { moduleId, SETTINGS } from "../../constants";
import { assertGM, isPackVisible } from "../../utils/permissions";
import { getSystemAdapter } from "../../systems/adapter";
import { normalizeToken, resolveLimit, resolveOffset } from "../../utils/values";
import { setBoundedSetting } from "../../utils/boundedSetting";

export const router = new Router("compendiumIndexRouter");

const DEFAULT_INDEX_PAGE = 200;

const INDEXABLE_DOCUMENT_TYPES = ["Actor", "Item"];

/**
 * Searchable metadata precomputed from Actor/Item compendium packs, kept in a world
 * setting per type. Rebuilds are manual and read index fields, never full documents.
 */

export function normalizeDocumentType(value: any, fallback: string = "Actor"): string {
  if (value === undefined || value === null || value === "") return fallback;
  const wanted = String(value).toLowerCase();
  const match = INDEXABLE_DOCUMENT_TYPES.find(t => t.toLowerCase() === wanted);
  if (!match) {
    throw new Error(
      `Unsupported documentType '${value}'. Supported types: ${INDEXABLE_DOCUMENT_TYPES.join(", ")}`
    );
  }
  return match;
}

function packsOfType(documentType: string): any[] {
  return (game.packs?.contents || []).filter(
    (pack: any) => (pack.documentName ?? pack.metadata?.type) === documentType
  );
}

function adapterIndexSpec(documentType: string): {
  fields: string[];
  extract: ((entry: any) => Record<string, any>) | null;
} {
  const adapter = getSystemAdapter();
  if (documentType === "Actor") {
    return {
      fields: adapter?.creatureIndexFields ?? [],
      extract: adapter?.indexCreature ? adapter.indexCreature.bind(adapter) : null
    };
  }
  return {
    fields: adapter?.itemIndexFields ?? [],
    extract: adapter?.indexItem ? adapter.indexItem.bind(adapter) : null
  };
}

/** The whole stored index root ({ types: { Actor: {...}, ... } }), or null. */
function getStoredIndexRoot(): any | null {
  try {
    const stored: any = (game.settings as any).get(moduleId, SETTINGS.COMPENDIUM_INDEX);
    if (!stored || typeof stored !== "object" || typeof stored.types !== "object" || !stored.types) {
      return null;
    }
    return stored;
  } catch {
    return null;
  }
}

export function getStoredCompendiumIndex(documentType: string): any | null {
  const root = getStoredIndexRoot();
  const index = root?.types?.[documentType];
  if (!index || !Array.isArray(index.entries)) return null;
  return index;
}

/**
 * One world setting holds every type's index, so parallel rebuilds would read the
 * same root and the second write would drop the first's type. Rebuilds queue here.
 */
let rebuildChain: Promise<unknown> = Promise.resolve();

function runSerializedRebuild<T>(task: () => Promise<T>): Promise<T> {
  // task runs on both paths so a failed rebuild does not break the chain.
  const result = rebuildChain.then(task, task);
  rebuildChain = result.catch(() => undefined);
  return result;
}

router.addHandledRoute({
  actionType: "rebuild-compendium-index",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received rebuild-compendium-index request`);

    // Only a GM can write a world setting, and a rebuild reads every pack of the
    // type whatever its per-pack visibility.
    if (user) {
      assertGM(user, "rebuild the compendium index");
    }

    const documentType = normalizeDocumentType(data.documentType);

    return runSerializedRebuild(async () => {
      const requestedPacks: string[] | null = Array.isArray(data.packs) && data.packs.length > 0
        ? data.packs.map((p: any) => String(p))
        : null;

      let packs = packsOfType(documentType);
      if (requestedPacks) {
        const wanted = new Set(requestedPacks);
        packs = packs.filter((p: any) => wanted.has(p.collection));
        const found = new Set(packs.map((p: any) => p.collection));
        const missing = requestedPacks.filter(id => !found.has(id));
        if (missing.length > 0) {
          throw new Error(`${documentType} compendium pack(s) not found: ${missing.join(", ")}`);
        }
      }

      const { fields, extract } = adapterIndexSpec(documentType);
      const useAdapter = !!(extract && fields.length > 0);

      const entries: any[] = [];
      const indexedPacks: { id: string; label: string; entries: number }[] = [];
      // The stored index has no entry of a failed pack, thus the reply must name it.
      const failedPacks: { id: string; error: string }[] = [];

      for (const pack of packs) {
        let index: any;
        try {
          index = fields.length > 0 ? await pack.getIndex({ fields }) : await pack.getIndex();
        } catch (err) {
          ModuleLogger.warn(`Failed to index pack ${pack.collection}:`, err);
          failedPacks.push({ id: pack.collection, error: (err as Error)?.message ?? String(err) });
          continue;
        }

        let count = 0;
        for (const entry of index) {
          const base: any = {
            uuid: entry.uuid ?? `Compendium.${pack.collection}.${documentType}.${entry._id}`,
            id: entry._id ?? null,
            name: entry.name ?? null,
            type: entry.type ?? null,
            img: entry.img ?? null,
            pack: pack.collection
          };
          if (useAdapter) {
            Object.assign(base, extract!(entry));
          }
          entries.push(base);
          count++;
        }
        indexedPacks.push({
          id: pack.collection,
          label: pack.metadata?.label ?? pack.title ?? pack.collection,
          entries: count
        });
      }

      const index = {
        builtAt: Date.now(),
        systemId: (game as any).system?.id ?? null,
        systemAware: useAdapter,
        packs: indexedPacks,
        entries
      };

      // Merge so a rebuild of one type keeps the others. This read is inside the serialized turn.
      const root = {
        types: { ...(getStoredIndexRoot()?.types ?? {}), [documentType]: index }
      };

      // The size cap applies to the merged root, so report merged totals.
      const storedTypes = Object.entries(root.types) as [string, any][];
      const mergedEntries = storedTypes.reduce((sum, [, stored]) => sum + (stored?.entries?.length ?? 0), 0);
      const perType = storedTypes.map(([type, stored]) => `${stored?.entries?.length ?? 0} ${type}`).join(", ");

      const sizeBytes = await setBoundedSetting(SETTINGS.COMPENDIUM_INDEX, root, {
        label: `Compendium index (${mergedEntries} entries in total: ${perType})`,
        hint: `Pass 'packs' with only the compendiums you need, e.g. {"documentType":"${documentType}","packs":["${packs[0]?.collection ?? "dnd5e.monsters"}"]}.`
      });

      return {
        documentType,
        builtAt: index.builtAt,
        systemId: index.systemId,
        systemAware: useAdapter,
        packsIndexed: indexedPacks,
        failedPacks,
        entryCount: entries.length,
        sizeBytes
      };
    });
  }
});

/** dnd5e-specific fields. A generic install has none of them. */
function applyActorFilters(entries: any[], data: any): any[] {
  if (data.creatureType !== undefined) {
    entries = entries.filter((e: any) => normalizeToken(e.creatureType) === normalizeToken(data.creatureType));
  }
  if (data.size !== undefined) {
    entries = entries.filter((e: any) => normalizeToken(e.size) === normalizeToken(data.size));
  }
  if (data.crMin !== undefined) {
    entries = entries.filter((e: any) => typeof e.cr === "number" && e.cr >= Number(data.crMin));
  }
  if (data.crMax !== undefined) {
    entries = entries.filter((e: any) => typeof e.cr === "number" && e.cr <= Number(data.crMax));
  }
  if (data.legendary !== undefined) {
    const want = data.legendary === true || data.legendary === "true";
    entries = entries.filter((e: any) => !!e.legendary === want);
  }
  if (data.spellcasting !== undefined) {
    const want = data.spellcasting === true || data.spellcasting === "true";
    entries = entries.filter((e: any) => !!e.spellcasting === want);
  }
  return entries;
}

/** dnd5e stores attunement as a string now, as a number in legacy data. */
function attunementRequired(attunement: any): boolean {
  if (typeof attunement === "string") return attunement === "required";
  const n = Number(attunement);
  return !Number.isNaN(n) && n > 0;
}

function applyItemFilters(entries: any[], data: any): any[] {
  if (data.itemType !== undefined) {
    entries = entries.filter((e: any) => normalizeToken(e.type) === normalizeToken(data.itemType));
  }
  if (data.rarity !== undefined) {
    entries = entries.filter((e: any) => normalizeToken(e.rarity) === normalizeToken(data.rarity));
  }
  if (data.spellLevel !== undefined) {
    entries = entries.filter((e: any) => typeof e.spellLevel === "number" && e.spellLevel === Number(data.spellLevel));
  }
  if (data.requiresAttunement !== undefined) {
    const want = data.requiresAttunement === true || data.requiresAttunement === "true";
    entries = entries.filter((e: any) => attunementRequired(e.attunement) === want);
  }
  if (data.priceMax !== undefined) {
    entries = entries.filter((e: any) => (typeof e.price === "number" ? e.price : 0) <= Number(data.priceMax));
  }
  if (data.weightMax !== undefined) {
    entries = entries.filter((e: any) => (typeof e.weight === "number" ? e.weight : 0) <= Number(data.weightMax));
  }
  return entries;
}

router.addHandledRoute({
  actionType: "get-compendium-index",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received get-compendium-index request`);

    const documentType = normalizeDocumentType(data.documentType);
    const stored = getStoredCompendiumIndex(documentType);
    if (!stored) {
      throw new Error(
        `No ${documentType} compendium index exists for this world yet. ` +
        `POST /compendium/index/rebuild with documentType '${documentType}' first`
      );
    }

    let entries: any[] = stored.entries;

    // A claimed user sees only entries from packs that user can observe.
    if (user && !user.isGM) {
      const visible = new Set(
        (game.packs?.contents || [])
          .filter((pack: any) => isPackVisible(pack, user))
          .map((pack: any) => pack.collection)
      );
      entries = entries.filter((e: any) => visible.has(e.pack));
    }

    // All filters run on the index. No document is loaded.
    if (data.pack) {
      entries = entries.filter((e: any) => e.pack === data.pack);
    }
    if (data.name) {
      const needle = String(data.name).toLowerCase();
      entries = entries.filter((e: any) => e.name?.toLowerCase().includes(needle));
    }
    entries = documentType === "Actor"
      ? applyActorFilters(entries, data)
      : applyItemFilters(entries, data);

    // SRD plus third-party content runs to thousands of entries, so always page.
    const total = entries.length;
    const offset = resolveOffset(data.offset);
    const limit = resolveLimit(data.limit, DEFAULT_INDEX_PAGE);
    entries = entries.slice(offset, offset + limit);

    return {
      documentType,
      builtAt: stored.builtAt,
      systemId: stored.systemId,
      systemAware: !!stored.systemAware,
      total,
      offset,
      limit,
      returned: entries.length,
      truncated: offset + entries.length < total,
      entries
    };
  }
});
