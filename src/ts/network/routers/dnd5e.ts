import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { resolveRequestUser, serializeWithPermission, assertWritePermission, hasPermission, lacksScope } from "../../utils/permissions";
import { getFoundryVersionMajor, getSystemVersion } from "../../utils/version";

/** The dice and the critical flags of a d20 roll, for a caller that draws its own card. */
function rollDetail(roll: any): Record<string, any> {
    if (!roll) return {};
    return {
        isCritical: roll.isCritical ?? false,
        isFumble: roll.isFumble ?? false,
        dice: roll.dice?.map((d: any) => ({
            faces: d.faces,
            results: d.results?.map((r: any) => ({ result: r.result, active: r.active !== false })) ?? [],
        })) ?? [],
    };
}

export const router = new Router("dnd5eRouter");

function getDnd5eMajor(): number {
    return parseInt((getSystemVersion() || "0").split(".")[0], 10) || 0;
}

/** True when the dnd5e version is `major.minor` or later. */
function dnd5eAtLeast(major: number, minor: number): boolean {
    const [a, b] = (getSystemVersion() || "0").split(".").map((n: string) => parseInt(n, 10) || 0);
    return a > major || (a === major && (b ?? 0) >= minor);
}

/** The actor of an Actor uuid, or of a Token uuid. */
async function actorFromUuid(actorUuid: string): Promise<any> {
    const doc: any = await fromUuid(actorUuid);
    const actor = doc?.documentName === "Token" ? doc.actor : doc;
    if (actor?.documentName !== "Actor") throw new Error(`Actor not found with UUID: ${actorUuid}`);
    return actor;
}

/** CONFIG.statusEffects as a list: a build can give an object with id keys. */
function statusEffectList(): any[] {
    const effects: any = (CONFIG as any).statusEffects;
    return Array.isArray(effects) ? effects : Object.values(effects ?? {});
}

/** The open requests that collect the ui.notifications warnings. One wrapper serves them all. */
const warningSinks = new Set<string[]>();
let restoreNotifications: (() => void) | null = null;

/**
 * Copies each warning and error notification into `sink` until the returned function runs.
 * A wrapper for each request would restore the wrapper of a different request, which then stays.
 */
function captureWarnings(sink: string[]): () => void {
    const notif = (ui as any).notifications;
    if (notif && warningSinks.size === 0) {
        const warn = notif.warn;
        const error = notif.error;
        notif.warn = (msg: string, opts?: any) => { for (const s of warningSinks) s.push(msg); return warn?.call(notif, msg, opts); };
        notif.error = (msg: string, opts?: any) => { for (const s of warningSinks) s.push(msg); return error?.call(notif, msg, opts); };
        restoreNotifications = () => { notif.warn = warn; notif.error = error; };
    }
    warningSinks.add(sink);
    return () => {
        warningSinks.delete(sink);
        if (warningSinks.size === 0) {
            restoreNotifications?.();
            restoreNotifications = null;
        }
    };
}

/** dnd5e gives no roll when a pre-roll hook cancels it. A reply with no total reads as a success. */
function assertRolled(roll: any, actor: any, what: string): void {
    if (typeof roll?.total !== "number") throw new Error(`${actor.name} made no ${what} roll`);
}

type D20Kind = "skill" | "check" | "save" | "death";

/** The Actor5e method of each d20 test: `modern` from dnd5e 4.1, `legacy` before. */
const D20_METHODS: Record<D20Kind, { modern: string; legacy: string; key: string | null }> = {
    skill: { modern: "rollSkill", legacy: "rollSkill", key: "skill" },
    check: { modern: "rollAbilityCheck", legacy: "rollAbilityTest", key: "ability" },
    save: { modern: "rollSavingThrow", legacy: "rollAbilitySave", key: "ability" },
    death: { modern: "rollDeathSave", legacy: "rollDeathSave", key: null },
};

interface D20Options {
    advantage?: any;
    disadvantage?: any;
    bonus?: any;
    createChatMessage: boolean;
}

/**
 * Rolls one d20 test of the actor with no dialog. The dnd5e version selects the
 * call form: dnd5e 4.1 changed it, and dnd5e 4 runs on Foundry v12 and v13.
 */
async function rollActorD20(actor: any, kind: D20Kind, id: string | null, opts: D20Options): Promise<any> {
    const method = D20_METHODS[kind];
    const { advantage, disadvantage, bonus, createChatMessage } = opts;

    if (dnd5eAtLeast(4, 1)) {
        const isV4 = getDnd5eMajor() === 4;
        const config: any = method.key ? { [method.key]: id } : {};
        // Without this, rollDeathSave of dnd5e 4 reads the old call form and returns one roll.
        if (isV4 && kind === "death") config.legacy = false;
        if (advantage) config.advantage = true;
        if (disadvantage) config.disadvantage = true;

        const first: any = {};
        if (bonus) first.parts = [bonus];
        // dnd5e 4.1 reads the mode from the options of the first roll only.
        if (isV4 && (advantage || disadvantage)) {
            first.options = {};
            if (advantage) first.options.advantage = true;
            if (disadvantage) first.options.disadvantage = true;
        }
        if (Object.keys(first).length > 0) config.rolls = [first];

        const rolls = await actor[method.modern](config, { configure: false }, { create: createChatMessage });
        return Array.isArray(rolls) ? rolls[0] : rolls;
    }

    // dnd5e 3.0 to 4.0: (id, options), and one roll comes back.
    const options: any = { fastForward: true };
    if (advantage) options.advantage = true;
    if (disadvantage) options.disadvantage = true;
    if (bonus) options.parts = [bonus];
    options.chatMessage = createChatMessage;
    return method.key ? actor[method.legacy](id, options) : actor[method.legacy](options);
}

/** MeasuredTemplate fields a placeTemplate request can set. */
const TEMPLATE_FIELDS = ["x", "y", "direction", "angle", "distance", "width", "elevation"] as const;

/** The shape dnd5e draws for this ability, or null when it defines no area. */
function templateShapeOf(ability: any, activity: any): string | null {
    const target = activity ? activity.target?.template : ability?.system?.target;
    const type = target?.type;
    if (!type) return null;
    return (CONFIG as any).DND5E?.areaTargetTypes?.[type]?.template ?? null;
}

/**
 * The readable label for a trait key such as "common" or "lgt". dnd5e resolves it
 * from its own config. A key dnd5e does not know comes back unchanged, and so does
 * every key when the system gives no resolver.
 */
function traitLabel(key: string, trait: string): string {
    const keyLabel = (globalThis as any).dnd5e?.documents?.Trait?.keyLabel;
    if (typeof keyLabel !== "function") return key;
    try {
        // A base-item key resolves through a compendium index, which can give a
        // promise instead of a string. Keep the key in that case.
        const label = keyLabel(key, { trait });
        return typeof label === "string" && label ? label : key;
    } catch {
        return key;
    }
}

/**
 * Reads one dnd5e trait as plain labels. A prepared actor holds `value` as a Set,
 * which JSON.stringify writes as {}, thus it becomes an array first. The `custom`
 * free text holds homebrew entries between semicolons, so they join the same list.
 */
function traitLabels(entry: any, trait: string): string[] {
    const value = entry?.value;
    const keys: string[] = value instanceof Set ? [...value] : Array.isArray(value) ? value : [];
    const labels = keys.map((key: string) => traitLabel(key, trait));
    for (const part of String(entry?.custom ?? "").split(";")) {
        const text = part.trim();
        if (text) labels.push(text);
    }
    return labels;
}

/** The length units dnd5e measures senses in when the actor sets none. */
function defaultSenseUnits(): string {
    try {
        return (globalThis as any).dnd5e?.utils?.defaultUnits?.("length") ?? "ft";
    } catch {
        return "ft";
    }
}

/**
 * Checks a placeTemplate request before the use, so a bad one consumes nothing.
 * Returns the step that writes the documents.
 */
