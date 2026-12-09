import { IRestApiSystem } from "./IRestApiSystem";
import { dnd5e } from "./dnd5e";
import { a5e } from "./a5e";

/** To support another system, implement IRestApiSystem's optional members and
 * register the adapter here. */
const ADAPTER_FACTORIES: Record<string, () => IRestApiSystem> = {
    dnd5e: () => new dnd5e(),
    a5e: () => new a5e()
};

const adapterCache: Record<string, IRestApiSystem> = {};

/** Defaults to the active system. Null when that system has no adapter. */
export function getSystemAdapter(systemId?: string): IRestApiSystem | null {
    const id = systemId ?? (game as any).system?.id;
    if (!id) return null;
    if (!adapterCache[id]) {
        const factory = ADAPTER_FACTORIES[id];
        if (!factory) return null;
        adapterCache[id] = factory();
    }
    return adapterCache[id];
}

/**
 * The adapter's path when one is registered, else a `system.quantity` fallback.
 * Null means the type never stacks (spells, features), so callers must not merge.
 */
export function itemQuantityPath(itemData: any): string | null {
    const adapter = getSystemAdapter();
    if (adapter?.itemQuantityPath) return adapter.itemQuantityPath(itemData);
    return foundry.utils.hasProperty(itemData, "system.quantity") ? "system.quantity" : null;
}

/**
 * Every filter key that a registered adapter knows. A system-specific criterion on a
 * system without an adapter is then refused ("not supported for system X"). An
 * ignored criterion would instead return every entity.
 */
export function allKnownFilterKeys(kind: "actor" | "item"): string[] {
    const keys = new Set<string>();
    for (const factory of Object.values(ADAPTER_FACTORIES)) {
        const adapter = factory();
        const declared = kind === "actor" ? adapter.actorFilterKeys : adapter.itemFilterKeys;
        for (const key of declared ?? []) keys.add(key);
    }
    return [...keys];
}
