// When a request supplies a userId, these helpers confine the operation to what
// that Foundry user may see and do.
import { deepSerializeEntity } from "./serialization";
import { moduleId, SETTINGS } from "../constants";
import { jsonDeepEqual } from "./jsonPatch";

/** Accepts an id or a name (case-insensitive). */
export function resolveUser(userId: string): User | null {
    if (!userId) return null;

    const byId = game.users?.get(userId);
    if (byId) return byId;

    const byName = game.users?.find(u => u.name?.toLowerCase() === userId.toLowerCase());
    return byName || null;
}

export function hasPermission(document: any, user: User, level: "LIMITED" | "OBSERVER" | "OWNER"): boolean {
    if (!document || !user) return false;

    // Numeric levels match both DOCUMENT_PERMISSION_LEVELS (types) and
    // DOCUMENT_OWNERSHIP_LEVELS (runtime, v12+).
    const permLevel = level === "LIMITED" ? 1
        : level === "OBSERVER" ? 2
        : 3; // OWNER

    try {
        return document.testUserPermission(user, permLevel);
    } catch {
        return false;
    }
}

/** The payload for a user with only LIMITED permission. */
export function toLimitedData(document: any): object {
    return {
        uuid: document.uuid,
        name: document.name,
        type: document.documentName || document.type,
        img: document.img || null
    };
}

/** OBSERVER and up get full data, LIMITED gets identification fields, NONE gets null. */
export function serializeWithPermission(document: any, user: User): object | null {
    if (!document || !user) return null;

    if (hasPermission(document, user, "OBSERVER")) {
        return deepSerializeEntity(document);
    }

    if (hasPermission(document, user, "LIMITED")) {
        return toLimitedData(document);
    }

    return null;
}

export function filterByPermission(documents: any[], user: User): object[] {
    const results: object[] = [];
    for (const doc of documents) {
        const serialized = serializeWithPermission(doc, user);
        if (serialized) {
            results.push(serialized);
        }
    }
    return results;
}

/**
 * Foundry's rule is `Combatant#isOwner = game.user.isGM || actor.isOwner`.
 * A combatant with no actor thus goes to the GMs only.
 */
function ownsCombatant(combatant: any, user: any): boolean {
    if (!user) return false;
    if (user.isGM) return true;
    const actor = combatant?.actor ?? null;
    return actor ? hasPermission(actor, user, "OWNER") : false;
}

/**
 * The user IDs that a hidden combatant may go to.
 *
 * The relay sends the combat events to many subscribers, thus it must decide
 * visibility for each one. It cannot call the Foundry API, so the module sends
 * this list with the event. This is the same shape as the whisper list of a
 * chat message.
 */
export function combatantOwnerIds(combatant: any): string[] {
    const users: any[] = (game.users as any)?.contents ?? [];
    const ids: string[] = [];
    for (const user of users) {
        if (user?.id && ownsCombatant(combatant, user)) ids.push(user.id);
    }
    return ids;
}

/**
 * The hit points of a combatant as `{value, max}`, or null. A user who cannot observe the
 * actor gets null, so a player does not read the HP of a monster. A null user is the GM.
 */
export function combatantHp(combatant: any, user: any): { value: number; max: number } | null {
    const actor = combatant?.actor;
    const hp = actor?.system?.attributes?.hp;
    if (!hp || typeof hp.max !== "number" || hp.max <= 0) return null;
    if (user && !user.isGM && !hasPermission(actor, user, "OBSERVER")) return null;
    return { value: Number(hp.value) || 0, max: hp.max };
}

/** True when a user who is not a GM owns the combatant. */
export function playerOwnsCombatant(combatant: any): boolean {
    const users: any[] = (game.users as any)?.contents ?? [];
    return users.some((user: any) => !user?.isGM && ownsCombatant(combatant, user));
}

/**
 * Foundry's full rule is `Combatant#visible = hidden ? isOwner : token.visible`.
 * The `token.visible` half is the live vision of one browser, thus no API can
 * give it. This function uses the owner half only, on GET /encounters and on the
 * combat event stream.
 */
export function canUserSeeCombatant(combatant: any, user: any): boolean {
    if (!user) return true;
    if (!combatant?.hidden) return true;
    return ownsCombatant(combatant, user);
}

