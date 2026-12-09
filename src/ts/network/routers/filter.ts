import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { hasPermission, isPackVisible } from "../../utils/permissions";
import { getSystemAdapter, allKnownFilterKeys } from "../../systems/adapter";
import { resolveLimit, resolveOffset } from "../../utils/values";
import { getStoredCompendiumIndex, normalizeDocumentType } from "./compendiumIndex";

export const router = new Router("filterRouter");

const DEFAULT_LIMIT = 100;

/** Per-document-type wiring for filter-documents. */
interface KindSpec {
  kind: "actor" | "item";
  typeKey: "actorType" | "itemType";
  scopes: string[];
}

// Item scopes: "world" = game.items, "actors" = embedded, "all" = both.
const KINDS: Record<string, KindSpec> = {
  Actor: { kind: "actor", typeKey: "actorType", scopes: ["world", "compendium"] },
  Item: { kind: "item", typeKey: "itemType", scopes: ["world", "actors", "all", "compendium"] }
};

function extractCriteria(raw: any): Record<string, any> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("'criteria' must be an object, e.g. {\"crMin\":5}");
  }
  const criteria: Record<string, any> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null) continue;
    criteria[key] = value;
  }
  return criteria;
}

function validateCriteria(
  criteria: Record<string, any>,
  genericKeys: string[],
  systemKeys: string[],
  hasMatcher: boolean,
  spec: KindSpec,
  scope: string
): void {
  const systemId = (game as any).system?.id ?? "unknown";
  const knownAnywhere = allKnownFilterKeys(spec.kind);
  for (const key of Object.keys(criteria)) {
    if (genericKeys.includes(key)) continue;
    if (hasMatcher && systemKeys.includes(key)) continue;
    if (!hasMatcher && knownAnywhere.includes(key)) {
      // Another system's adapter owns this key: blame the system, not the key.
      throw new Error(
        `Advanced ${spec.kind} filtering is not supported for system '${systemId}'. ` +
        `Only the generic ${genericKeys.map(k => `'${k}'`).join(" and ")} criteria and the top-level 'limit' parameter are available. ` +
        `(Unsupported criteria: ${key})`
      );
    }
    const where = scope === "compendium" ? ` in the compendium scope` : ``;
    throw new Error(
      `Unknown ${spec.kind} criteria key '${key}'${where} for system '${systemId}'. ` +
      `Supported: ${[...genericKeys, ...(hasMatcher ? systemKeys : [])].join(", ")}`
    );
  }
}

/** Name substring plus subtype match. Independent of the game system. */
function matchesGeneric(doc: any, criteria: Record<string, any>, typeKey: string): boolean {
  const name = criteria.name;
  if (name !== undefined && name !== null && name !== "") {
    if (!doc.name?.toLowerCase().includes(String(name).toLowerCase())) return false;
  }
  const wantedType = criteria[typeKey];
  if (wantedType !== undefined && wantedType !== null && wantedType !== "") {
    if (String(doc.type).toLowerCase() !== String(wantedType).toLowerCase()) return false;
  }
  return true;
}

// Fake enough of a document that the adapter's world-scope predicates run
// against index entries unchanged. Only indexed*FilterKeys fields exist here.
function entryToPseudoDoc(documentType: string, e: any): any {
  if (documentType === "Actor") {
    return {
      name: e.name,
      type: e.type,
      system: {
        details: { cr: e.cr, type: { value: e.creatureType } },
        traits: { size: e.size }
      }
    };
  }
  return {
    name: e.name,
    type: e.type,
    system: {
      rarity: e.rarity,
      level: e.spellLevel,
      attunement: e.attunement,
      price: { value: e.price },
      weight: { value: e.weight }
    }
  };
}

