import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { resolveRequestUser, assertWritePermission, hasPermission, assertGM, canUserSeeNote, assertScriptBehaviorWriteAllowed } from "../../utils/permissions";
import { getFoundryVersionMajor } from "../../utils/version";
import { findSceneToken, isPlayerVisionToken } from "../../utils/sceneTokens";
import { requireScene } from "../../utils/scenes";

export const router = new Router("canvasRouter");

export const COLLECTION_MAP: Record<string, string> = {
    tokens: "tokens",
    tiles: "tiles",
    drawings: "drawings",
    lights: "lights",
    sounds: "sounds",
    notes: "notes",
    templates: "templates",
    walls: "walls",
    regions: "regions",
};

/** A map read with a request value must not give a prototype member. */
function hasOwn(map: object, key: unknown): key is string {
    return typeof key === "string" && Object.prototype.hasOwnProperty.call(map, key);
}

/** CONST.REGION_VISIBILITY.ALWAYS, the same value on v12, v13 and v14. */
const REGION_VISIBLE_TO_ALL = 2;

/** Foundry shows the active scene to every player, whatever the scene permission. */
function canUserReadScene(scene: any, user: User): boolean {
    return scene.active === true || hasPermission(scene, user, "LIMITED");
}

/** `user` is the name of the author field before v12. */
export function isAuthor(document: any, user: User): boolean {
    const author = document?.author ?? document?.user;
    return !!author && (author.id ?? author) === user.id;
}

/** Foundry shows a hidden drawing or template to the user who made it. */
const AUTHOR_SEES_HIDDEN = new Set(["drawings", "templates"]);

/** Walls are GM only. Other documents follow their own hidden flag or visibility rule. */
export function canUserSeeCanvasDocument(doc: any, documentType: string, user: User | null): boolean {
    if (!user || user.isGM) return true;
    if (documentType === "walls") return false;
    if (doc.hidden === true) return AUTHOR_SEES_HIDDEN.has(documentType) && isAuthor(doc, user);
    if (documentType === "notes") return canUserSeeNote(doc, user);
    if (documentType === "regions") return doc.visibility === REGION_VISIBLE_TO_ALL;
    return true;
}

/** Token data for a claimed user. With no OBSERVER on the actor, a player gets no actor delta and no flags. */
export function tokenDataFor(doc: any, data: any, user: User | null): any {
    if (!user || user.isGM) return data;
    if (doc?.actor && hasPermission(doc.actor, user, "OBSERVER")) return data;
    const { delta: _delta, flags: _flags, ...rest } = data;
    return rest;
}

/** The center of a token document in scene pixels. */
function tokenCenter(doc: any, scene: any): { x: number; y: number } {
    if (doc.object?.center) return doc.object.center;
    const size = scene.grid?.size ?? scene.dimensions?.size ?? 100;
    return { x: doc.x + (doc.width ?? 1) * size / 2, y: doc.y + (doc.height ?? 1) * size / 2 };
}

/** Core modes that detect only an invisible target. */
const INVISIBLE_ONLY_MODES = new Set(["seeInvisibility", "senseInvisibility"]);

/** Core modes that the invisible status does not stop. */
const SEE_ALL_MODES = new Set(["seeAll", "senseAll"]);

/** DetectionMode.DETECTION_TYPES to the polygon backend for the wall test. */
const DETECTION_BACKENDS: Record<number, string> = { 0: "sight", 1: "sound", 2: "move" };

interface Sense { id: string; range: number }

/** The enabled detection modes of a token, with light perception and basic sight. */
function sensesOf(doc: any): Sense[] {
    if (doc.sight?.enabled === false) return [];
    const raw = doc.detectionModes;
    const list: any[] = Array.isArray(raw) ? raw
        : Object.entries(raw ?? {}).map(([id, m]: [string, any]) => ({ id, ...m }));
    const senses: Sense[] = list
        .filter(m => m?.id && m.enabled !== false)
        .map(m => ({ id: m.id, range: m.range ?? Infinity }));
    if (!senses.some(s => s.id === "lightPerception")) senses.push({ id: "lightPerception", range: Infinity });
    if (!senses.some(s => s.id === "basicSight")) senses.push({ id: "basicSight", range: doc.sight?.range ?? 0 });
    return senses;
}