function prepareTemplatePlacement(
    data: any,
    ability: any,
    activity: any,
    usesActivities: boolean,
    user: any
): () => Promise<any[]> {
    // The relay applies the same gate, but a batch or WS path can reach the module
    // another way. It runs before the use, thus a refusal consumes nothing.
    if (lacksScope(data._scopes, "canvas:write")) {
        throw new Error(
            "Cannot place a measured template: placeTemplate needs the canvas:write scope in addition to dnd5e:write"
        );
    }

    const input = data.placeTemplate;
    if (typeof input !== "object" || Array.isArray(input)) {
        throw new Error("placeTemplate must be an object that contains x and y");
    }

    const overrides: Record<string, any> = {};
    for (const field of TEMPLATE_FIELDS) {
        const value = input[field];
        if (value === undefined || value === null) continue;
        if (typeof value !== "number" || !Number.isFinite(value)) {
            throw new Error(`placeTemplate.${field} must be a number`);
        }
        overrides[field] = value;
    }
    if (overrides.x === undefined || overrides.y === undefined) {
        throw new Error("placeTemplate must contain numeric x and y scene coordinates");
    }
    if (input.hidden !== undefined) overrides.hidden = !!input.hidden;

    // dnd5e builds the template on the scene that the GM client shows.
    const scene: any = game.scenes?.active;
    if (!scene) throw new Error("Cannot place a measured template: there is no active scene");
    if ((canvas as any)?.scene?.id !== scene.id) {
        throw new Error("Cannot place a measured template: the GM client does not show the active scene");
    }
    if (user) assertWritePermission(scene, user, "place a measured template on");

    if (usesActivities && !activity) {
        throw new Error(`Cannot place a measured template: '${ability.name}' has no activity`);
    }
    if (!templateShapeOf(ability, activity)) {
        throw new Error(`Cannot place a measured template: '${ability.name}' defines no template area`);
    }

    const templateClass = (globalThis as any).dnd5e?.canvas?.AbilityTemplate;
    const factory = usesActivities ? templateClass?.fromActivity : templateClass?.fromItem;
    if (typeof factory !== "function") {
        throw new Error(
            `Cannot place a measured template: dnd5e ${getSystemVersion()} gives no template factory`
        );
    }

    return async () => {
        // fromActivity applies its own shape rules after the merge, so the given
        // fields go on again afterwards.
        const built = factory.call(templateClass, usesActivities ? activity : ability, { ...overrides });
        const list = (Array.isArray(built) ? built : [built]).filter(Boolean);
        if (list.length === 0) {
            throw new Error(`The use completed, but dnd5e built no measured template for '${ability.name}'`);
        }

        const dataArray = list.map((t: any) => {
            const templateData = { ...(t.document?.toObject?.() ?? t.document ?? t), ...overrides };
            delete templateData._id;
            return templateData;
        });
        const created = await scene.createEmbeddedDocuments("MeasuredTemplate", dataArray);
        return (created ?? []).map((doc: any) => ({
            uuid: doc.uuid,
            id: doc.id,
            t: doc.t,
            x: doc.x,
            y: doc.y,
            direction: doc.direction,
            distance: doc.distance,
        }));
    };
}