/**
 * The Foundry note rule: LIMITED on the linked page, else on the linked entry. A
 * note with no link is visible. The token vision half of `Note#isVisible` is the
 * live canvas of one browser, thus this test leaves it out.
 */
export function canUserSeeNote(note: any, user: User | null): boolean {
    if (!user || user.isGM) return true;
    const linked = note?.page ?? note?.entry;
    return linked ? hasPermission(linked, user, "LIMITED") : true;
}

/**
 * Classes whose fields carry privilege (User holds role and password, Setting holds
 * this module's own safety controls), mapped to the scope a request with no userId
 * needs to write one (null = GM rule only).
 *
 * Ownership is not enough here: Foundry gives a player OWNER on their own User, and
 * this code runs in a GM browser, thus Foundry imposes no player restriction.
 */
const PRIVILEGED_DOCUMENTS: Record<string, string | null> = {
    User: "user:write",
    Setting: "world:control"
};

/** Works on an instance or on the class itself. */
function documentClassOf(document: any): string | undefined {
    return document?.documentName ?? document?.constructor?.documentName;
}

/** Whether a write to this document can change privilege. */
export function isPrivilegedDocument(document: any): boolean {
    const name = documentClassOf(document);
    return name !== undefined && Object.prototype.hasOwnProperty.call(PRIVILEGED_DOCUMENTS, name);
}

/** The scope an unclaimed (no `userId`) request needs to write this document. */
export function privilegedWriteScope(document: any): string | null {
    const name = documentClassOf(document);
    if (name === undefined) return null;
    return PRIVILEGED_DOCUMENTS[name] ?? null;
}

/** The name of a document for an error text. A user with no LIMITED permission gets the uuid only. */
export function nameForUser(document: any, user: User): string {
    const name = hasPermission(document, user, "LIMITED") ? document.name : undefined;
    return name || document.uuid || "unknown";
}

/** The Foundry action of a write, with the data of the write, for `Document#canUserModify`. */
export interface ModifyRule {
    action: "update" | "delete";
    data?: unknown;
}

/** Foundry v14 reads an object with this key as an operator on its `value`. */
const OPERATOR_KEY = "__$OPERATOR$__";

/** Foundry reads `a.b` as a nested path, and `-=` and `==` as delete and replace prefixes. */
function keySegments(key: string): string[] {
    return key.split(".").map(s => (s.startsWith("-=") || s.startsWith("==") ? s.slice(2) : s));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

const hasOwn = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);

/**
 * The write data as a Foundry rule must read it: dotted keys are nested, a `-=` or
 * `==` prefix is removed, and a v14 operator object gives its value. It throws
 * when two keys name the same field, because the rule would then read only one.
 */
function readWriteData(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(readWriteData);
    if (!isRecord(value)) return value;
    if (hasOwn(value, OPERATOR_KEY)) return readWriteData(value.value);
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
        const segments = keySegments(key);
        if (segments.includes("__proto__")) throw new Error(`The key '${key}' is not a field`);
        const last = segments.pop() as string;
        let node = result;
        for (const segment of segments) {
            if (!hasOwn(node, segment)) node[segment] = {};
            const next = node[segment];
            if (!isRecord(next)) throw new Error(`Two keys name the field '${segment}'`);
            node = next;
        }
        if (hasOwn(node, last)) throw new Error(`Two keys name the field '${last}'`);
        node[last] = readWriteData(child);
    }
    return result;
}

/** The answer of `Document#canUserModify`, or null when the document has no such method. */
function foundryAllowsModify(document: any, user: User, rule: ModifyRule): boolean | null {
    if (typeof document?.canUserModify !== "function") return null;
    // Data that has no sure reading is not a permission fault, thus its error goes to the caller.
    const data = readWriteData(rule.data ?? {});
    try {
        return document.canUserModify(user, rule.action, data) === true;
    } catch {
        return false;
    }
}

/** A Gamemaster (role 4). Foundry limits an Assistant GM (role 3), and `isGM` is true for the two. */
function isFullGM(user: any): boolean {
    return user?.isGM === true && !(user.role < 4);
}