/**
 * A detection test for the tokens a player reads, or null when no test applies.
 * A token shows when a detection mode of a vision token of the player reaches it:
 * in range and in the vision angle, past the walls, and lit for light perception.
 * The invisible, blind and burrow statuses apply. System rules are not modeled.
 * The walls and lights come from this client's canvas. Off that canvas, the
 * player gets only their vision tokens.
 * Limits that hide a token that Foundry shows: the test uses only the center of
 * the target, a proximity wall always blocks, and a light source that gives
 * vision is ignored. A vision token of the player always shows.
 */
export function lineOfSightFilter(scene: any, user: User | null): ((doc: any) => boolean) | null {
    if (!user || user.isGM || !scene.tokenVision) return null;
    const eyeDocs = scene.tokens.contents.filter((t: any) => isPlayerVisionToken(t, user));
    const ownOnly = (doc: any) => eyeDocs.includes(doc);
    const c: any = (globalThis as any).canvas;
    if (!c?.ready || c.scene?.id !== scene.id) return ownOnly;
    const backends: any = (CONFIG as any).Canvas?.polygonBackends;
    if (typeof backends?.sight?.testCollision !== "function") return ownOnly;
    const modeConfig: any = (CONFIG as any).Canvas?.detectionModes ?? {};
    const dims = scene.dimensions ?? {};
    const pxPerUnit = dims.distancePixels ?? (dims.size ?? 100) / (dims.distance ?? 5);
    const gridPx = scene.grid?.size ?? dims.size ?? 100;
    // testInsideLight applies the darkness threshold of global light.
    const insideLight = (point: any, elevation: number): boolean => {
        // A fault of a vision call hides tokens: not lit, and blocked.
        if (typeof c.effects?.testInsideLight !== "function") return false;
        try {
            // v13 takes the elevation in the point. The number form goes away in v15.
            const result = getFoundryVersionMajor() >= 13
                ? c.effects.testInsideLight({ x: point.x, y: point.y, elevation })
                : c.effects.testInsideLight(point, elevation);
            return result === true;
        } catch {
            return false;
        }
    };
    const blocked = (type: string, from: any, to: any): boolean => {
        const backend = backends[type] ?? backends.sight;
        try {
            return backend.testCollision(from, to, { type, mode: "any" }) ? true : false;
        } catch {
            return true;
        }
    };

    const special: any = (CONFIG as any).specialStatusEffects ?? {};
    const hasStatus = (doc: any, id: string | undefined): boolean => !!id && doc.hasStatusEffect?.(id) === true;

    const eyes = eyeDocs.map((t: any) => ({
        doc: t,
        center: tokenCenter(t, scene),
        senses: sensesOf(t),
        blind: hasStatus(t, special.BLIND),
        burrow: hasStatus(t, special.BURROW),
        inDarkness: t.object?.vision?.blinded?.darkness === true,
        angle: t.sight?.angle ?? 360,
        rotation: t.rotation ?? 0,
        // Foundry sees all around the eye inside this radius.
        nearRadius: Math.min(t.width ?? 1, t.height ?? 1) * gridPx / 2,
    }));
    return (doc: any) => {
        if (eyes.some((e: any) => e.doc === doc)) return true;
        const target = tokenCenter(doc, scene);
        const invisible = hasStatus(doc, special.INVISIBLE);
        const burrow = hasStatus(doc, special.BURROW);
        let lit: boolean | undefined;
        return eyes.some((eye: any) => {
            const dx = target.x - eye.center.x;
            const dy = target.y - eye.center.y;
            const distance = Math.hypot(dx, dy);
            // Foundry measures range from the edge of the eye token.
            const reach = distance - (eye.doc.width ?? 1) * gridPx / 2;
            // DetectionMode#_testAngle: rotation 0 looks down the y axis.
            const bearing = Math.atan2(dy, dx) * 180 / Math.PI - (eye.rotation + 90 - eye.angle / 2);
            const inAngle = eye.angle >= 360 || distance <= eye.nearRadius
                || ((bearing % 360) + 360) % 360 <= eye.angle;
            return eye.senses.some((sense: Sense) => {
                // Foundry skips a mode that has no config entry.
                const cfg = modeConfig[sense.id];
                if (!cfg) return false;
                const type = cfg.type ?? 0;
                const walls = cfg.walls !== false;
                if (type === 0 && eye.blind) return false;
                if (INVISIBLE_ONLY_MODES.has(sense.id)) {
                    if (!invisible) return false;
                } else if (type === 0 && invisible && !SEE_ALL_MODES.has(sense.id)) return false;
                if (walls && (eye.burrow || burrow || eye.inDarkness)) return false;
                if (cfg.angle !== false && !inAngle) return false;
                if (reach > sense.range * pxPerUnit) return false;
                if (walls && blocked(DETECTION_BACKENDS[type] ?? "sight", eye.center, target)) return false;
                if (sense.id !== "lightPerception") return true;
                lit ??= insideLight(target, doc.elevation ?? 0);
                return lit;
            });
        });
    };
}