Hooks.once('init', () => {
    const isDnd5e = game.system.id === "dnd5e";

    if (isDnd5e) {
        router.addRoute({
            actionType: "get-actor-details",
            handler: async (data, context) => {
                const socketManager = context?.socketManager;
                ModuleLogger.info(`Received get-actor-details request:`, data);

                try {
                    const { user, shouldReturn } = resolveRequestUser(data, socketManager, "get-actor-details-result");
                    if (shouldReturn) return;

                    const { actorUuid, details } = data;
                    if (!actorUuid) throw new Error("actorUuid is required");
                    if (!details || !Array.isArray(details) || details.length === 0) {
                        throw new Error("details array is required and cannot be empty");
                    }

                    const actor: any = await actorFromUuid(actorUuid);

                    if (user) {
                        const serialized = serializeWithPermission(actor, user);
                        // No access reads as no actor, so the error does not give the name.
                        if (!serialized) throw new Error(`Actor not found with UUID: ${actorUuid}`);
                        // LIMITED stops here: the raw-data payload built below is
                        // OBSERVER-and-up only.
                        if (!hasPermission(actor, user, "OBSERVER")) {
                            socketManager?.send({
                                type: "get-actor-details-result",
                                requestId: data.requestId,
                                data: { uuid: actorUuid, limited: true, ...serialized },
                            });
                            return;
                        }
                    }

                    const results: any = { uuid: actorUuid };

                    if (details.includes("resources")) {
                        results.resources = actor.system.resources;
                    }

                    if (details.includes("spells")) {
                        results.spells = actor.items.filter((i: any) => i.type === 'spell');
                        const spellData = (actor.system as any).spells ?? {};
                        results.spellSlots = {};
                        for (let i = 1; i <= 9; i++) {
                            const key = `spell${i}`;
                            if (spellData[key]?.max > 0) {
                                results.spellSlots[key] = { value: spellData[key].value ?? 0, max: spellData[key].max ?? 0 };
                            }
                        }
                        // dnd5e keeps Warlock Pact Magic under spells.pact, not under spell1..9.
                        if (spellData.pact?.max > 0) {
                            results.spellSlots.pact = {
                                value: spellData.pact.value ?? 0,
                                max: spellData.pact.max ?? 0,
                                level: spellData.pact.level ?? 0,
                            };
                        }
                    }

                    if (details.includes("items")) {
                        results.items = actor.items.filter((i: any) => ['weapon', 'equipment', 'consumable', 'tool', 'loot', 'backpack'].includes(i.type));
                    }

                    if (details.includes("features")) {
                        results.features = actor.items.filter((i: any) => ['feat', 'background', 'class', 'subclass'].includes(i.type));
                    }

                    if (details.includes("stats")) {
                        const classItems = actor.items.filter((i: any) => i.type === 'class');
                        const level = classItems.reduce((sum: number, i: any) => sum + (i.system.levels ?? 0), 0);
                        const traits = (actor.system as any).traits ?? {};
                        const senses = (actor.system.attributes as any)?.senses ?? {};
                        // dnd5e 3.0 moved tool proficiencies from traits.toolProf to
                        // system.tools, which is keyed by tool instead of holding a value list.
                        const toolKeys = Object.keys((actor.system as any).tools ?? {});
                        // The spell DC is derived: attributes.spell.dc on dnd5e 4+, spelldc on
                        // 3. The last sum runs only when no version gives a derived value.
                        const spellcastingAbility = (actor.system.attributes as any)?.spellcasting || '';
                        const castingAbility = spellcastingAbility
                            ? (actor.system.abilities as any)?.[spellcastingAbility]
                            : null;
                        const spellDc = (actor.system.attributes as any)?.spell?.dc
                            ?? (actor.system.attributes as any)?.spelldc
                            ?? castingAbility?.dc
                            ?? (8 + (actor.system.attributes.prof ?? 2) + (castingAbility?.mod ?? 0));
                        results.stats = {
                            name: actor.name,
                            img: actor.img,
                            uuid: actor.uuid,
                            level,
                            profBonus: actor.system.attributes.prof ?? 2,
                            ac: actor.system.attributes.ac.value ?? actor.system.attributes.ac.flat ?? 10,
                            hp: {
                                value: actor.system.attributes.hp.value,
                                max: actor.system.attributes.hp.max,
                                temp: actor.system.attributes.hp.temp ?? 0,
                            },
                            speed: actor.system.attributes.movement.walk ?? 0,
                            exhaustion: actor.system.attributes.exhaustion ?? 0,
                            inspiration: actor.system.attributes.inspiration ?? false,
                            // The initiative ability is world-configurable. Do not assume dex.
                            initBonus: (actor.system.attributes.init as any)?.total
                                ?? (actor.system.abilities as any)?.[(CONFIG as any).DND5E?.defaultAbilities?.initiative ?? "dex"]?.mod
                                ?? 0,
                            deathSaves: {
                                success: (actor.system.attributes.death as any)?.success ?? 0,
                                failure: (actor.system.attributes.death as any)?.failure ?? 0,
                            },
                            encumbrance: {
                                value: (actor.system.attributes.encumbrance as any)?.value ?? 0,
                                max: (actor.system.attributes.encumbrance as any)?.max ?? 0,
                            },
                            currency: (actor.system as any).currency ?? {},
                            // A non-caster names no ability, so it reports no DC either.
                            // dnd5e still derives 8 + prof for one, which reads as a real DC.
                            ...(spellcastingAbility ? { spellcastingAbility, spellDc } : {}),
                            senses: {
                                darkvision: senses.darkvision ?? 0,
                                blindsight: senses.blindsight ?? 0,
                                tremorsense: senses.tremorsense ?? 0,
                                truesight: senses.truesight ?? 0,
                                // A character keeps null units until its race sets them.
                                units: senses.units ?? defaultSenseUnits(),
                                special: senses.special ?? '',
                            },
                            languages: traitLabels(traits.languages, 'languages'),
                            damageResistances: traitLabels(traits.dr, 'dr'),
                            damageImmunities: traitLabels(traits.di, 'di'),
                            damageVulnerabilities: traitLabels(traits.dv, 'dv'),
                            conditionImmunities: traitLabels(traits.ci, 'ci'),
                            armorProficiencies: traitLabels(traits.armorProf, 'armor'),
                            weaponProficiencies: traitLabels(traits.weaponProf, 'weapon'),
                            toolProficiencies: toolKeys.length > 0
                                ? toolKeys.map((key: string) => traitLabel(key, 'tool'))
                                : traitLabels(traits.toolProf, 'tool'),
                        };
                    }

                    if (details.includes("abilities")) {
                        results.abilities = {};
                        for (const key of ['str', 'dex', 'con', 'int', 'wis', 'cha']) {
                            const ab = actor.system.abilities[key];
                            // dnd5e v3: ab.save is a number. dnd5e v4 and later: ab.save is { value, ... }
                            const saveVal = typeof ab.save === 'object' ? (ab.save as any)?.value ?? 0 : (ab.save ?? 0);
                            results.abilities[key] = {
                                value: ab.value,
                                mod: ab.mod,
                                save: saveVal,
                                proficient: ab.proficient,
                            };
                        }
                    }

                    if (details.includes("skills")) {
                        results.skills = {};
                        for (const [key, skill] of Object.entries(actor.system.skills as Record<string, any>)) {
                            results.skills[key] = {
                                ability: skill.ability,
                                total: skill.total,
                                mod: skill.mod,
                                value: skill.value,
                                passive: skill.passive,
                            };
                        }
                    }

                    if (details.includes("details")) {
                        const d = actor.system.details;
                        const raceItem = actor.items.find((i: any) => i.type === 'race');
                        const bgItem = actor.items.find((i: any) => i.type === 'background');
                        const classNames = actor.items
                            .filter((i: any) => i.type === 'class')
                            .map((i: any) => i.name)
                            .join('/');
                        results.details = {
                            race: raceItem?.name ?? '?',
                            background: bgItem?.name ?? '?',
                            class: classNames || '?',
                            alignment: d.alignment ?? '',
                            biography: d.biography?.value ?? '',
                            age: d.age ?? '',
                            height: d.height ?? '',
                            weight: d.weight ?? '',
                            eyes: d.eyes ?? '',
                            skin: d.skin ?? '',
                            hair: d.hair ?? '',
                            faith: d.faith ?? '',
                            gender: d.gender ?? '',
                            trait: (d as any).trait ?? '',
                            ideal: (d as any).ideal ?? '',
                            bond: (d as any).bond ?? '',
                            flaw: (d as any).flaw ?? '',
                            notes: typeof (d as any).notes === 'object' ? ((d as any).notes?.value ?? '') : ((d as any).notes ?? ''),
                            journal: (d as any).journal ?? '',
                            goals: (d as any).goals ?? '',
                        };
                    }

                    if (details.includes("conditions")) {
                        const statusIds: string[] = actor.statuses ? [...actor.statuses] : [];
                        results.conditions = statusIds.map((id: string) => {
                            const statusConfig = statusEffectList().find((s: any) => s.id === id);
                            return { id, name: statusConfig?.name ?? id };
                        });
                        const concEffect = actor.effects.find((e: any) =>
                            e.statuses?.has?.('concentrating') || e.statuses?.has?.('concentration')
                        );
                        results.concentration = concEffect
                            ? { active: true, name: concEffect.name }
                            : { active: false };
                    }

                    socketManager?.send({
                        type: "get-actor-details-result",
                        requestId: data.requestId,
                        data: results,
                    });

                } catch (error) {
                    ModuleLogger.error(`Error in get-actor-details:`, error);
                    socketManager?.send({
                        type: "get-actor-details-result",
                        requestId: data.requestId,
                        error: (error as Error).message,
                    });
                }
            }
        });

        router.addRoute({
            actionType: "modify-item-charges",
            handler: async (data, context) => {
                const socketManager = context?.socketManager;
                ModuleLogger.info(`Received modify-item-charges request:`, data);

                try {
                    const { user, shouldReturn } = resolveRequestUser(data, socketManager, "modify-item-charges-result");
                    if (shouldReturn) return;

                    const { actorUuid, itemUuid, itemName, amount } = data;
                    if (!actorUuid) throw new Error("actorUuid is required");
                    if (!itemUuid && !itemName) throw new Error("itemUuid or itemName is required");
                    if (typeof amount !== 'number') throw new Error("amount must be a number");

                    const actor: any = await actorFromUuid(actorUuid);

                    if (user) {
                        assertWritePermission(actor, user, "modify item charges on");
                    }

                    let item: any = null;
                    if (itemUuid) {
                        item = actor.items.get(itemUuid.split('.').pop());
                    } else if (itemName) {
                        item = actor.items.find((i: any) => i.name.toLowerCase() === itemName.toLowerCase());
                    }

                    if (!item) throw new Error(`Item not found on actor ${actor.name}`);

                    const uses = item.system.uses || {};
                    const currentSpent = uses.spent || 0;
                    const currentValue = uses.value ?? uses.max ?? 0;
                    const maxUses = uses.max || 0;

                    // A negative amount spends a charge: spent up, value down.
                    const newSpent = Math.max(0, Math.min(maxUses, currentSpent - amount));
                    const newValue = Math.max(0, Math.min(maxUses, currentValue + amount));

                    // Dotted paths only. Spreading item.system would write derived data
                    // back, e.g. freezing a formula-based uses.max into a number.
                    await item.update({
                        "system.uses.spent": newSpent,
                        "system.uses.value": newValue,
                    });

                    socketManager?.send({
                        type: "modify-item-charges-result",
                        requestId: data.requestId,
                        data: {
                            itemUuid: item.uuid,
                            oldCharges: currentValue,
                            newCharges: newValue,
                        },
                    });

                } catch (error) {
                    ModuleLogger.error(`Error in modify-item-charges:`, error);
                    socketManager?.send({
                        type: "modify-item-charges-result",
                        requestId: data.requestId,
                        error: (error as Error).message,
                    });
                }
            }
        });

        /**
         * dnd5e awaits AbilityTemplate#drawPreview(), which resolves only on a canvas
         * click, so a templated item (Fireball) would hang until the request timed out.
         * placeTemplate creates the document directly instead, after the use completes.
         * `create: false` also stops a summon, thus switch off only the template.
         * dnd5e writes to `create`, thus each use gets a new object.
         */
        const noTemplate = () => ({ create: { measuredTemplate: false } });

        /** Clears its timer, so a fast path leaves nothing armed. */
        const raceTimeout = (p: Promise<void>, ms: number): Promise<void> => {
            let timer: any;
            return Promise.race([p, new Promise<void>(r => { timer = setTimeout(r, ms); })])
                .finally(() => clearTimeout(timer));
        };

        const useAbilityHandler = async (data: any, context: any, abilityType: string | null, actionType: string) => {
            const socketManager = context?.socketManager;
            ModuleLogger.info(`Received ${actionType} request:`, data);

            try {
                const { user, shouldReturn } = resolveRequestUser(data, socketManager, `${actionType}-result`);
                if (shouldReturn) return;

                const { actorUuid, abilityUuid, abilityName, targetUuid, targetName, advantage, disadvantage, bonus } = data;
                if (!actorUuid) throw new Error("actorUuid is required");
                if (!abilityUuid && !abilityName) throw new Error("abilityUuid or abilityName is required");

                const actor: any = await actorFromUuid(actorUuid);

                if (user) {
                    assertWritePermission(actor, user, `use abilities on`);
                }

                let ability: any = null;
                if (abilityUuid) {
                    ability = await fromUuid(abilityUuid);
                    if (ability?.parent?.uuid !== actor.uuid) ability = null;
                } else if (abilityName) {
                    const allAbilities = actor.items;
                    ability = allAbilities.find((i: any) => {
                        const nameMatch = i.name.toLowerCase() === abilityName.toLowerCase();
                        if (!nameMatch) return false;

                        if (!abilityType) return true;

                        if (abilityType === 'item') {
                            return i.type !== 'feat' && i.type !== 'spell'
                                && i.type !== 'class' && i.type !== 'subclass' && i.type !== 'background';
                        }

                        if (abilityType === 'feat') {
                            return ['feat', 'class', 'subclass', 'background'].includes(i.type);
                        }

                        return i.type === abilityType;
                    });
                }

                if (!ability) throw new Error(`Ability not found on actor ${actor.name}`);

                let targetToken: any = null;
                if (targetUuid) {
                    const targetDoc: any = await fromUuid(targetUuid);
                    if (targetDoc?.documentName === "Token") {
                        targetToken = targetDoc;
                    } else if (targetDoc?.documentName === "Actor") {
                        const scene = game.scenes?.active;
                        const tokens = scene?.tokens?.filter((t: any) => t.actor?.id === targetDoc.id) ?? [];
                        if (tokens.length > 0) targetToken = tokens[0];
                    }
                }
                if (!targetToken && targetName) {
                    const scene = game.scenes?.active;
                    const nameLower = (targetName as string).toLowerCase();
                    targetToken = scene?.tokens?.find((t: any) =>
                        t.name?.toLowerCase() === nameLower ||
                        t.actor?.name?.toLowerCase() === nameLower
                    ) ?? null;
                }
                if (targetToken && canvas?.tokens) {
                    game.user?.targets.forEach((t: any) => t.setTarget(false, { releaseOthers: false }));
                    const tokenObj = canvas.tokens.get(targetToken.id);
                    if (tokenObj) tokenObj.setTarget(true, { releaseOthers: true });
                }

                // The Activities API arrived in dnd5e 4.0, which also ships on Foundry v12
                // (dnd5e 4.3.8, where midi-qol 12.x loads). Gate on the dnd5e version.
                const usesActivities = getDnd5eMajor() >= 4;
                const activities = usesActivities ? (ability.system as any)?.activities : null;
                const primaryActivity = activities?.size > 0 ? [...activities.values()][0] : null;

                const placeTemplate = data.placeTemplate
                    ? prepareTemplatePlacement(data, ability, primaryActivity, usesActivities, user)
                    : null;

                let capturedD20Roll: any = null;
                let capturedDamageRolls: any[] = [];

                if (usesActivities) {
                    const activity = primaryActivity;
                    const hasAttackRoll = activity && typeof activity.rollAttack === 'function';
                    // A check activity's use() never rolls the caster's d20 (dnd5e rolls it
                    // off the Actor only from the card's button), so roll it explicitly below.
                    const hasCheck = !hasAttackRoll && activity?.type === 'check'
                        && typeof actor.rollAbilityCheck === 'function';
                    const midiActive = !!(game as any).modules?.get?.('midi-qol')?.active;

                    // preRollD20TestV2 fires for every d20 of the used ability. Gate on config.subject
                    // (activity for an attack, actor for a check) or a concurrent use-* bonus appends twice.
                    const rollSubject = hasAttackRoll ? activity : actor;
                    const injectD20 = (config: any, dialog: any) => {
                        if (config.subject !== rollSubject) return;
                        dialog.configure = false;
                        if (advantage) config.advantage = true;
                        if (disadvantage) config.disadvantage = true;
                        if (bonus) for (const rc of config.rolls ?? []) rc.parts = [...(rc.parts ?? []), bonus];
                    };

                    // dnd5e 5.0 on Foundry v14 stringifies messageData.rolls in place: rollAttack throws, a
                    // check returns a string. postD20TestRollConfiguration still fires with live instances.
                    // dnd5e 5.1 and later give the message a copy of the rolls.
                    let stashedRoll: any = null;
                    const stashD20 = (rolls: any[], cfg: any) => {
                        if (cfg?.subject === rollSubject) stashedRoll = rolls?.[0] ?? null;
                    };

                    if (hasAttackRoll) {
                        let resolveAttack!: () => void;
                        let resolveDamage!: () => void;
                        const attackFired = new Promise<void>(r => { resolveAttack = r; });
                        const damageFired = new Promise<void>(r => { resolveDamage = r; });

                        // Each open use-* request and each manual roll of the GM fires these hooks.
                        // midi-qol rolls on a clone of the item, thus the same uuid counts too.
                        const isOwnRoll = (info: any) => info?.subject === activity
                            || (!!activity.uuid && info?.subject?.uuid === activity.uuid);
                        let attackSeen = false;
                        let damageSeen = false;

                        const attackHookId = Hooks.on('dnd5e.rollAttackV2', (rolls: any[], info: any) => {
                            if (attackSeen || !isOwnRoll(info)) return;
                            attackSeen = true;
                            ModuleLogger.info(`[attack] dnd5e.rollAttackV2 fired, rolls:`, rolls?.length, rolls?.[0]?.total);
                            if (rolls.length > 0) capturedD20Roll = rolls[0];
                            resolveAttack();
                        });
                        const damageHookId = Hooks.on('dnd5e.rollDamageV2', (rolls: any[], info: any) => {
                            if (damageSeen || !isOwnRoll(info)) return;
                            damageSeen = true;
                            ModuleLogger.info(`[attack] dnd5e.rollDamageV2 fired, rolls:`, rolls?.length, rolls);
                            capturedDamageRolls = rolls ?? [];
                            resolveDamage();
                        });
                        const d20HookId = Hooks.on('dnd5e.preRollD20TestV2', injectD20);
                        const stashHookId = Hooks.on('dnd5e.postD20TestRollConfiguration', stashD20);

                        try {
                            if (midiActive) {
                                // midi-qol reports pre-roll failures (range, no ammo) only as
                                // notifications. Capture them to report the reason.
                                const capturedWarnings: string[] = [];
                                const stopCapture = captureWarnings(capturedWarnings);

                                let useResult: any;
                                try {
                                    // autoRollDamage:"always" bypasses midi-qol's miss-check gate,
                                    // so damage rolls whatever the hit/miss or target state.
                                    const midiOptions: any = { fastForwardAttack: true, fastForwardDamage: true, autoRollDamage: "always" };
                                    if (advantage) midiOptions.advantage = true;
                                    if (disadvantage) midiOptions.disadvantage = true;
                                    useResult = await activity.use({ ...noTemplate(), midiOptions }, { configure: false }, {});
                                } finally {
                                    stopCapture();
                                }

                                if (!useResult) {
                                    // midi-qol returns false when a pre-roll check fails.
                                    throw new Error(capturedWarnings[0] ?? "Action could not be performed");
                                }

                                ModuleLogger.info(`[attack] midi-qol use() returned, waiting for attackFired...`);
                                await raceTimeout(attackFired, 8000);
                                ModuleLogger.info(`[attack] attackFired resolved, capturedD20Roll:`, capturedD20Roll?.total);

                                if (!capturedD20Roll) {
                                    throw new Error(capturedWarnings[0] ?? "Attack roll did not complete");
                                }

                                ModuleLogger.info(`[attack] waiting for damageFired...`);
                                await raceTimeout(damageFired, 6000);
                                ModuleLogger.info(`[attack] damageFired resolved, capturedDamageRolls:`, capturedDamageRolls.length);
                            } else {
                                // subsequentActions:false stops _triggerSubsequentActions from
                                // calling rollAttack too, which would double-roll.
                                const useResult = await activity.use({ ...noTemplate(), subsequentActions: false }, { configure: false }, {});
                                if (!useResult) throw new Error("Action could not be performed");

                                // dnd5e 5.0 on v14: rollAttack throws on post-message bookkeeping (see stashD20)
                                // after the roll and card are done. Treat that late failure as success.
                                try {
                                    await activity.rollAttack({}, { configure: false }, {});
                                } catch (err) {
                                    if (!(getFoundryVersionMajor() >= 14 && stashedRoll?._evaluated)) throw err;
                                    ModuleLogger.warn(`[attack] rollAttack threw an error after the roll completed (Foundry v14 rolls-array mutation). Falling back to the stashed roll`, err);
                                }
                                if (!capturedD20Roll && stashedRoll?._evaluated) capturedD20Roll = stashedRoll;
                            }
                        } finally {
                            Hooks.off('dnd5e.rollAttackV2', attackHookId);
                            Hooks.off('dnd5e.rollDamageV2', damageHookId);
                            Hooks.off('dnd5e.preRollD20TestV2', d20HookId);
                            Hooks.off('dnd5e.postD20TestRollConfiguration', stashHookId);
                        }
                    } else if (hasCheck) {
                        // use() only posts the card and its roll button, so roll the check d20 here.
                        // No rollCheckV2 hook, but dnd5e evaluates inside the promise: capture directly.
                        const check = (activity as any).check ?? {};
                        const associatedKey = (Array.from(check.associated ?? []) as string[])[0];
                        const message = { data: { speaker: (ChatMessage as any).getSpeaker({ actor }) } };
                        const d20HookId = Hooks.on('dnd5e.preRollD20TestV2', injectD20);
                        const stashHookId = Hooks.on('dnd5e.postD20TestRollConfiguration', stashD20);
                        try {
                            const useResult = await activity.use(noTemplate(), { configure: false }, {});
                            if (!useResult) throw new Error("Action could not be performed");
                            let rolls: any;
                            if (associatedKey && (CONFIG as any).DND5E?.skills?.[associatedKey]) {
                                rolls = await actor.rollSkill({ skill: associatedKey, ability: check.ability }, { configure: false }, message);
                            } else if (associatedKey && (CONFIG as any).DND5E?.tools?.[associatedKey]) {
                                rolls = await actor.rollToolCheck({ tool: associatedKey, ability: check.ability }, { configure: false }, message);
                            } else {
                                rolls = await actor.rollAbilityCheck({ ability: check.ability }, { configure: false }, message);
                            }
                            // dnd5e 5.0 on v14 already serialized the returned entries. Prefer the stash.
                            const first = rolls?.length ? rolls[0] : null;
                            capturedD20Roll = (first && typeof first === 'object') ? first
                                : (stashedRoll?._evaluated ? stashedRoll : null);
                        } finally {
                            Hooks.off('dnd5e.preRollD20TestV2', d20HookId);
                            Hooks.off('dnd5e.postD20TestRollConfiguration', stashHookId);
                        }
                    } else {
                        // Utility or no activity: no caster d20, so advantage/bonus have
                        // nothing to apply to.
                        await (activity ?? ability).use(noTemplate(), { configure: false }, {});
                    }
                } else {
                    // dnd5e 3.x: configure the attack through the v3 preRollAttack hook. A
                    // non-attack check gets no advantage: 3.x items name no caster check.
                    let attackHookId: number | null = null;
                    if (advantage || disadvantage || bonus) {
                        attackHookId = Hooks.on('dnd5e.preRollAttack', (_item: any, rollConfig: any) => {
                            rollConfig.fastForward = true;
                            if (advantage) rollConfig.advantage = true;
                            if (disadvantage) rollConfig.disadvantage = true;
                            if (bonus) rollConfig.parts = [...(rollConfig.parts ?? []), bonus];
                        });
                    }
                    try {
                        // dnd5e 3.x uses the flat createMeasuredTemplate key.
                        await ability.use({ createMeasuredTemplate: false }, { configure: false, configureDialog: false });
                    } finally {
                        if (attackHookId !== null) Hooks.off('dnd5e.preRollAttack', attackHookId);
                    }
                }

                const placedTemplates = placeTemplate ? await placeTemplate() : null;

                const rollPayload = capturedD20Roll ? {
                    total: capturedD20Roll.total,
                    formula: capturedD20Roll.formula,
                    ...rollDetail(capturedD20Roll),
                } : null;

                const damagePayload = capturedDamageRolls.length > 0
                    ? capturedDamageRolls.map((r: any) => ({
                        total: r.total,
                        formula: r.formula,
                        type: r.options?.type ?? r.options?.types?.[0] ?? null,
                        isCritical: r.isCritical ?? false,
                        dice: rollDetail(r).dice,
                    }))
                    : null;

                socketManager?.send({
                    type: `${actionType}-result`,
                    requestId: data.requestId,
                    data: {
                        uuid: actorUuid,
                        ability: ability.name,
                        ...(rollPayload ? { roll: rollPayload } : {}),
                        ...(damagePayload ? { damageRolls: damagePayload } : {}),
                        ...(placedTemplates ? { templates: placedTemplates } : {}),
                    },
                });

            } catch (error) {
                ModuleLogger.error(`Error in ${actionType}:`, error);
                socketManager?.send({
                    type: `${actionType}-result`,
                    requestId: data.requestId,
                    error: (error as Error).message,
                });
            }
        };

        router.addRoute({
            actionType: "use-ability",
            handler: (data, context) => useAbilityHandler(data, context, null, 'use-ability')
        });

        router.addRoute({
            actionType: "use-feature",
            handler: (data, context) => useAbilityHandler(data, context, 'feat', 'use-feature')
        });

        router.addRoute({
            actionType: "use-spell",
            handler: (data, context) => useAbilityHandler(data, context, 'spell', 'use-spell')
        });

        router.addRoute({
            actionType: "use-item",
            handler: (data, context) => useAbilityHandler(data, context, 'item', 'use-item')
        });

        router.addRoute({
            actionType: "modify-experience",
            handler: async (data, context) => {
                const socketManager = context?.socketManager;
                ModuleLogger.info(`Received modify-experience request:`, data);

                try {
                    const { user, shouldReturn } = resolveRequestUser(data, socketManager, "modify-experience-result");
                    if (shouldReturn) return;

                    const { actorUuid, selected, amount } = data;
                    if (!actorUuid && !selected) throw new Error("Either actorUuid or selected is required");
                    if (typeof amount !== 'number') throw new Error("amount must be a number");

                    let actor: any = null;
                    if (actorUuid) {
                        actor = await fromUuid(actorUuid);
                    } else if (selected) {
                        const selectedTokens = canvas.tokens?.controlled;
                        if (!selectedTokens || selectedTokens.length === 0) {
                            throw new Error("No token selected");
                        }
                        if (selectedTokens.length > 1) {
                            ModuleLogger.warn("More than one token is selected. This route uses the first one.");
                        }
                        actor = selectedTokens[0].actor;
                    }

                    if (!actor) throw new Error(`Actor not found`);

                    if (user) {
                        assertWritePermission(actor, user, "modify experience on");
                    }

                    const xp = actor.system.details?.xp;
                    if (!xp) throw new Error(`Actor '${actor.name}' does not have experience points (it can be an NPC, or the world uses milestone leveling)`);

                    const currentXp = xp.value;
                    const newXp = currentXp + amount;

                    await actor.update({ "system.details.xp.value": newXp });

                    socketManager?.send({
                        type: "modify-experience-result",
                        requestId: data.requestId,
                        data: {
                            actorUuid: actor.uuid,
                            oldXp: currentXp,
                            newXp: newXp,
                        },
                    });

                } catch (error) {
                    ModuleLogger.error(`Error in modify-experience:`, error);
                    socketManager?.send({
                        type: "modify-experience-result",
                        requestId: data.requestId,
                        error: (error as Error).message,
                    });
                }
            }
        });

        router.addRoute({
            actionType: "short-rest",
            handler: async (data, context) => {
                const socketManager = context?.socketManager;
                ModuleLogger.info(`Received short-rest request:`, data);

                try {
                    const { user, shouldReturn } = resolveRequestUser(data, socketManager, "short-rest-result");
                    if (shouldReturn) return;

                    const { actorUuid, selected, autoHD, autoHDThreshold } = data;
                    if (!actorUuid && !selected) throw new Error("Either actorUuid or selected is required");

                    let actor: any = null;
                    if (actorUuid) {
                        actor = await fromUuid(actorUuid);
                    } else if (selected) {
                        const selectedTokens = canvas.tokens?.controlled;
                        if (!selectedTokens || selectedTokens.length === 0) throw new Error("No token selected");
                        actor = selectedTokens[0].actor;
                    }

                    if (!actor) throw new Error("Actor not found");

                    if (user) {
                        assertWritePermission(actor, user, "do a short rest on");
                    }

                    const restOptions: any = { dialog: false, chat: true };
                    if (autoHD !== undefined) restOptions.autoHD = autoHD;
                    if (autoHDThreshold !== undefined) restOptions.autoHDThreshold = autoHDThreshold;

                    const result = await actor.shortRest(restOptions);

                    socketManager?.send({
                        type: "short-rest-result",
                        requestId: data.requestId,
                        data: {
                            actorUuid: actor.uuid,
                            result: result || { completed: true },
                        },
                    });

                } catch (error) {
                    ModuleLogger.error(`Error in short-rest:`, error);
                    socketManager?.send({
                        type: "short-rest-result",
                        requestId: data.requestId,
                        error: (error as Error).message,
                    });
                }
            }
        });

        router.addRoute({
            actionType: "long-rest",
            handler: async (data, context) => {
                const socketManager = context?.socketManager;
                ModuleLogger.info(`Received long-rest request:`, data);

                try {
                    const { user, shouldReturn } = resolveRequestUser(data, socketManager, "long-rest-result");
                    if (shouldReturn) return;

                    const { actorUuid, selected, newDay } = data;
                    if (!actorUuid && !selected) throw new Error("Either actorUuid or selected is required");

                    let actor: any = null;
                    if (actorUuid) {
                        actor = await fromUuid(actorUuid);
                    } else if (selected) {
                        const selectedTokens = canvas.tokens?.controlled;
                        if (!selectedTokens || selectedTokens.length === 0) throw new Error("No token selected");
                        actor = selectedTokens[0].actor;
                    }

                    if (!actor) throw new Error("Actor not found");

                    if (user) {
                        assertWritePermission(actor, user, "do a long rest on");
                    }

                    const restOptions: any = { dialog: false, chat: true };
                    if (newDay !== undefined) restOptions.newDay = newDay;
                    else restOptions.newDay = true;

                    const result = await actor.longRest(restOptions);

                    socketManager?.send({
                        type: "long-rest-result",
                        requestId: data.requestId,
                        data: {
                            actorUuid: actor.uuid,
                            result: result || { completed: true },
                        },
                    });

                } catch (error) {
                    ModuleLogger.error(`Error in long-rest:`, error);
                    socketManager?.send({
                        type: "long-rest-result",
                        requestId: data.requestId,
                        error: (error as Error).message,
                    });
                }
            }
        });

        router.addRoute({
            actionType: "skill-check",
            handler: async (data, context) => {
                const socketManager = context?.socketManager;
                ModuleLogger.info(`Received skill-check request:`, data);

                try {
                    const { user, shouldReturn } = resolveRequestUser(data, socketManager, "skill-check-result");
                    if (shouldReturn) return;

                    const { actorUuid, skill, advantage, disadvantage, bonus } = data;
                    // The chat card is the default. Only an explicit false skips it.
                    const createChatMessage = data.createChatMessage !== false;
                    if (!actorUuid) throw new Error("actorUuid is required");
                    if (!skill) throw new Error("skill is required");

                    const validSkills = ['acr', 'ani', 'arc', 'ath', 'dec', 'his', 'ins', 'itm', 'inv', 'med', 'nat', 'prc', 'prf', 'per', 'rel', 'slt', 'ste', 'sur'];
                    if (!validSkills.includes(skill)) {
                        throw new Error(`Invalid skill '${skill}'. Valid skills: ${validSkills.join(', ')}`);
                    }

                    const actor: any = await actorFromUuid(actorUuid);

                    if (user) assertWritePermission(actor, user, "roll for");

                    const roll: any = await rollActorD20(actor, "skill", skill, { advantage, disadvantage, bonus, createChatMessage });
                    assertRolled(roll, actor, "skill check");

                    socketManager?.send({
                        type: "skill-check-result",
                        requestId: data.requestId,
                        data: {
                            actorUuid: actor.uuid,
                            skill,
                            total: roll?.total,
                            formula: roll?.formula,
                            ...rollDetail(roll),
                            result: roll?.result,
                        },
                    });

                } catch (error) {
                    ModuleLogger.error(`Error in skill-check:`, error);
                    socketManager?.send({
                        type: "skill-check-result",
                        requestId: data.requestId,
                        error: (error as Error).message,
                    });
                }
            }
        });

        router.addRoute({
            actionType: "ability-save",
            handler: async (data, context) => {
                const socketManager = context?.socketManager;
                ModuleLogger.info(`Received ability-save request:`, data);

                try {
                    const { user, shouldReturn } = resolveRequestUser(data, socketManager, "ability-save-result");
                    if (shouldReturn) return;

                    const { actorUuid, ability, advantage, disadvantage, bonus } = data;
                    // The chat card is the default. Only an explicit false skips it.
                    const createChatMessage = data.createChatMessage !== false;
                    if (!actorUuid) throw new Error("actorUuid is required");
                    if (!ability) throw new Error("ability is required");

                    const validAbilities = ['str', 'dex', 'con', 'int', 'wis', 'cha'];
                    if (!validAbilities.includes(ability)) {
                        throw new Error(`Invalid ability '${ability}'. Valid abilities: ${validAbilities.join(', ')}`);
                    }

                    const actor: any = await actorFromUuid(actorUuid);

                    if (user) assertWritePermission(actor, user, "roll for");

                    const roll: any = await rollActorD20(actor, "save", ability, { advantage, disadvantage, bonus, createChatMessage });
                    assertRolled(roll, actor, "saving throw");

                    socketManager?.send({
                        type: "ability-save-result",
                        requestId: data.requestId,
                        data: {
                            actorUuid: actor.uuid,
                            ability,
                            total: roll?.total,
                            formula: roll?.formula,
                            ...rollDetail(roll),
                            result: roll?.result,
                        },
                    });

                } catch (error) {
                    ModuleLogger.error(`Error in ability-save:`, error);
                    socketManager?.send({
                        type: "ability-save-result",
                        requestId: data.requestId,
                        error: (error as Error).message,
                    });
                }
            }
        });

        router.addRoute({
            actionType: "ability-check",
            handler: async (data, context) => {
                const socketManager = context?.socketManager;
                ModuleLogger.info(`Received ability-check request:`, data);

                try {
                    const { user, shouldReturn } = resolveRequestUser(data, socketManager, "ability-check-result");
                    if (shouldReturn) return;

                    const { actorUuid, ability, advantage, disadvantage, bonus } = data;
                    // The chat card is the default. Only an explicit false skips it.
                    const createChatMessage = data.createChatMessage !== false;
                    if (!actorUuid) throw new Error("actorUuid is required");
                    if (!ability) throw new Error("ability is required");

                    const validAbilities = ['str', 'dex', 'con', 'int', 'wis', 'cha'];
                    if (!validAbilities.includes(ability)) {
                        throw new Error(`Invalid ability '${ability}'. Valid abilities: ${validAbilities.join(', ')}`);
                    }

                    const actor: any = await actorFromUuid(actorUuid);

                    if (user) assertWritePermission(actor, user, "roll for");

                    const roll: any = await rollActorD20(actor, "check", ability, { advantage, disadvantage, bonus, createChatMessage });
                    assertRolled(roll, actor, "ability check");

                    socketManager?.send({
                        type: "ability-check-result",
                        requestId: data.requestId,
                        data: {
                            actorUuid: actor.uuid,
                            ability,
                            total: roll?.total,
                            formula: roll?.formula,
                            ...rollDetail(roll),
                            result: roll?.result,
                        },
                    });

                } catch (error) {
                    ModuleLogger.error(`Error in ability-check:`, error);
                    socketManager?.send({
                        type: "ability-check-result",
                        requestId: data.requestId,
                        error: (error as Error).message,
                    });
                }
            }
        });

        router.addRoute({
            actionType: "death-save",
            handler: async (data, context) => {
                const socketManager = context?.socketManager;
                ModuleLogger.info(`Received death-save request:`, data);

                try {
                    const { user, shouldReturn } = resolveRequestUser(data, socketManager, "death-save-result");
                    if (shouldReturn) return;

                    const { actorUuid, advantage } = data;
                    // The chat card is the default. Only an explicit false skips it.
                    const createChatMessage = data.createChatMessage !== false;
                    if (!actorUuid) throw new Error("actorUuid is required");

                    const actor: any = await actorFromUuid(actorUuid);

                    if (user) {
                        assertWritePermission(actor, user, "roll death saves for");
                    }

                    const roll: any = await rollActorD20(actor, "death", null, { advantage, createChatMessage });

                    // dnd5e rolls no death save above 0 HP and returns nothing.
                    if (typeof roll?.total !== "number") {
                        const hp = Number(actor.system?.attributes?.hp?.value ?? 0);
                        if (hp > 0) throw new Error(`${actor.name} has more than 0 HP, so it makes no death save`);
                        const death = actor.system?.attributes?.death ?? {};
                        if (death.success >= 3 || death.failure >= 3) {
                            throw new Error(`${actor.name} has 3 death save successes or failures, so it makes no death save`);
                        }
                    }
                    assertRolled(roll, actor, "death save");

                    const deathSaves = actor.system?.attributes?.death || {};

                    socketManager?.send({
                        type: "death-save-result",
                        requestId: data.requestId,
                        data: {
                            actorUuid: actor.uuid,
                            total: roll?.total,
                            formula: roll?.formula,
                            ...rollDetail(roll),
                            result: roll?.result,
                            deathSaves: {
                                success: deathSaves.success || 0,
                                failure: deathSaves.failure || 0,
                            },
                        },
                    });

                } catch (error) {
                    ModuleLogger.error(`Error in death-save:`, error);
                    socketManager?.send({
                        type: "death-save-result",
                        requestId: data.requestId,
                        error: (error as Error).message,
                    });
                }
            }
        });

        const resolveActor = async (data: any): Promise<any> => {
            const { actorUuid, actorName } = data;
            if (!actorUuid && !actorName) throw new Error("actorUuid or actorName is required");

            let actor: any = null;
            if (actorUuid) {
                actor = await fromUuid(actorUuid);
            } else if (actorName) {
                actor = game.actors?.find((a: any) => a.name.toLowerCase() === actorName.toLowerCase());
            }
            if (!actor) throw new Error(`Actor not found: ${actorUuid || actorName}`);
            if (actor.actor) actor = actor.actor;
            return actor;
        };

        const resolveItem = (actor: any, data: any): any => {
            const { itemUuid, itemName } = data;
            if (!itemUuid && !itemName) throw new Error("itemUuid or itemName is required");

            let item: any = null;
            if (itemUuid) {
                item = actor.items.get(itemUuid.split('.').pop());
                if (!item) item = actor.items.find((i: any) => i.uuid === itemUuid);
            } else if (itemName) {
                item = actor.items.find((i: any) => i.name.toLowerCase() === itemName.toLowerCase());
            }
            if (!item) throw new Error(`Item not found on actor ${actor.name}: ${itemUuid || itemName}`);
            return item;
        };

        router.addRoute({
            actionType: "get-concentration",
            handler: async (data, context) => {
                const socketManager = context?.socketManager;
                ModuleLogger.info(`Received get-concentration request:`, data);

                try {
                    const { user, shouldReturn } = resolveRequestUser(data, socketManager, "get-concentration-result");
                    if (shouldReturn) return;

                    const actor = await resolveActor(data);

                    if (user) {
                        const serialized = serializeWithPermission(actor, user);
                        if (!serialized) throw new Error(`Actor not found: ${data.actorUuid || data.actorName}`);
                    }

                    const concentrationEffect = actor.effects?.find((e: any) =>
                        e.statuses?.has("concentrating") || e.statuses?.has("concentration")
                    );

                    let spellName: string | null = null;
                    if (concentrationEffect?.origin) {
                        try {
                            const originItem: any = await fromUuid(concentrationEffect.origin);
                            spellName = originItem?.name || null;
                        } catch { /* the origin can fail to resolve */ }
                    }

                    socketManager?.send({
                        type: "get-concentration-result",
                        requestId: data.requestId,
                        data: {
                            actorUuid: actor.uuid,
                            isConcentrating: !!concentrationEffect,
                            effect: concentrationEffect ? {
                                id: concentrationEffect.id,
                                uuid: concentrationEffect.uuid,
                                name: concentrationEffect.name || concentrationEffect.label,
                                icon: concentrationEffect.icon || concentrationEffect.img,
                                statuses: Array.from(concentrationEffect.statuses || []),
                                origin: concentrationEffect.origin,
                            } : null,
                            spell: spellName,
                        },
                    });
                } catch (error) {
                    ModuleLogger.error(`Error in get-concentration:`, error);
                    socketManager?.send({
                        type: "get-concentration-result",
                        requestId: data.requestId,
                        error: (error as Error).message,
                    });
                }
            }
        });

        router.addRoute({
            actionType: "break-concentration",
            handler: async (data, context) => {
                const socketManager = context?.socketManager;
                ModuleLogger.info(`Received break-concentration request:`, data);

                try {
                    const { user, shouldReturn } = resolveRequestUser(data, socketManager, "break-concentration-result");
                    if (shouldReturn) return;

                    const actor = await resolveActor(data);
                    if (user) assertWritePermission(actor, user, "break concentration on");

                    const concentrationEffect = actor.effects?.find((e: any) =>
                        e.statuses?.has("concentrating") || e.statuses?.has("concentration")
                    );

                    if (!concentrationEffect) {
                        throw new Error(`Actor '${actor.name}' is not concentrating`);
                    }

                    await actor.deleteEmbeddedDocuments("ActiveEffect", [concentrationEffect.id]);

                    socketManager?.send({
                        type: "break-concentration-result",
                        requestId: data.requestId,
                        data: {
                            actorUuid: actor.uuid,
                            broken: true,
                            removedEffectId: concentrationEffect.id,
                        },
                    });
                } catch (error) {
                    ModuleLogger.error(`Error in break-concentration:`, error);
                    socketManager?.send({
                        type: "break-concentration-result",
                        requestId: data.requestId,
                        error: (error as Error).message,
                    });
                }
            }
        });

        router.addRoute({
            actionType: "concentration-save",
            handler: async (data, context) => {
                const socketManager = context?.socketManager;
                ModuleLogger.info(`Received concentration-save request:`, data);

                try {
                    const { user, shouldReturn } = resolveRequestUser(data, socketManager, "concentration-save-result");
                    if (shouldReturn) return;

                    const actor = await resolveActor(data);
                    if (user) assertWritePermission(actor, user, "roll concentration saves for");

                    const concentrationEffect = actor.effects?.find((e: any) =>
                        e.statuses?.has("concentrating") || e.statuses?.has("concentration")
                    );

                    if (!concentrationEffect) {
                        throw new Error(`Actor '${actor.name}' is not concentrating`);
                    }

                    const { damage, advantage, disadvantage, bonus } = data;
                    // The chat card is the default. Only an explicit false skips it.
                    const createChatMessage = data.createChatMessage !== false;
                    if (typeof damage !== 'number') throw new Error("damage must be a number");

                    const dc = Math.max(10, Math.floor(damage / 2));

                    const roll: any = await rollActorD20(actor, "save", "con", { advantage, disadvantage, bonus, createChatMessage });
                    // Before the delete: a save that was not rolled is not a failed save.
                    assertRolled(roll, actor, "concentration save");

                    const maintained = roll.total >= dc;

                    if (!maintained) {
                        await actor.deleteEmbeddedDocuments("ActiveEffect", [concentrationEffect.id]);
                    }

                    socketManager?.send({
                        type: "concentration-save-result",
                        requestId: data.requestId,
                        data: {
                            actorUuid: actor.uuid,
                            dc,
                            total: roll?.total,
                            formula: roll?.formula,
                            ...rollDetail(roll),
                            result: roll?.result,
                            maintained,
                        },
                    });
                } catch (error) {
                    ModuleLogger.error(`Error in concentration-save:`, error);
                    socketManager?.send({
                        type: "concentration-save-result",
                        requestId: data.requestId,
                        error: (error as Error).message,
                    });
                }
            }
        });

        router.addRoute({
            actionType: "equip-item",
            handler: async (data, context) => {
                const socketManager = context?.socketManager;
                ModuleLogger.info(`Received equip-item request:`, data);

                try {
                    const { user, shouldReturn } = resolveRequestUser(data, socketManager, "equip-item-result");
                    if (shouldReturn) return;

                    const actor = await resolveActor(data);
                    if (user) assertWritePermission(actor, user, "modify items on");

                    const item = resolveItem(actor, data);
                    const equipped = data.equipped;
                    if (typeof equipped !== 'boolean') throw new Error("equipped must be a boolean");

                    await item.update({ "system.equipped": equipped });

                    socketManager?.send({
                        type: "equip-item-result",
                        requestId: data.requestId,
                        data: {
                            actorUuid: actor.uuid,
                            itemUuid: item.uuid,
                            itemName: item.name,
                            equipped,
                        },
                    });
                } catch (error) {
                    ModuleLogger.error(`Error in equip-item:`, error);
                    socketManager?.send({
                        type: "equip-item-result",
                        requestId: data.requestId,
                        error: (error as Error).message,
                    });
                }
            }
        });

        router.addRoute({
            actionType: "attune-item",
            handler: async (data, context) => {
                const socketManager = context?.socketManager;
                ModuleLogger.info(`Received attune-item request:`, data);

                try {
                    const { user, shouldReturn } = resolveRequestUser(data, socketManager, "attune-item-result");
                    if (shouldReturn) return;

                    const actor = await resolveActor(data);
                    if (user) assertWritePermission(actor, user, "modify items on");

                    const item = resolveItem(actor, data);
                    const attuned = data.attuned;
                    if (typeof attuned !== 'boolean') throw new Error("attuned must be a boolean");

                    // dnd5e 3.2 and later have a boolean `attuned` on each Foundry version.
                    if (item.system && "attuned" in item.system) {
                        await item.update({ "system.attuned": attuned });
                    } else {
                        const currentReq = item.system.attunement || 0;
                        if (attuned) {
                            await item.update({ "system.attunement": 2 });
                        } else {
                            await item.update({ "system.attunement": currentReq === 2 ? 1 : currentReq });
                        }
                    }

                    socketManager?.send({
                        type: "attune-item-result",
                        requestId: data.requestId,
                        data: {
                            actorUuid: actor.uuid,
                            itemUuid: item.uuid,
                            itemName: item.name,
                            attuned,
                        },
                    });
                } catch (error) {
                    ModuleLogger.error(`Error in attune-item:`, error);
                    socketManager?.send({
                        type: "attune-item-result",
                        requestId: data.requestId,
                        error: (error as Error).message,
                    });
                }
            }
        });

        router.addRoute({
            actionType: "transfer-currency",
            handler: async (data, context) => {
                const socketManager = context?.socketManager;
                ModuleLogger.info(`Received transfer-currency request:`, data);

                try {
                    const { user, shouldReturn } = resolveRequestUser(data, socketManager, "transfer-currency-result");
                    if (shouldReturn) return;

                    const { sourceActorUuid, sourceActorName, targetActorUuid, targetActorName, currency } = data;
                    if (!sourceActorUuid && !sourceActorName) throw new Error("sourceActorUuid or sourceActorName is required");
                    if (!targetActorUuid && !targetActorName) throw new Error("targetActorUuid or targetActorName is required");
                    if (!currency || typeof currency !== 'object') throw new Error("currency object is required");

                    const sourceActor = await resolveActor({ actorUuid: sourceActorUuid, actorName: sourceActorName });
                    const targetActor = await resolveActor({ actorUuid: targetActorUuid, actorName: targetActorName });

                    if (user) {
                        assertWritePermission(sourceActor, user, "transfer currency from");
                        assertWritePermission(targetActor, user, "transfer currency to");
                    }

                    const denominations = ['pp', 'gp', 'ep', 'sp', 'cp'];
                    const sourceCurrency = sourceActor.system.currency || {};
                    const targetCurrency = targetActor.system.currency || {};

                    for (const denom of denominations) {
                        const amount = currency[denom];
                        if (amount && typeof amount === 'number' && amount > 0) {
                            if ((sourceCurrency[denom] || 0) < amount) {
                                throw new Error(`Insufficient ${denom}: ${sourceActor.name} has ${sourceCurrency[denom] || 0}, needs ${amount}`);
                            }
                        }
                    }

                    const sourceUpdate: any = {};
                    const targetUpdate: any = {};
                    for (const denom of denominations) {
                        const amount = currency[denom];
                        if (amount && typeof amount === 'number' && amount > 0) {
                            sourceUpdate[`system.currency.${denom}`] = (sourceCurrency[denom] || 0) - amount;
                            targetUpdate[`system.currency.${denom}`] = (targetCurrency[denom] || 0) + amount;
                        }
                    }

                    await sourceActor.update(sourceUpdate);
                    await targetActor.update(targetUpdate);

                    socketManager?.send({
                        type: "transfer-currency-result",
                        requestId: data.requestId,
                        data: {
                            sourceActorUuid: sourceActor.uuid,
                            targetActorUuid: targetActor.uuid,
                            transferred: currency,
                            sourceBalance: sourceActor.system.currency,
                            targetBalance: targetActor.system.currency,
                        },
                    });
                } catch (error) {
                    ModuleLogger.error(`Error in transfer-currency:`, error);
                    socketManager?.send({
                        type: "transfer-currency-result",
                        requestId: data.requestId,
                        error: (error as Error).message,
                    });
                }
            }
        });

        router.addRoute({
            actionType: "modify-currency",
            handler: async (data: any, context: any) => {
                const socketManager = context?.socketManager;
                ModuleLogger.info(`Received modify-currency request:`, data);
                try {
                    const { user, shouldReturn } = resolveRequestUser(data, socketManager, "modify-currency-result");
                    if (shouldReturn) return;

                    const actorUuid = data.uuid || data.actorUuid;
                    const currency: string = data.currency;
                    const amount: number = data.amount;

                    if (!actorUuid || !currency || amount === undefined) {
                        socketManager?.send({ type: "modify-currency-result", requestId: data.requestId, error: "Missing required params: uuid, currency, amount" });
                        return;
                    }

                    const actor = await fromUuid(actorUuid);
                    if (!actor || !("system" in actor)) {
                        socketManager?.send({ type: "modify-currency-result", requestId: data.requestId, error: `Actor not found: ${actorUuid}` });
                        return;
                    }

                    if (user) {
                        assertWritePermission(actor, user, "modify currency on");
                    }

                    const currentAmount: number = (actor as any).system?.currency?.[currency] || 0;
                    const newAmount = Math.max(0, currentAmount + amount);
                    await (actor as any).update({ [`system.currency.${currency}`]: newAmount });

                    socketManager?.send({
                        type: "modify-currency-result",
                        requestId: data.requestId,
                        data: { currency, previous: currentAmount, current: newAmount, delta: amount },
                    });
                } catch (error) {
                    ModuleLogger.error(`Error in modify-currency:`, error);
                    socketManager?.send({ type: "modify-currency-result", requestId: data.requestId, error: (error as Error).message });
                }
            }
        });

        router.addRoute({
            actionType: "prepare-spell",
            handler: async (data: any, context: any) => {
                const socketManager = context?.socketManager;
                ModuleLogger.info(`Received prepare-spell request:`, data);
                try {
                    const { user, shouldReturn } = resolveRequestUser(data, socketManager, "prepare-spell-result");
                    if (shouldReturn) return;

                    const actorUuid = data.uuid || data.actorUuid;
                    const spellName: string = data.spellName || data.name;
                    const prepared: boolean = data.prepared;

                    if (!actorUuid || !spellName || prepared === undefined) {
                        socketManager?.send({ type: "prepare-spell-result", requestId: data.requestId, error: "Missing required params: uuid, spellName, prepared" });
                        return;
                    }

                    const actor = await fromUuid(actorUuid);
                    if (!actor || !("items" in actor)) {
                        socketManager?.send({ type: "prepare-spell-result", requestId: data.requestId, error: `Actor not found: ${actorUuid}` });
                        return;
                    }

                    if (user) {
                        assertWritePermission(actor, user, "prepare spells on");
                    }

                    const spell = (actor as any).items.find((i: any) =>
                        i.type === "spell" && i.name.toLowerCase() === spellName.toLowerCase()
                    );
                    if (!spell) {
                        socketManager?.send({ type: "prepare-spell-result", requestId: data.requestId, error: `Spell not found: ${spellName}` });
                        return;
                    }

                    await spell.update({ "system.preparation.prepared": prepared });

                    socketManager?.send({
                        type: "prepare-spell-result",
                        requestId: data.requestId,
                        data: { spellName: spell.name, prepared, uuid: spell.uuid },
                    });
                } catch (error) {
                    ModuleLogger.error(`Error in prepare-spell:`, error);
                    socketManager?.send({ type: "prepare-spell-result", requestId: data.requestId, error: (error as Error).message });
                }
            }
        });

    }
});