/**
 * Requires GM for a privileged document class. With `modify`, each user below the
 * Gamemaster role needs the Foundry rule `canUserModify`, because this code writes
 * as the GM and Foundry then applies no rule. Without it, or without the method,
 * the rule is OWNER.
 */
export function assertWritePermission(document: any, user: User, operation: string, modify?: ModifyRule): void {
    if (isPrivilegedDocument(document) && !user?.isGM) {
        throw new Error(
            `User '${user?.name}' must be a GM to ${operation} ${documentClassOf(document)} documents`
        );
    }
    const foundryRule = modify && !isFullGM(user) ? foundryAllowsModify(document, user, modify) : null;
    if (!(foundryRule ?? hasPermission(document, user, "OWNER"))) {
        throw new Error(`User '${user.name}' does not have permission to ${operation} '${nameForUser(document, user)}'`);
    }
}

/**
 * The Foundry create rule for a User, for a claimed user below the Gamemaster
 * role. A draft document reads the data as this Foundry version reads it.
 */
export function assertUserCreateAllowed(DocumentClass: any, createData: unknown, user: User): void {
    if (isFullGM(user)) return;
    let allowed: boolean;
    try {
        const draftData = JSON.parse(JSON.stringify(createData ?? {}));
        allowed = new DocumentClass(draftData).canUserModify(user, "create", draftData) === true;
    } catch (error) {
        throw new Error(`Foundry cannot check if '${user.name}' can create this User: ${(error as Error)?.message ?? error}`);
    }
    if (!allowed) {
        throw new Error(`User '${user.name}' does not have permission to create this User`);
    }
}

/**
 * Fails closed: only an explicit list grants a scope. Every relay path stamps
 * `_scopes`, thus an absent list means the request did not arrive through one.
 */
export function lacksScope(scopes: string[] | undefined, required: string): boolean {
    if (!Array.isArray(scopes)) return true;
    return !scopes.includes(required);
}

/** Every document-writing endpoint names one of these. */
export type WriteOperation = "create" | "update" | "delete" | "patch" | "increase" | "decrease";

const WRITE_OPERATIONS: Record<WriteOperation, { scopeVerb: string; macroVerb: string; macroNoun: string }> = {
    create: { scopeVerb: "create", macroVerb: "create", macroNoun: "creation" },
    update: { scopeVerb: "update", macroVerb: "update", macroNoun: "editing" },
    delete: { scopeVerb: "delete", macroVerb: "delete", macroNoun: "deletion" },
    patch: { scopeVerb: "patch", macroVerb: "update", macroNoun: "editing" },
    increase: { scopeVerb: "increase an attribute on", macroVerb: "update", macroNoun: "editing" },
    decrease: { scopeVerb: "decrease an attribute on", macroVerb: "update", macroNoun: "editing" }
};

/** The names of the write operations, for the check of a route declaration. */
export const WRITE_OPERATION_NAMES = Object.keys(WRITE_OPERATIONS);

/** A rule for code: a GM setting, with its name on the settings page, and a relay scope. */
interface CodeRule { setting: string; settingName: string; scope: string }

/** The rule for a write that stores code. */
const MACRO_WRITE_RULE: CodeRule = {
    setting: SETTINGS.ALLOW_MACRO_WRITE, settingName: "Allow Macro Creation/Editing", scope: "macro:write"
};

/** The rule of the `macro-execute` action. */
const MACRO_EXECUTE_RULE: CodeRule = {
    setting: SETTINGS.ALLOW_MACRO_EXECUTE, settingName: "Allow Macro Execution", scope: "macro:execute"
};

function assertCodeRule(rule: CodeRule, scopes: string[] | undefined, disabledSubject: string, scopeAction: string): void {
    if (!game.settings.get(moduleId, rule.setting)) {
        throw new Error(
            `${disabledSubject} is disabled in the REST API module settings. ` +
            `A GM must turn on '${rule.settingName}'.`
        );
    }
    if (lacksScope(scopes, rule.scope)) {
        throw new Error(`${rule.scope} scope is required to ${scopeAction}`);
    }
}

/**
 * The one scope gate for a document write. Every write endpoint calls it, with or
 * without a claimed userId. A key that claims no user must not skip the rule.
 * `document` is an instance, or `{ documentName }` before a create.
 */