/** The document rule and the detection filter of a scene, as one test for its tokens. */
function playerTokenFilter(scene: any, user: User | null): (doc: any) => boolean {
    const inSight = lineOfSightFilter(scene, user);
    return (doc: any) => canUserSeeCanvasDocument(doc, "tokens", user) && (!inSight || inSight(doc));
}

/** True when the user can see the token on its scene. A token with no scene, or a fault, gives false. */
export function canPlayerSeeToken(tokenDoc: any, user: User | null): boolean {
    if (!user || user.isGM) return true;
    try {
        const scene = tokenDoc?.parent;
        return !!scene && playerTokenFilter(scene, user)(tokenDoc);
    } catch {
        return false;
    }
}

// Not a handled route: its error envelope carries `data: null`.
router.addRoute({
    actionType: "get-canvas-documents",
    handler: async (data, context) => {
        const socketManager = context?.socketManager;
        ModuleLogger.info(`Received get-canvas-documents request for ${data.documentType}`);

        try {
            const { user, shouldReturn } = resolveRequestUser(data, socketManager, "get-canvas-documents-result");
            if (shouldReturn) return;

            const scene = requireScene(data);

            if (user && !canUserReadScene(scene, user)) {
                throw new Error(`User '${user.name}' does not have permission to view this scene's documents`);
            }

            const collectionName = hasOwn(COLLECTION_MAP, data.documentType) ? COLLECTION_MAP[data.documentType] : null;
            if (!collectionName) {
                throw new Error(`Invalid document type: ${data.documentType}`);
            }

            const collection = scene[collectionName];
            if (!collection) {
                throw new Error(`Collection '${collectionName}' not found on scene`);
            }

            const inSight = data.documentType === "tokens" ? lineOfSightFilter(scene, user) : null;
            const visible = (d: any) => canUserSeeCanvasDocument(d, data.documentType, user)
                && (!inSight || inSight(d));

            let result: any[];
            if (data.documentId) {
                const doc = collection.get(data.documentId);
                if (!doc || !visible(doc)) {
                    throw new Error(`Document not found: ${data.documentId}`);
                }
                result = [doc];
            } else {
                result = collection.contents.filter(visible);
            }
            const isToken = data.documentType === "tokens";
            result = result.map((d: any) => isToken ? tokenDataFor(d, d.toObject(), user) : d.toObject());

            socketManager?.send({
                type: "get-canvas-documents-result",
                requestId: data.requestId,
                sceneId: scene.id,
                documentType: data.documentType,
                data: result
            });
        } catch (error) {
            ModuleLogger.error(`Error getting canvas documents:`, error);
            socketManager?.send({
                type: "get-canvas-documents-result",
                requestId: data.requestId,
                error: (error as Error).message,
                data: null
            });
        }
    }
});

router.addHandledRoute({
    actionType: "create-canvas-document",
    handler: async (data, { user }) => {
        ModuleLogger.info(`Received create-canvas-document request for ${data.documentType}`);

        const scene = requireScene(data);
        if (user) {
            assertWritePermission(scene, user, "create embedded documents on");
        }

        assertScriptBehaviorWriteAllowed({ documentName: data.className }, data.data, data);

        const dataArray = Array.isArray(data.data) ? data.data : [data.data];
        const created = await scene.createEmbeddedDocuments(data.className, dataArray);

        return {
            sceneId: scene.id,
            documentType: data.documentType,
            data: created.map((d: any) => d.toObject())
        };
    }
});

