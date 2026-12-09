import { IRestApiSystem, normalizeOperator, compareNumbers } from "./IRestApiSystem";
import { asNumber, normalizeToken } from "../utils/values";

const DISPOSITION_NAMES: Record<string, number> = {
    friendly: 1,
    neutral: 0,
    hostile: -1,
    secret: -2
};

/** Parse a disposition given by name (friendly/neutral/hostile/secret) or number. */
function parseDisposition(value: any): number {
    if (typeof value === "string") {
        const named = DISPOSITION_NAMES[value.toLowerCase()];
        if (named !== undefined) return named;
        const parsed = Number(value);
        if (!Number.isNaN(parsed)) return parsed;
        throw new Error(`Invalid disposition: '${value}'. Use friendly, neutral, hostile, secret or -2..1`);
    }
    if (typeof value === "number") return value;
    throw new Error(`Invalid disposition: '${value}'. Use friendly, neutral, hostile, secret or -2..1`);
}

/** A numeric criterion, or undefined when absent. An ignored value would return each entity. */
function numericCriterion(criteria: Record<string, any>, key: string): number | undefined {
    if (criteria[key] === undefined) return undefined;
    const value = asNumber(criteria[key]);
    if (value === null) throw new Error(`Criteria '${key}' must be a number, got '${criteria[key]}'`);
    return value;
}

export class dnd5e implements IRestApiSystem {
    ACTOR_HP_ATTRIBUTE = "system.attributes.hp";

    actorFilterKeys = [
        "crMin", "crMax", "creatureType", "size", "disposition",
        "hpMin", "hpMax", "acMin", "acMax", "abilities"
    ];

    itemFilterKeys = [
        "itemType", "rarity", "spellLevel", "requiresAttunement",
        "priceMax", "weightMax"
    ];

    matchActorFilter(actor: any, criteria: Record<string, any>): boolean {
        const system = actor.system || {};

        const crMin = numericCriterion(criteria, "crMin");
        const crMax = numericCriterion(criteria, "crMax");
        if (crMin !== undefined || crMax !== undefined) {
            const cr = asNumber(system.details?.cr);
            if (cr === null) return false;
            if (crMin !== undefined && cr < crMin) return false;
            if (crMax !== undefined && cr > crMax) return false;
        }

        if (criteria.creatureType !== undefined) {
            const creatureType = system.details?.type?.value ?? system.details?.type ?? "";
            if (normalizeToken(creatureType) !== normalizeToken(criteria.creatureType)) return false;
        }

        if (criteria.size !== undefined) {
            if (normalizeToken(system.traits?.size) !== normalizeToken(criteria.size)) return false;
        }

        if (criteria.disposition !== undefined) {
            const wanted = parseDisposition(criteria.disposition);
            if ((actor.prototypeToken?.disposition ?? 0) !== wanted) return false;
        }

        const hpMin = numericCriterion(criteria, "hpMin");
        const hpMax = numericCriterion(criteria, "hpMax");
        if (hpMin !== undefined || hpMax !== undefined) {
            const hp = asNumber(system.attributes?.hp?.value);
            if (hp === null) return false;
            if (hpMin !== undefined && hp < hpMin) return false;
            if (hpMax !== undefined && hp > hpMax) return false;
        }

        const acMin = numericCriterion(criteria, "acMin");
        const acMax = numericCriterion(criteria, "acMax");
        if (acMin !== undefined || acMax !== undefined) {
            const ac = asNumber(system.attributes?.ac?.value ?? system.attributes?.ac?.flat);
            if (ac === null) return false;
            if (acMin !== undefined && ac < acMin) return false;
            if (acMax !== undefined && ac > acMax) return false;
        }

        if (criteria.abilities !== undefined) {
            if (!Array.isArray(criteria.abilities)) {
                throw new Error("'abilities' must be an array of { ability, operator, value } comparisons");
            }
            for (const comparison of criteria.abilities) {
                const ability = String(comparison?.ability ?? "").toLowerCase();
                if (!ability) {
                    throw new Error("Each ability comparison requires an 'ability' key (str, dex, con, int, wis, cha)");
                }
                const expected = asNumber(comparison?.value);
                if (expected === null) {
                    throw new Error(`Ability comparison for '${ability}' requires a numeric 'value'`);
                }
                const op = normalizeOperator(comparison?.operator ?? comparison?.op);
                const actual = asNumber(system.abilities?.[ability]?.value);
                if (actual === null) return false;
                if (!compareNumbers(actual, op, expected)) return false;
            }
        }

        return true;
    }

    matchItemFilter(item: any, criteria: Record<string, any>): boolean {
        const system = item.system || {};

        if (criteria.itemType !== undefined) {
            if (normalizeToken(item.type) !== normalizeToken(criteria.itemType)) return false;
        }

        if (criteria.rarity !== undefined) {
            if (normalizeToken(system.rarity) !== normalizeToken(criteria.rarity)) return false;
        }

        const spellLevel = numericCriterion(criteria, "spellLevel");
        if (spellLevel !== undefined) {
            const level = asNumber(system.level);
            if (level === null || level !== spellLevel) return false;
        }

        if (criteria.requiresAttunement !== undefined) {
            // dnd5e 3.2 and later store attunement as a string ("required"). Earlier
            // versions store a number (ATTUNEMENT_TYPES: 0=none, 1=required, 2=attuned).
            const attunement = system.attunement;
            const requires = typeof attunement === "string"
                ? attunement === "required"
                : (asNumber(attunement) ?? 0) > 0;
            if (requires !== !!criteria.requiresAttunement) return false;
        }

        const priceMax = numericCriterion(criteria, "priceMax");
        if (priceMax !== undefined) {
            const price = asNumber(system.price?.value ?? system.price) ?? 0;
            if (price > priceMax) return false;
        }

        const weightMax = numericCriterion(criteria, "weightMax");
        if (weightMax !== undefined) {
            const weight = asNumber(system.weight?.value ?? system.weight) ?? 0;
            if (weight > weightMax) return false;
        }

        return true;
    }