export function assertDocumentWriteAllowed(
    document: any,
    data: { _scopes?: string[] },
    operation: WriteOperation
): void {
    const words = WRITE_OPERATIONS[operation];
    const documentName = documentClassOf(document);

    if (documentName === "Macro") {
        assertCodeRule(MACRO_WRITE_RULE, data?._scopes, `Macro ${words.macroNoun}`, `${words.macroVerb} macros`);
    }

    const privilegedScope = privilegedWriteScope(document);
    if (privilegedScope && lacksScope(data?._scopes, privilegedScope)) {
        throw new Error(`${privilegedScope} scope is required to ${words.scopeVerb} ${documentName} documents`);
    }
}

/** The `system.source` of a Region behavior of this type is JavaScript that a client runs. */
const SCRIPT_BEHAVIOR_TYPE = "executeScript";

/**
 * The Region behavior types that run code, each with the rule for a write. An
 * `executeMacro` behavior names a macro that a client runs on a Region event, thus
 * its write is a `macro-execute` with a delay.
 */
const CODE_BEHAVIOR_RULES: [type: string, rule: CodeRule][] = [
    [SCRIPT_BEHAVIOR_TYPE, MACRO_WRITE_RULE],
    ["executeMacro", MACRO_EXECUTE_RULE]
];

/** A behavior of this type sets `disabled` of the behaviors in its two lists, on a Region event. */
const TOGGLE_BEHAVIOR_TYPE = "toggleBehavior";
const TOGGLE_LISTS = ["enable", "disable"];

/** `plain` is false when a key on the path had a prefix or the value came from an operator object. */
interface WriteLeaf { path: string[]; value: unknown; plain: boolean }

/** Each primitive and each empty object in the write data, with its key path as Foundry reads it. */
function collectWriteLeaves(value: unknown, path: string[], plain: boolean, leaves: WriteLeaf[]): void {
    if (value === null || typeof value !== "object") {
        leaves.push({ path, value, plain });
        return;
    }
    // v12 and v13 read the object itself, thus the scan reads the two forms.
    if (!Array.isArray(value) && OPERATOR_KEY in value) {
        collectWriteLeaves((value as any).value, path, false, leaves);
    }
    const children = Object.entries(value);
    if (children.length === 0) leaves.push({ path, value, plain });
    for (const [key, child] of children) {
        const segments = keySegments(key);
        collectWriteLeaves(child, [...path, ...segments], plain && segments.join(".") === key, leaves);
    }
}

/** A type as Foundry stores it: `StringField` trims a string and casts each other value. */
function cleanBehaviorType(value: unknown): string {
    return typeof value === "string" ? value.trim() : String(value);
}

/** What the write data says about one behavior. */
interface BehaviorWrite {
    /** Each type that a Foundry version can read from the data. */
    types: Set<string>;
    /** True when the data has a `system.source` key. */
    source: boolean;
    /** True when the scan cannot read the type. */
    unsure: boolean;
    /** True when the data has a `type` key with a string, with no prefix and no operator. */
    plainType: boolean;
    /** Each id that the data gives for the behavior. */
    ids: Set<string>;
    /** Each value in the `system.enable` and `system.disable` lists of the data. */
    toggled: string[];
    /** The data that holds the entry, and the keys that lead to it. */
    root: unknown;
    path: string[];
    /** The number of values that the data gives for the entry. */
    leaves: number;
    /** False when one of these values has a prefix or an operator object on its path. */
    plain: boolean;
}

/** The keys that lead to the Region behaviors, for each class in which Foundry reads them. */
const BEHAVIOR_PLACES = new Map<string, string[]>([
    ["RegionBehavior", []],
    ["Region", ["behaviors"]],
    ["Scene", ["regions", "behaviors"]],
    ["Adventure", ["scenes", "regions", "behaviors"]]
]);