router.addHandledRoute({
    actionType: "update-canvas-document",
    handler: async (data, { user }) => {
        ModuleLogger.info(`Received update-canvas-document request for ${data.documentType} ${data.documentId}`);

        const scene = requireScene(data);
        if (user) {
            assertWritePermission(scene, user, "update embedded documents on");
        }

        const updateData = { _id: data.documentId, ...data.data };
        // The data can name a different Region with an `_id` key, thus the scene finds the stored behavior.
        if (data.className === "Region") {
            assertScriptBehaviorWriteAllowed(scene, { regions: [updateData] }, data);
        } else {
            assertScriptBehaviorWriteAllowed({ documentName: data.className }, data.data, data);
        }

        const updated = await scene.updateEmbeddedDocuments(data.className, [updateData]);

        return {
            sceneId: scene.id,
            documentType: data.documentType,
            data: updated.map((d: any) => d.toObject())
        };
    }
});

router.addHandledRoute({
    actionType: "delete-canvas-document",
    handler: async (data, { user }) => {
        ModuleLogger.info(`Received delete-canvas-document request for ${data.documentType} ${data.documentId}`);

        const scene = requireScene(data);
        if (user) {
            assertWritePermission(scene, user, "delete embedded documents from");
        }

        const ids = Array.isArray(data.documentId) ? data.documentId : [data.documentId];
        await scene.deleteEmbeddedDocuments(data.className, ids);

        return { sceneId: scene.id, documentType: data.documentType, success: true };
    }
});

/**
 * v12 reads the `animate` flag. v13+ drives animation from the `animation` config,
 * so an unanimated move must also set `animation.duration` to 0 to teleport.
 */
function tokenMoveOptions(shouldAnimate: boolean): Record<string, any> {
    if (shouldAnimate) return { animate: true };
    return getFoundryVersionMajor() >= 13
        ? { animate: false, animation: { duration: 0 } }
        : { animate: false };
}

/** The scene of the request. With no `sceneId`, the first uuid of a token that `usable` passes selects the scene of that token. */
async function requireTokenScene(
    data: any, uuids: unknown[], usable: (token: any) => boolean = () => true,
): Promise<any> {
    if (!data.sceneId) {
        for (const uuid of uuids) {
            if (typeof uuid !== "string" || !uuid) continue;
            const doc: any = await fromUuid(uuid);
            if (doc?.documentName === "Token" && doc.parent && usable(doc)) return doc.parent;
        }
    }
    return requireScene(data);
}

/** 300 ms per animated waypoint, so 50 keeps the worst case near 15 s, under the relay's 30 s timeout. */
const MAX_MOVE_WAYPOINTS = 50;

router.addHandledRoute({
    actionType: "move-token",
    handler: async (data, { user }) => {
        ModuleLogger.info(`Received move-token request for ${data.uuid || data.name}`);

        if (user) assertGM(user, "move tokens");

        const scene = await requireTokenScene(data, [data.uuid]);

        const { uuid, name, x, y, waypoints, animate } = data;
        if (typeof x !== 'number' || typeof y !== 'number') throw new Error("x and y coordinates are required");
        if (!uuid && !name) throw new Error("uuid or name is required");
        // Only an animated move waits at each waypoint.
        const shouldAnimate = animate !== false;
        if (shouldAnimate && Array.isArray(waypoints) && waypoints.length > MAX_MOVE_WAYPOINTS) {
            throw new Error(
                `Too many waypoints: ${waypoints.length}. One animated move-token request accepts a maximum of ` +
                `${MAX_MOVE_WAYPOINTS} waypoints. Divide the path into more requests, or send animate: false.`
            );
        }

        // A bad waypoint stops the request before the token moves.
        const path: any[] = Array.isArray(waypoints) ? waypoints : [];
        if (path.some(wp => typeof wp?.x !== 'number' || typeof wp?.y !== 'number')) {
            throw new Error("Each waypoint must have x and y coordinates");
        }

        const token = await findSceneToken(scene, uuid, name);
        if (!token) throw new Error(`Token not found on scene ${scene.id}: ${uuid || name}`);

        const moveOptions = tokenMoveOptions(shouldAnimate);

        for (const wp of path) {
            await token.update({ x: wp.x, y: wp.y }, moveOptions);
            if (shouldAnimate) {
                await new Promise(resolve => setTimeout(resolve, 300));
            }
        }

        await token.update({ x, y }, moveOptions);

        return {
            data: {
                tokenUuid: token.uuid,
                name: token.name,
                x, y,
                sceneId: scene.id,
            },
        };
    }
});