router.addHandledRoute({
  actionType: "filter-documents",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received filter-documents request`);

    if (data.documentType === undefined || data.documentType === null || data.documentType === "") {
      throw new Error(`'documentType' is required. Supported types: ${Object.keys(KINDS).join(", ")}`);
    }
    const documentType = normalizeDocumentType(data.documentType);
    const spec = KINDS[documentType];
    if (!spec) {
      throw new Error(
        `Filtering is not supported for documentType '${documentType}'. Supported types: ${Object.keys(KINDS).join(", ")}`
      );
    }

    const scope = String(data.scope ?? "world").toLowerCase();
    if (!spec.scopes.includes(scope)) {
      throw new Error(`Invalid scope '${data.scope}' for documentType ${documentType}. Use ${spec.scopes.join(", ")}`);
    }

    const adapter = getSystemAdapter();
    const isActor = documentType === "Actor";
    const worldKeys = (isActor ? adapter?.actorFilterKeys : adapter?.itemFilterKeys) ?? [];
    const indexedKeys = (isActor ? adapter?.indexedActorFilterKeys : adapter?.indexedItemFilterKeys) ?? [];
    const matcher = isActor
      ? (adapter?.matchActorFilter ? adapter.matchActorFilter.bind(adapter) : null)
      : (adapter?.matchItemFilter ? adapter.matchItemFilter.bind(adapter) : null);
    const genericKeys = ["name", spec.typeKey];
    const systemKeys = scope === "compendium" ? indexedKeys : worldKeys;

    const criteria = extractCriteria(data.criteria);
    validateCriteria(criteria, genericKeys, systemKeys, !!matcher, spec, scope);

    const systemCriteria: Record<string, any> = {};
    for (const [key, value] of Object.entries(criteria)) {
      if (!genericKeys.includes(key)) systemCriteria[key] = value;
    }
    const hasSystemCriteria = Object.keys(systemCriteria).length > 0;

    const offset = resolveOffset(data.offset);
    const limit = resolveLimit(data.limit, DEFAULT_LIMIT);

    if (scope === "compendium") {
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

      const matched = entries.filter((e: any) => {
        if (!matchesGeneric(e, criteria, spec.typeKey)) return false;
        if (hasSystemCriteria && !matcher!(entryToPseudoDoc(documentType, e), systemCriteria)) return false;
        return true;
      });

      const results = matched.slice(offset, offset + limit);
      return {
        systemId: stored.systemId ?? (game as any).system?.id ?? null,
        documentType,
        scope,
        builtAt: stored.builtAt,
        total: matched.length,
        offset,
        limit,
        returned: results.length,
        truncated: offset + results.length < matched.length,
        results
      };
    }

    // World scopes read live documents, including items embedded on actors.
    let docs: any[] = [];
    if (isActor) {
      docs = (game.actors?.contents || []) as any[];
    } else {
      if (scope === "world" || scope === "all") {
        docs.push(...((game.items?.contents || []) as any[]));
      }
      if (scope === "actors" || scope === "all") {
        for (const actor of (game.actors?.contents || []) as any[]) {
          docs.push(...((actor.items?.contents || []) as any[]));
        }
      }
    }

    // A claimed user needs OBSERVER. An embedded item inherits from its actor.
    if (user) {
      docs = docs.filter((d: any) => hasPermission(d.parent ?? d, user, "OBSERVER"));
    }

    const matched = docs.filter((doc: any) => {
      if (!matchesGeneric(doc, criteria, spec.typeKey)) return false;
      if (hasSystemCriteria && !matcher!(doc, systemCriteria)) return false;
      return true;
    });

    const summarize = isActor
      ? (adapter?.summarizeActor ? adapter.summarizeActor.bind(adapter) : null)
      : (adapter?.summarizeItem ? adapter.summarizeItem.bind(adapter) : null);

    const results = matched.slice(offset, offset + limit).map((doc: any) => ({
      id: doc.id,
      uuid: doc.uuid,
      name: doc.name,
      type: doc.type,
      img: doc.img || null,
      // Item hits report the actor that owns them.
      ...(isActor ? {} : {
        actorUuid: doc.parent?.documentName === "Actor" ? doc.parent.uuid : null,
        actorName: doc.parent?.documentName === "Actor" ? doc.parent.name : null
      }),
      ...(summarize ? summarize(doc) : {})
    }));

    return {
      systemId: (game as any).system?.id ?? null,
      documentType,
      scope,
      total: matched.length,
      offset,
      limit,
      returned: results.length,
      truncated: offset + results.length < matched.length,
      results
    };
  }
});