/** Each behavior in the write data. The scan reads only the place where the class of `document` holds behaviors. */
function behaviorWrites(document: any, writeData: unknown): BehaviorWrite[] {
    if (Array.isArray(writeData)) {
        return writeData.flatMap(entry => behaviorWrites(document, entry));
    }
    const place = BEHAVIOR_PLACES.get(documentClassOf(document) ?? "");
    if (!place) return [];
    // The key of one entry follows each key of the place.
    const start = place.length * 2;
    const leaves: WriteLeaf[] = [];
    collectWriteLeaves(writeData, [], true, leaves);

    const writes = new Map<string, BehaviorWrite>();
    for (const { path, value, plain } of leaves) {
        if (path.length <= start || place.some((key, index) => path[index * 2] !== key)) continue;
        const id = path.slice(0, start).join(".");
        const write = writes.get(id) ?? {
            types: new Set<string>(), source: false, unsure: false, plainType: false, ids: new Set<string>(), toggled: [],
            root: writeData, path: path.slice(0, start), leaves: 0, plain: true
        };
        writes.set(id, write);
        write.leaves++;
        if (!plain) write.plain = false;
        // A key of `behaviors` that is not an index can be an id.
        if (start > 0 && !/^\d+$/.test(path[start - 1])) write.ids.add(path[start - 1]);
        const [field, ...rest] = path.slice(start);
        if (field === "type") {
            // A type that is an object or an array has no sure reading.
            if (rest.length > 0 || (value !== null && typeof value === "object")) write.unsure = true;
            else write.types.add(cleanBehaviorType(value));
            if (rest.length === 0 && plain && typeof value === "string") write.plainType = true;
        }
        if (field === "_id") write.ids.add(cleanBehaviorType(value));
        if (field === "system" && rest[0] === "source") write.source = true;
        // Foundry casts each entry of the two lists to a string.
        if (field === "system" && TOGGLE_LISTS.includes(rest[0]) && value !== null && typeof value !== "object") {
            write.toggled.push(String(value));
        }
    }
    return [...writes.values()];
}

/** The stored behaviors of a Region or of each Region of a Scene. Null when the document does not give them. */
function storedBehaviors(document: any): any[] | null {
    const list = (collection: any): any[] | null =>
        typeof collection?.values === "function" ? Array.from(collection.values()) : null;
    const name = documentClassOf(document);
    if (name === "Region") return list(document?.behaviors);
    if (name !== "Scene") return null;
    const regions = list(document?.regions);
    if (!regions) return null;
    const behaviors: any[] = [];
    for (const region of regions) {
        const own = list(region?.behaviors);
        if (!own) return null;
        behaviors.push(...own);
    }
    return behaviors;
}

/** The value at a key path, when each key is a plain key of the data. */
function plainValueAt(data: unknown, path: string[]): unknown {
    let node = data;
    for (const key of path) {
        if (node === null || typeof node !== "object" || !hasOwn(node, key)) return undefined;
        node = (node as any)[key];
    }
    return node;
}

/** The stored behavior that a write entry names. A Scene entry must name the Region of the behavior. */
function storedBehaviorOf(document: any, write: BehaviorWrite, entry: Record<string, unknown>): any {
    const name = documentClassOf(document);
    if (name === "RegionBehavior") return document;
    let region = name === "Region" ? document : null;
    if (name === "Scene") {
        const regionPath = write.path.slice(0, 2);
        const regionId = (plainValueAt(write.root, regionPath) as any)?._id;
        const leaves: WriteLeaf[] = [];
        collectWriteLeaves(write.root, [], true, leaves);
        const idPath = [...regionPath, "_id"].join(".");
        // A second key for the id of the Region gives the id no sure reading.
        if (typeof regionId !== "string" || leaves.filter(leaf => leaf.path.join(".") === idPath).length !== 1) return null;
        region = document?.regions?.get?.(regionId);
        if ((region?.id ?? region?._id) !== regionId) return null;
    }
    const behavior = typeof entry._id === "string" ? region?.behaviors?.get?.(entry._id) : null;
    return behavior && (behavior.id ?? behavior._id) === entry._id ? behavior : null;
}

/**
 * True when the entry sends a stored behavior back with no change: each key that
 * it sends is a key of the stored source with an equal value. Only plain keys
 * count, because Foundry can read each other form as a change.
 */