/** Door state values (CONST.WALL_DOOR_STATES): 0=closed, 1=open, 2=locked. */
const DOOR_STATES: Record<string, number> = {
    closed: 0,
    open: 1,
    locked: 2,
};
const DOOR_STATE_NAMES: Record<number, string> = {
    0: "closed",
    1: "open",
    2: "locked",
};

function parseDoorState(state: any): number {
    if (typeof state === "string") {
        const name = state.trim().toLowerCase();
        if (hasOwn(DOOR_STATES, name)) return DOOR_STATES[name];
        // Number("") is 0, thus an empty string is no number.
        if (name !== "" && !Number.isNaN(Number(name))) return parseDoorState(Number(name));
    }
    if (typeof state === "number" && DOOR_STATE_NAMES[state] !== undefined) {
        return state;
    }
    throw new Error(`Invalid door state: '${state}'. Use open, closed, locked or 0-2`);
}

router.addHandledRoute({
    actionType: "set-door-state",
    handler: async (data, { user }) => {
        ModuleLogger.info(`Received set-door-state request for wall ${data.wallId}`);

        const scene = requireScene(data);

        if (user) {
            assertWritePermission(scene, user, "change door states on");
        }

        const wall = scene.walls?.get(data.wallId);
        if (!wall) {
            throw new Error(`Wall not found: ${data.wallId}`);
        }

        if (!wall.door) {
            throw new Error(`Wall ${data.wallId} is not a door`);
        }

        if (data.state === undefined || data.state === null) {
            throw new Error("'state' is required (open, closed, locked or 0-2)");
        }
        const ds = parseDoorState(data.state);

        await wall.update({ ds });

        return {
            sceneId: scene.id,
            wallId: wall.id,
            door: wall.door,
            ds,
            state: DOOR_STATE_NAMES[ds]
        };
    }
});

router.addHandledRoute({
    actionType: "measure-distance",
    handler: async (data, { user }) => {
        ModuleLogger.info(`Received measure-distance request`);

        const player = user && !user.isGM ? user : null;
        const hasOriginPoint = typeof data.originX === 'number' && typeof data.originY === 'number';
        const hasTargetPoint = typeof data.targetX === 'number' && typeof data.targetY === 'number';
        // A token that the player cannot read selects no scene, thus it gives the reply of an unknown token.
        const scene = await requireTokenScene(
            data,
            [hasOriginPoint ? null : data.originUuid, hasTargetPoint ? null : data.targetUuid],
            player ? t => canUserReadScene(t.parent, player) && canPlayerSeeToken(t, player) : undefined,
        );

        // A player resolves only a token that get-canvas-documents gives.
        let accept: ((token: any) => boolean) | undefined;
        if (user && !user.isGM) {
            if (!canUserReadScene(scene, user)) {
                throw new Error(`User '${user.name}' does not have permission to view this scene's documents`);
            }
            accept = playerTokenFilter(scene, user);
        }

        let originX: number, originY: number, targetX: number, targetY: number;

        if (hasOriginPoint) {
            originX = data.originX;
            originY = data.originY;
        } else if (data.originUuid || data.originName) {
            const token = await findSceneToken(scene, data.originUuid, data.originName, accept);
            if (!token) throw new Error(`Origin token not found: ${data.originUuid || data.originName}`);
            originX = token.x;
            originY = token.y;
        } else {
            throw new Error("Specify the origin as originX/originY or as originUuid/originName");
        }

        if (hasTargetPoint) {
            targetX = data.targetX;
            targetY = data.targetY;
        } else if (data.targetUuid || data.targetName) {
            const token = await findSceneToken(scene, data.targetUuid, data.targetName, accept);
            if (!token) throw new Error(`Target token not found: ${data.targetUuid || data.targetName}`);
            targetX = token.x;
            targetY = token.y;
        } else {
            throw new Error("Specify the target as targetX/targetY or as targetUuid/targetName");
        }

        const origin = { x: originX, y: originY };
        const target = { x: targetX, y: targetY };

        let distance: number;
        const isV13 = getFoundryVersionMajor() >= 13;
        // canvas.grid is the grid of the scene in view. A different scene has its own grid.
        const offCanvas = !!canvas?.scene && canvas.scene.id !== scene.id;
        const viewGrid: any = offCanvas ? null : canvas?.grid;

        if (offCanvas && typeof (scene as any).grid?.measurePath === "function") {
            distance = (scene as any).grid.measurePath([origin, target]).distance ?? 0;
        } else if (isV13 && viewGrid?.measurePath) {
            const result = viewGrid.measurePath([origin, target]);
            distance = result.distance ?? result.totalDistance ?? 0;
        } else if (viewGrid?.measureDistance) {
            distance = viewGrid.measureDistance(origin, target);
        } else {
            // No grid API: convert the pixel distance with the scene grid scale,
            // so the result is in the same units as the other branches.
            const dx = targetX - originX;
            const dy = targetY - originY;
            const pixels = Math.sqrt(dx * dx + dy * dy);
            const gridSize = (scene as any).grid?.size || (scene as any).data?.grid || 100;
            const gridDistance = (scene as any).grid?.distance || (scene as any).data?.gridDistance || 1;
            distance = (pixels / gridSize) * gridDistance;
        }

        const gridUnits = (scene as any).grid?.units || (scene as any).data?.gridUnits || "ft";

        return {
            data: {
                distance,
                units: gridUnits,
                origin,
                target,
                sceneId: scene.id,
            },
        };
    }
});

