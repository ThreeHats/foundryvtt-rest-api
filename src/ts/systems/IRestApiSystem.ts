export interface IRestApiSystem {
    /** Dot path to the hp object ({value, max, temp}). Absent = `system.attributes.hp`. */
    ACTOR_HP_ATTRIBUTE?: string;

    /** Extra actor-filter keys beyond name/actorType. Absent = no advanced filtering. */
    actorFilterKeys?: string[];

    /** Filter payload keys this system understands for item filtering. */
    itemFilterKeys?: string[];

    /** Called only with criteria keys listed in actorFilterKeys. */
    matchActorFilter?(actor: any, criteria: Record<string, any>): boolean;

    matchItemFilter?(item: any, criteria: Record<string, any>): boolean;

    /** Merged into actor filter results. */
    summarizeActor?(actor: any): Record<string, any>;

    /** Merged into item filter results. */
    summarizeItem?(item: any): Record<string, any>;

    /** Dot paths under `system.` for pack.getIndex({fields}). Absent = name/type/img only. */
    creatureIndexFields?: string[];

    /** cr, creatureType, size, legendary, ... Called only when creatureIndexFields is set. */
    indexCreature?(entry: any): Record<string, any>;

    /** As creatureIndexFields, for Item entries. */
    itemIndexFields?: string[];

    /** rarity, spellLevel, price, weight, attunement. Called only when itemIndexFields is set. */
    indexItem?(entry: any): Record<string, any>;

    /** The actorFilterKeys the index stores per entry. The compendium scope refuses the rest. */
    indexedActorFilterKeys?: string[];

    /** The subset of itemFilterKeys available in the compendium scope. */
    indexedItemFilterKeys?: string[];

    /** hp, ac, level, class for actor-summary. Absent = uuid/name/type only. */
    summarizeActorForList?(actor: any): Record<string, any>;

    /** Path to the stacking quantity field, or null for types that never stack (spells,
     * features). Absent = the items router falls back to `system.quantity`. */
    itemQuantityPath?(itemData: any): string | null;

    /** A negative amount removes. Absent = add-resource reports the system unsupported. */
    addResourceOnActor?(actor: any, name: string, amount: number): Promise<Record<string, any>>;
}

/** Accepts symbolic (>=) and named (gte) spellings. */
export function normalizeOperator(op: any): "eq" | "ne" | "gt" | "gte" | "lt" | "lte" {
    switch (String(op ?? "eq").toLowerCase()) {
        case "=":
        case "==":
        case "eq":
            return "eq";
        case "!=":
        case "ne":
            return "ne";
        case ">":
        case "gt":
            return "gt";
        case ">=":
        case "gte":
            return "gte";
        case "<":
        case "lt":
            return "lt";
        case "<=":
        case "lte":
            return "lte";
        default:
            throw new Error(`Invalid comparison operator: '${op}'. Use eq, ne, gt, gte, lt, lte (or =, !=, >, >=, <, <=)`);
    }
}

export function compareNumbers(actual: number, op: string, expected: number): boolean {
    switch (op) {
        case "eq": return actual === expected;
        case "ne": return actual !== expected;
        case "gt": return actual > expected;
        case "gte": return actual >= expected;
        case "lt": return actual < expected;
        case "lte": return actual <= expected;
        default: return false;
    }
}