function keepsStoredBehavior(document: any, write: BehaviorWrite): boolean {
    if (!write.plain) return false;
    const entry = plainValueAt(write.root, write.path);
    if (!isRecord(entry)) return false;
    // A dotted key outside the entry can write to the same behavior.
    const leaves: WriteLeaf[] = [];
    collectWriteLeaves(entry, [], true, leaves);
    if (leaves.filter(leaf => leaf.path.length > 0).length !== write.leaves) return false;
    const behavior = storedBehaviorOf(document, write, entry);
    const source = behavior?._source ?? behavior?.toObject?.();
    if (!isRecord(source)) return false;
    return Object.entries(entry).every(([key, value]) => {
        if (!hasOwn(source, key)) return false;
        if (key === "type") return typeof value === "string" && value.trim() === source.type;
        return jsonDeepEqual(value, source[key]);
    });
}

/** The values in the two lists of a stored `toggleBehavior`. Null when the scan cannot read a list. */
function storedToggled(behavior: any): string[] | null {
    const system = behavior?._source?.system ?? behavior?.system;
    if (!isRecord(system)) return null;
    const values: string[] = [];
    for (const key of TOGGLE_LISTS) {
        const list = system[key];
        if (!Array.isArray(list) && !(list instanceof Set)) return null;
        list.forEach((value: unknown) => values.push(String(value)));
    }
    return values;
}

/** Each behavior of each Scene of the world, and of the Region or the Scene of `document`. */
function knownBehaviors(document: any): any[] {
    const scenes = (globalThis as any).game?.scenes;
    const world: any[] = Array.isArray(scenes?.contents) ? scenes.contents
        : typeof scenes?.values === "function" ? Array.from(scenes.values()) : [];
    return [document, document?.parent, document?.parent?.parent, ...world]
        .flatMap(owner => storedBehaviors(owner) ?? []);
}

/**
 * Each behavior type that the write data stores or changes, in each form that
 * Foundry v12, v13 or v14 reads. A write to a stored behavior counts for the type
 * of that behavior. A `system.source` key, a type with no sure reading, and a
 * stored behavior with a type that the scan cannot learn count as a script.
 * A `toggleBehavior` counts for the type of each behavior that its lists name.
 * An entry that sends a stored behavior back with no change does not count.
 */
function writtenBehaviorTypes(document: any, writeData: unknown): Set<string> {
    const name = documentClassOf(document);
    const stored = name === "Region" || name === "Scene" ? storedBehaviors(document) ?? [] : null;
    const types = new Set<string>();
    let known: any[] | null = null;
    for (const write of behaviorWrites(document, writeData)) {
        if (keepsStoredBehavior(document, write)) continue;
        write.types.forEach(type => types.add(type));
        if (write.unsure || write.source) types.add(SCRIPT_BEHAVIOR_TYPE);
        let found: any[] = [];
        if (name === "RegionBehavior") {
            if (typeof document?.type === "string") types.add(document.type);
            found = [document];
        } else if (stored && write.ids.size > 0) {
            found = stored.filter(behavior => write.ids.has(behavior?.id ?? behavior?._id));
            found.forEach(behavior => types.add(behavior.type));
            if (found.length === 0 && !write.plainType) types.add(SCRIPT_BEHAVIOR_TYPE);
        }
        const storedToggles = found.filter(behavior => behavior?.type === TOGGLE_BEHAVIOR_TYPE);
        if (!write.types.has(TOGGLE_BEHAVIOR_TYPE) && storedToggles.length === 0) continue;
        const toggled = [...write.toggled];
        for (const behavior of storedToggles) {
            const values = storedToggled(behavior);
            if (values) toggled.push(...values);
            else types.add(SCRIPT_BEHAVIOR_TYPE);
        }
        // A v14 UUID can be relative, thus the scan compares only the id at its end.
        const idOf = (uuid: string) => uuid.trim().split(".").pop() ?? "";
        const pending = toggled.map(idOf).filter(Boolean);
        if (pending.length === 0) continue;
        known ??= knownBehaviors(document);
        // A named toggle can name a code behavior in its turn, thus follow the chain.
        const seen = new Set<string>();
        while (pending.length > 0) {
            const id = pending.pop() as string;
            if (seen.has(id)) continue;
            seen.add(id);
            for (const behavior of known) {
                if ((behavior?.id ?? behavior?._id) !== id) continue;
                types.add(behavior.type);
                if (behavior.type !== TOGGLE_BEHAVIOR_TYPE) continue;
                const values = storedToggled(behavior);
                if (values) pending.push(...values.map(idOf).filter(Boolean));
                else types.add(SCRIPT_BEHAVIOR_TYPE);
            }
        }
    }
    return types;
}