    creatureIndexFields = [
        "system.details.cr",
        "system.details.type.value",
        "system.traits.size",
        "system.resources.legact.max",
        "system.resources.legres.max",
        "system.attributes.spellcasting"
    ];

    indexCreature(entry: any): Record<string, any> {
        const system = entry.system || {};
        const legact = asNumber(system.resources?.legact?.max) ?? 0;
        const legres = asNumber(system.resources?.legres?.max) ?? 0;
        return {
            cr: asNumber(system.details?.cr),
            creatureType: system.details?.type?.value ?? null,
            size: system.traits?.size ?? null,
            legendary: legact > 0 || legres > 0,
            spellcasting: !!system.attributes?.spellcasting
        };
    }

    // Only cr, creatureType and size are indexed. hp, ac, disposition and abilities
    // are live-world state that never reaches a pack index.
    indexedActorFilterKeys = ["crMin", "crMax", "creatureType", "size"];

    itemIndexFields = [
        "system.rarity",
        "system.level",
        "system.attunement",
        "system.price",
        "system.weight"
    ];

    indexItem(entry: any): Record<string, any> {
        const system = entry.system || {};
        return {
            rarity: system.rarity ?? null,
            spellLevel: asNumber(system.level),
            attunement: system.attunement ?? null,
            price: asNumber(system.price?.value ?? system.price),
            weight: asNumber(system.weight?.value ?? system.weight)
        };
    }

    // Every dnd5e item criterion reads a field the item index stores.
    indexedItemFilterKeys = [
        "rarity", "spellLevel", "requiresAttunement", "priceMax", "weightMax"
    ];

    summarizeActor(actor: any): Record<string, any> {
        const system = actor.system || {};
        return {
            cr: system.details?.cr ?? null,
            creatureType: system.details?.type?.value ?? null,
            size: system.traits?.size ?? null,
            disposition: actor.prototypeToken?.disposition ?? null,
            hp: {
                value: system.attributes?.hp?.value ?? null,
                max: system.attributes?.hp?.max ?? null
            },
            ac: system.attributes?.ac?.value ?? system.attributes?.ac?.flat ?? null
        };
    }

    summarizeActorForList(actor: any): Record<string, any> {
        const system = actor.system || {};
        const classItems = (actor.items?.filter?.((i: any) => i.type === "class") ?? []) as any[];
        const className = classItems.length > 0
            ? classItems.map((c: any) => c.name).join("/")
            : null;
        // A character has a derived total level. An NPC uses CR instead.
        const level = asNumber(system.details?.level)
            ?? asNumber(system.details?.cr)
            ?? null;
        return {
            hp: {
                value: system.attributes?.hp?.value ?? null,
                max: system.attributes?.hp?.max ?? null
            },
            ac: system.attributes?.ac?.value ?? system.attributes?.ac?.flat ?? null,
            level,
            class: className
        };
    }

    summarizeItem(item: any): Record<string, any> {
        const system = item.system || {};
        return {
            rarity: system.rarity ?? null,
            spellLevel: system.level ?? null,
            attunement: system.attunement ?? null,
            price: system.price?.value ?? system.price ?? null,
            weight: system.weight?.value ?? system.weight ?? null
        };
    }

    // A physical item type in dnd5e carries system.quantity and stacks. A
    // spell, a feature, and a class-like item are unique and must never merge.
    static readonly PHYSICAL_ITEM_TYPES = new Set([
        "weapon", "equipment", "consumable", "tool", "loot", "container", "backpack"
    ]);

    itemQuantityPath(itemData: any): string | null {
        return dnd5e.PHYSICAL_ITEM_TYPES.has(itemData?.type) ? "system.quantity" : null;
    }

    // dnd5e has three labelled resource pools (primary/secondary/tertiary), so adding
    // by name adjusts the matching label or claims a free slot.
    async addResourceOnActor(actor: any, name: string, amount: number): Promise<Record<string, any>> {
        const resources = actor.system?.resources ?? {};
        const slots = ["primary", "secondary", "tertiary"];
        const wanted = String(name).toLowerCase();

        // An NPC has legact, legres and lair only. Foundry drops a write to a slot it does not have.
        if (!slots.some(k => resources[k] != null)) {
            throw new Error(`Actor '${actor.name}' has no named resource slots (dnd5e gives them to characters only)`);
        }

        let key = slots.find(k => String(resources[k]?.label ?? "").toLowerCase() === wanted) ?? null;

        if (key) {
            const pool = resources[key] ?? {};
            const max = asNumber(pool.max);
            let value = (asNumber(pool.value) ?? 0) + amount;
            if (value < 0) value = 0;
            if (max !== null && max > 0) value = Math.min(value, max);
            await actor.update({ [`system.resources.${key}.value`]: value });
            return { key, label: pool.label ?? name, value, max };
        }

        // No pool carries that label. Claim a free slot, but only on an add.
        if (amount <= 0) {
            throw new Error(`Actor '${actor.name}' has no resource named '${name}'`);
        }
        key = slots.find(k => !String(resources[k]?.label ?? "").trim()) ?? null;
        if (!key) {
            throw new Error(`Actor '${actor.name}' has no free resource slot for '${name}' (primary, secondary and tertiary are all in use)`);
        }
        await actor.update({
            [`system.resources.${key}.label`]: name,
            [`system.resources.${key}.value`]: amount,
            [`system.resources.${key}.max`]: amount,
        });
        return { key, label: name, value: amount, max: amount };
    }
}