/** Foundry draws pings on the rendered canvas, so a ping can only target the scene the GM client is viewing. */
function requireViewedScene(sceneId: any): any {
    const c: any = typeof canvas !== "undefined" ? (canvas as any) : undefined;
    if (!c || !c.ready || !c.scene?.id) {
        throw new Error("Canvas is not ready. No scene is in view.");
    }
    if (sceneId !== undefined && sceneId !== null && sceneId !== c.scene.id) {
        throw new Error(
            `Scene '${sceneId}' is not the currently viewed scene ('${c.scene.id}'). ` +
            `This action can only target the scene in view.`
        );
    }
    return c;
}

router.addHandledRoute({
    actionType: "trigger-ping",
    handler: async (data, { user }) => {
        ModuleLogger.info(`Received trigger-ping request`);

        const { x, y } = data;
        if (typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y)) {
            throw new Error("x and y are required and must be finite numbers");
        }

        const c = requireViewedScene(data.sceneId);

        // Pulling pans every connected user to the ping: a GM-level disruption.
        const pull = !!data.pull;
        if (pull && user) {
            assertGM(user, "pull players to a ping");
        }

        if (typeof c.ping !== "function") {
            throw new Error("This Foundry version does not support pings. canvas.ping is missing.");
        }

        const knownStyles: any = (typeof CONFIG !== "undefined" ? (CONFIG as any) : undefined)
            ?.Canvas?.pings?.types;
        // With no style, Foundry reads the SHIFT and ALT keys of this client.
        const defaultStyle = pull ? knownStyles?.PULL ?? "chevron" : knownStyles?.PULSE ?? "pulse";
        const options: Record<string, any> = { pull, style: defaultStyle };
        if (typeof data.pingColor === "string" && data.pingColor.length > 0) {
            options.color = data.pingColor;
        }
        if (typeof data.pingStyle === "string" && data.pingStyle.length > 0) {
            if (knownStyles && !Object.values(knownStyles).includes(data.pingStyle)) {
                throw new Error(
                    `Invalid pingStyle '${data.pingStyle}'. Valid styles: ${Object.values(knownStyles).join(", ")}`
                );
            }
            options.style = data.pingStyle;
        }

        // Foundry sends no ping for a point out of the canvas rectangle.
        if (c.dimensions?.rect?.contains?.(x, y) === false) {
            throw new Error(`The point (${x}, ${y}) is out of the canvas. Foundry did not show the ping.`);
        }
        // The result is false also for a ping animation that stopped early, thus it has no test.
        await c.ping({ x, y }, options);

        return {
            x,
            y,
            sceneId: c.scene.id,
            pulled: pull
        };
    }
});