/**
 * True when the write data stores a Region behavior of this type, or changes a
 * stored one. `document` is an instance, or `{ documentName }` before a create.
 */
export function writesBehaviorOfType(document: any, writeData: unknown, type: string): boolean {
    return writtenBehaviorTypes(document, writeData).has(type);
}

/** One rule for a write of a behavior type. A request bound to a user also needs a GM: the code runs on the GM client. */
function assertBehaviorWriteRule(type: string, rule: CodeRule, request: { _scopes?: string[]; userId?: string }): void {
    const subject = `a Region behavior of type '${type}'`;
    assertCodeRule(rule, request?._scopes, `The write of ${subject}`, `write ${subject}`);
    if (request?.userId) {
        const user = resolveUser(request.userId);
        if (!user?.isGM) {
            throw new Error(`User '${user?.name ?? request.userId}' must be a GM to write ${subject}`);
        }
    }
}

/**
 * The rule for a write that stores a Region behavior that runs code, or changes a
 * stored one: the Macro write rule for `executeScript`, the `macro-execute` rule
 * for `executeMacro`. A delete needs no rule: it removes the behavior.
 */
export function assertScriptBehaviorWriteAllowed(
    document: any,
    writeData: unknown,
    request: { _scopes?: string[]; userId?: string }
): void {
    const types = writtenBehaviorTypes(document, writeData);
    for (const [type, rule] of CODE_BEHAVIOR_RULES) {
        if (types.has(type)) assertBehaviorWriteRule(type, rule, request);
    }
}

/**
 * The User paths that carry privilege. increase and decrease write any property the
 * caller names, and User.role is a number, so a type check is not a gate. A game
 * system can have the same word in a path of a different class.
 */
const PRIVILEGED_USER_ATTRIBUTES = new Set(["role", "permissions", "password", "passwordSalt"]);

/** For increase and decrease, which take an arbitrary attribute path. */
export function assertAttributeWriteAllowed(document: any, attribute: string, operation: WriteOperation): void {
    const segments = String(attribute ?? "").split(".");
    const isUser = documentClassOf(document) === "User";
    // Only the top-level `ownership` holds the ownership levels of a document.
    const blocked = segments[0] === "ownership"
        || (isUser && segments.some(s => PRIVILEGED_USER_ATTRIBUTES.has(s)));
    if (blocked) {
        throw new Error(
            `The ${operation} endpoint cannot change the attribute path '${attribute}': it carries privilege. ` +
            `Use the update endpoint with the scope for that document class.`
        );
    }
    if (documentClassOf(document) === "Setting" && segments[0] === "value") {
        throw new Error(
            `The ${operation} endpoint cannot change a Setting value. Use the update endpoint with the world:control scope.`
        );
    }
}

/**
 * Top-level keys that only a GM may write. `ownership` gives privilege. `_id` and
 * `_stats` hold the identity and the source of the document.
 */
const GM_ONLY_TOP_LEVEL_KEYS = new Set(["ownership", "_id", "_stats"]);

/**
 * More GM-only top-level keys for one document class. The `author` of a ChatMessage
 * (`user` before v12) names who sent the card, and this code writes as the GM.
 * Foundry v12 and v13 move the `user` of a MeasuredTemplate to its `author`.
 */
const GM_ONLY_CLASS_KEYS = new Map<string, Set<string>>([
    ["ChatMessage", new Set(["author", "user"])],
    ["MeasuredTemplate", new Set(["user"])]
]);

/**
 * True when the schema field is GM only, as the `author` of a Drawing. v13 marks
 * the field with `gmOnly`, and v14 has the rule for each author field. The Foundry
 * server applies the rule to the sender, and the sender is the GM.
 */
function isGMOnlySchemaField(document: any, key: string): boolean {
    const field = document?.schema?.fields?.[key];
    if (!field) return false;
    if (field.gmOnly === true) return true;
    const AuthorField = (globalThis as any).foundry?.data?.fields?.DocumentAuthorField;
    return typeof AuthorField === "function" && field instanceof AuthorField;
}

/**
 * True when a top-level key, in any form that Foundry reads, is a GM-only key.
 * `document` adds the keys of its class and of its schema.
 */
export function isGMOnlyTopLevelKey(key: string, document?: any): boolean {
    const first = keySegments(key)[0];
    if (GM_ONLY_TOP_LEVEL_KEYS.has(first)) return true;
    if (GM_ONLY_CLASS_KEYS.get(documentClassOf(document) ?? "")?.has(first) === true) return true;
    return isGMOnlySchemaField(document, first);
}

/**
 * True when a key path from the document root reaches a GM-only key. That is a
 * GM-only key at the top level, or `_id` at any depth.
 */
export function isGMOnlyKeyPath(keys: string[], document?: any): boolean {
    if (keys.length === 0) return false;
    if (isGMOnlyTopLevelKey(keys[0], document)) return true;
    return keys.some(key => keySegments(key).includes("_id"));
}

/** True when the value of a plain top-level key is the value that the document has. Foundry stores `user` as `author`. */
function keepsStoredValue(document: any, key: string, value: unknown): boolean {
    if (typeof value !== "string" && value !== null) return false;
    const source = document?._source ?? document?.toObject?.();
    if (!isRecord(source)) return false;
    const stored = hasOwn(source, key) ? source[key] : key === "user" ? source.author : undefined;
    return stored === value;
}

/**
 * For update data from a claimed non-GM user. The check reads only the top-level keys:
 * an embedded document in the data holds its own `_id`.
 */
export function assertNoGMOnlyTopLevelKeys(data: unknown, user: User, operation: string, document?: any): void {
    if (data === null || typeof data !== "object") return;
    for (const [key, value] of Object.entries(data)) {
        if (!isGMOnlyTopLevelKey(key, document)) continue;
        const allClasses = isGMOnlyTopLevelKey(key);
        // A caller can send a document back with its author. That write changes nothing.
        if (!allClasses && keepsStoredValue(document, key, value)) continue;
        const reason = allClasses
            ? "ownership, _id and _stats are GM only."
            : `This key of a ${documentClassOf(document)} is GM only.`;
        throw new Error(`User '${user.name}' must be a GM to ${operation} the key '${key}'. ${reason}`);
    }
}

/**
 * The Foundry server stamps the sender's user id as the listener's second argument,
 * so a client cannot forge it. A message with no sender id is refused.
 */
export function isGMSocketSender(senderId: unknown): boolean {
    if (typeof senderId !== "string" || !senderId) return false;
    const sender: any = game.users?.get(senderId);
    return sender?.isGM === true;
}

export function assertGM(user: User, operation: string): void {
    if (!user.isGM) {
        throw new Error(`User '${user.name}' must be a GM to ${operation}`);
    }
}

/** A GM, or a request that claims no user, always passes. */
export function isPackVisible(pack: any, user: User | null): boolean {
    if (!user || user.isGM) return true;
    // `pack.visible` is the answer for the GM, thus it is no fallback. No answer: a player does not get the pack.
    try {
        return pack.getUserLevel(user) >= 2; // OBSERVER
    } catch {
        return false;
    }
}

/** For a named Foundry permission such as FILES_BROWSE. */
export function assertUserCan(user: User, permission: string, operation: string): void {
    if (!(user as any).can(permission)) {
        throw new Error(`User '${user.name}' needs the '${permission}' permission to ${operation}`);
    }
}

/**
 * A request with no userId gives a null user and shouldReturn=false. A userId that
 * does not resolve sends the error response and gives shouldReturn=true, and the
 * caller must then return immediately.
 */
export function resolveRequestUser(
    data: any,
    socketManager: any,
    responseType: string
): { user: User | null; shouldReturn: boolean } {
    if (!data.userId) {
        return { user: null, shouldReturn: false };
    }

    const user = resolveUser(data.userId);
    if (!user) {
        socketManager?.send({
            type: responseType,
            requestId: data.requestId,
            error: `User not found: ${data.userId}`,
            data: null
        });
        return { user: null, shouldReturn: true };
    }

    return { user, shouldReturn: false };
}
