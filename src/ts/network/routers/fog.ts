import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { assertGM, isGMSocketSender, resolveUser } from "../../utils/permissions";
import { moduleId } from "../../constants";
import { requireScene } from "../../utils/scenes";

export const router = new Router("fogRouter");

/**
 * Fog of war control.
 *
 * Foundry stores exploration as one FogExploration document per (scene, user).
 * canvas.fog.reset() wipes only the viewed scene, and for everyone at once, so
 * anything more selective must go through the documents directly.
 */

// v13+ exposes FogExploration on foundry.documents. v12 exposes it only as a
// global lexical binding, which a bare identifier reaches but globalThis does not.
function getFogExplorationClass(): any {
    return (foundry as any)?.documents?.FogExploration                      // v13+
        ?? (typeof FogExploration !== "undefined" ? FogExploration : undefined); // v12 global
}

/**
 * Redraw fog locally. Not canvas.fog.reset(): that emits resetFog and the server
 * then deletes EVERY user's exploration on the scene. load() + perception.update()
 * stay client-local on v12-v14.
 */
async function refreshLocalFog(): Promise<void> {
    const fog = (canvas as any)?.fog;
    if (typeof fog?.load === "function") {
        await fog.load();
    }
    const perception = (canvas as any)?.perception;
    if (typeof perception?.update === "function") {
        perception.update({ refreshVision: true, refreshLighting: true });
    }
}

const fogWrites = new Map<string, Promise<unknown>>();

/** Two fog writes for one scene read the same image, so they run in sequence. */
function runFogWrite<T>(sceneId: string, task: () => Promise<T>): Promise<T> {
    const run = (fogWrites.get(sceneId) ?? Promise.resolve()).then(task);
    const tail = run.catch(() => undefined);
    fogWrites.set(sceneId, tail);
    void tail.then(() => {
        if (fogWrites.get(sceneId) === tail) fogWrites.delete(sceneId);
    });
    return run;
}

/** Foundry does not send a FogExploration write to the other clients. */
function emitFogRefresh(sceneId: string): void {
    (game.socket as any)?.emit(`module.${moduleId}`, { type: "fog-refresh", sceneId });
}

function fogCollection(): any {
    const collection: any = (game as any).collections?.get?.("FogExploration");
    return typeof collection?.get === "function" ? collection : null;
}

function isCollectedFogDocument(doc: any): boolean {
    if (!doc?.id) return false;
    const collection = fogCollection();
    return collection ? !!collection.get(doc.id) : true;
}

/**
 * Make a loaded exploration document writable, or return null if it is gone.
 *
 * Writing a document that is not in the FogExploration collection throws "does
 * not exist in the FogExplorations collection", and Foundry caches only THIS
 * user's exploration there:
 *   - This user: load() may answer from that cache, so absence from the
 *     collection is the only signal that a reset already deleted the record.
 *   - Another user: load() always hits the server, so the record is real but
 *     uncached. Insert it, or a reveal writes a SECOND document.
 */
function prepareFogDocument(doc: any, user: any): any {
    if (!doc?.id) return null;
    const collection = fogCollection();
    if (!collection || collection.get(doc.id)) return doc;
    if (String(user?.id ?? "") === String((game as any).user?.id ?? "")) return null;
    if (typeof collection.set === "function") {
        try {
            collection.set(doc.id, doc);
        } catch (err) {
            // Let the write below fail with Foundry's own message.
            ModuleLogger.warn(`Could not register fog exploration ${doc.id}:`, err);
        }
    }
    return doc;
}

async function loadFogExploration(FogClass: any, scene: any, user: any): Promise<any> {
    return prepareFogDocument(await FogClass.load({ scene, user }), user);
}

/** The v14 schema has a `level` field on FogExploration. Earlier versions do not. */
function fogHasLevels(FogClass: any): boolean {
    const fields = FogClass?.schema?.fields;
    return !!fields && "level" in fields;
}

function fogRefId(ref: any): string {
    return String(ref?.id ?? ref ?? "");
}

/**
 * All records of one user on one scene. v14 stores one record for each level,
 * and load() matches only scene._view, which is null off the viewed scene.
 * There the records come from the server directly.
 */
async function loadFogExplorations(FogClass: any, scene: any, user: any): Promise<any[]> {
    if (!fogHasLevels(FogClass) || scene?._view) {
        const doc = await loadFogExploration(FogClass, scene, user);
        return doc ? [doc] : [];
    }
    const sceneId = String(scene.id);
    const userId = String(user.id);
    const found: any[] = await FogClass.database.get(FogClass, { query: { scene: sceneId, user: userId } });
    const docs = (found ?? []).filter((d: any) =>
        d?.id && fogRefId(d.user) === userId && fogRefId(d.scene) === sceneId);
    // A write needs the record in the collection.
    const collection = fogCollection();
    if (typeof collection?.set === "function") {
        for (const doc of docs) collection.set(doc.id, doc);
    }
    return docs;
}

/** The level for a new record. Never null where the schema has `level`. */
function fogCreateLevel(scene: any): string {
    const level = scene?._view ?? scene?.initialLevel?.id;
    if (!level) throw new Error(`Scene ${scene?.id} has no level to store fog for`);
    return String(level);
}

/**
 * canvas.fog.reset() only emits resetFog and returns before the server deletes
 * anything, so a request that follows it would still read the doomed records.
 */
async function waitForFogReset(FogClass: any, scene: any, users: any[], timeoutMs = 3000): Promise<string[]> {
    const deadline = Date.now() + timeoutMs;
    let remaining: string[] = [];
    while (Date.now() < deadline) {
        remaining = [];
        for (const user of users) {
            try {
                if (await loadFogExploration(FogClass, scene, user)) remaining.push(String(user.id));
            } catch {
                // A record that cannot be read here cannot be waited for.
            }
        }
        if (remaining.length === 0) return remaining;
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    ModuleLogger.warn(`Fog for scene ${scene?.id} was still stored ${timeoutMs}ms after the reset`);
    return remaining;
}

function resolveFogScene(data: any): any {
    return requireScene(data, { fallback: ["viewed", "canvas"] },
        "No scene is currently being viewed. Pass sceneId to target a specific scene.");
}

/** An absent list means every user. Returns User DOCUMENTS, not ids (see below). */
function resolveFogUsers(users: any): { users: any[]; failed: { identifier: string; error: string }[] } {
    const failed: { identifier: string; error: string }[] = [];
    if (!Array.isArray(users) || users.length === 0) {
        return { users: (game.users?.contents ?? []).filter((u: any) => u?.id), failed };
    }
    const resolved: any[] = [];
    for (const identifier of users) {
        const u = resolveUser(String(identifier));
        if (u?.id) resolved.push(u);
        else failed.push({ identifier: String(identifier), error: `User not found: ${identifier}` });
    }
    if (resolved.length === 0) {
        throw new Error(`No users resolved from: ${users.join(", ")}`);
    }
    return { users: resolved, failed };
}

/**
 * `cleared` has the ids of users whose fog actually had something to clear.
 *
 * FogExploration.load({scene, user}) needs DOCUMENTS, not id strings: v12 reads
 * scene?.id and user?.id, v13 and v14 read user.isSelf/user.id. An id string
 * silently yields null ("explored nothing").
 */
async function deleteFogExploration(
    scene: any,
    users: any[]
): Promise<{ cleared: string[]; failed: { identifier: string; error: string }[] }> {
    const FogClass = getFogExplorationClass();
    if (!FogClass || typeof FogClass.load !== "function") {
        throw new Error("FogExploration is not available in this Foundry version");
    }

    const cleared: string[] = [];
    const failed: { identifier: string; error: string }[] = [];
    for (const user of users) {
        const userId = String(user?.id ?? "");
        try {
            const docs = await loadFogExplorations(FogClass, scene, user);
            if (docs.length === 0) continue;
            for (const doc of docs) await doc.delete();
            cleared.push(userId);
        } catch (err) {
            // One user's missing/locked record must not abort the rest.
            ModuleLogger.warn(`Could not reset fog for user ${userId}:`, err);
            failed.push({ identifier: userId, error: (err as Error)?.message ?? String(err) });
        }
    }
    return { cleared, failed };
}

router.addHandledRoute({
    actionType: "reset-fog",
    handler: async (data, { user }) => {
        ModuleLogger.info(`Received reset-fog request`);

        // Destructive: wipes exploration the players earned.
        if (user) {
            assertGM(user, "reset fog of war");
        }

        const scene = resolveFogScene(data);
        const { users: fogUsers, failed } = resolveFogUsers(data.users);
        const userIds = fogUsers.map((u: any) => String(u.id));
        const allUsers = !Array.isArray(data.users) || data.users.length === 0;

        let cleared: string[] = [];
        let method: "canvas" | "documents" = "documents";
        let deleteFailed = false;

        await runFogWrite(String(scene.id), async () => {
            // Read here: the GM can open a different scene during the wait in the chain.
            const viewed = (canvas as any)?.ready && (canvas as any)?.scene?.id === scene.id;
            if (viewed && allUsers && typeof (canvas as any)?.fog?.reset === "function") {
                // Fast path: reset() also refreshes every client's canvas, but it only
                // emits the request, so wait: a reset-then-reveal caller must not race it.
                await (canvas as any).fog.reset();
                const FogClass = getFogExplorationClass();
                const stored = FogClass && typeof FogClass.load === "function"
                    ? await waitForFogReset(FogClass, scene, fogUsers)
                    : [];
                for (const id of stored) {
                    failed.push({ identifier: id, error: "The fog record was still stored 3 seconds after the reset" });
                }
                cleared = userIds.filter(id => !stored.includes(id));
                deleteFailed = stored.length > 0;
                method = "canvas";
            } else {
                const result = await deleteFogExploration(scene, fogUsers);
                cleared = result.cleared;
                failed.push(...result.failed);
                deleteFailed = result.failed.length > 0;
                method = "documents";
                if (viewed) {
                    await refreshLocalFog();
                }
                // A viewer that keeps a deleted record cannot save its fog.
                if (cleared.length > 0) emitFogRefresh(String(scene.id));
            }
        });

        return {
            sceneId: scene.id,
            sceneName: scene.name,
            users: allUsers ? null : userIds,
            cleared,
            failed,
            method,
            // False only when a delete failed and no fog was cleared.
            reset: cleared.length > 0 || !deleteFailed
        };
    }
});

// --- Region editing (fog-reveal / fog-hide) ---

/** A region in scene coordinates: a polygon of 3 or more points, or a circle. */
export type FogRegion =
    | { kind: "polygon"; points: { x: number; y: number }[] }
    | { kind: "circle"; x: number; y: number; radius: number };

/** Exactly one of 'polygon' or 'circle' is required. */
function parseFogRegion(data: any): FogRegion {
    const hasPolygon = data?.polygon !== undefined && data?.polygon !== null;
    const hasCircle = data?.circle !== undefined && data?.circle !== null;
    if (hasPolygon && hasCircle) throw new Error("Give one region only: 'polygon' or 'circle', not both");
    if (!hasPolygon && !hasCircle) throw new Error("A region is required: give 'polygon' or 'circle'");
    if (hasPolygon) {
        if (!Array.isArray(data.polygon) || data.polygon.length < 3) {
            throw new Error("'polygon' must contain 3 or more points");
        }
        const points = data.polygon.map((p: any) => {
            const x = Number(p?.x);
            const y = Number(p?.y);
            if (!Number.isFinite(x) || !Number.isFinite(y)) {
                throw new Error("Each polygon point must contain a numeric 'x' and 'y'");
            }
            return { x, y };
        });
        return { kind: "polygon", points };
    }
    const x = Number(data.circle?.x);
    const y = Number(data.circle?.y);
    const radius = Number(data.circle?.radius);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("'circle' must contain a numeric 'x' and 'y'");
    if (!Number.isFinite(radius) || radius <= 0) throw new Error("'circle' must contain a 'radius' more than 0");
    return { kind: "circle", x, y, radius };
}

/** Injectable because jsdom cannot decode an image or encode webp. */
export interface FogCanvasFactory {
    createCanvas(width: number, height: number): any;
    loadImage(src: string): Promise<any>;
}

const defaultFogCanvasFactory: FogCanvasFactory = {
    createCanvas(width: number, height: number) {
        const el = document.createElement("canvas");
        el.width = width;
        el.height = height;
        return el;
    },
    loadImage(src: string) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = () => reject(new Error("Could not decode the stored fog image"));
            img.src = src;
        });
    }
};

let fogCanvasFactory: FogCanvasFactory = defaultFogCanvasFactory;

/** Test seam: replace the canvas/image implementations. Pass null to restore. */
export function setFogCanvasFactory(factory: FogCanvasFactory | null): void {
    fogCanvasFactory = factory ?? defaultFogCanvasFactory;
}

/**
 * Repaints one region of a stored fog image. Returns the new data URI.
 *
 * `explored` is a base64 image of the scene rect (sceneX/sceneY, sceneWidth x
 * sceneHeight), downscaled to a longest side of 4096. The shader reads the red
 * channel (red >= 0.15 = explored), so an offscreen 2D canvas can repaint a
 * region in white (explored) or black (unexplored) and write it back the way
 * canvas.fog.save() does ({loadFog: false}). Geometry is identical on v12-v14,
 * and the sprite stretches to the scene rect on load, so small size drift is
 * harmless.
 */
async function paintFogRegion(
    scene: any,
    explored: string | null,
    region: FogRegion,
    action: "reveal" | "hide"
): Promise<string> {
    const d = scene?.dimensions;
    const sceneX = Number(d?.sceneX);
    const sceneY = Number(d?.sceneY);
    const sceneWidth = Number(d?.sceneWidth);
    const sceneHeight = Number(d?.sceneHeight);
    if (![sceneX, sceneY, sceneWidth, sceneHeight].every(Number.isFinite) || sceneWidth <= 0 || sceneHeight <= 0) {
        throw new Error(`Scene dimensions are not available for scene ${scene?.id}`);
    }

    const maxDim = Math.max(sceneWidth, sceneHeight);
    const res = maxDim > 4096 ? 4096 / maxDim : 1;
    const width = Math.max(1, Math.round(sceneWidth * res));
    const height = Math.max(1, Math.round(sceneHeight * res));

    const canvasEl = fogCanvasFactory.createCanvas(width, height);
    const ctx = canvasEl.getContext("2d");
    if (!ctx) throw new Error("Could not get a 2D canvas context for fog painting");

    // Black ground = unexplored.
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, width, height);

    // Stretch the stored exploration over it, forgiving size drift.
    if (explored) {
        const img = await fogCanvasFactory.loadImage(explored);
        ctx.drawImage(img, 0, 0, width, height);
    }

    ctx.fillStyle = action === "reveal" ? "#ffffff" : "#000000";
    ctx.beginPath();
    if (region.kind === "circle") {
        ctx.arc((region.x - sceneX) * res, (region.y - sceneY) * res, region.radius * res, 0, Math.PI * 2);
    } else {
        const [first, ...rest] = region.points;
        ctx.moveTo((first.x - sceneX) * res, (first.y - sceneY) * res);
        for (const p of rest) ctx.lineTo((p.x - sceneX) * res, (p.y - sceneY) * res);
        ctx.closePath();
    }
    ctx.fill();

    // Foundry saves webp q0.8, but a browser without webp encode support silently
    // returns PNG. Ask for PNG explicitly so the fallback is deterministic.
    let out = canvasEl.toDataURL("image/webp", 0.8);
    if (typeof out !== "string" || !out.startsWith("data:image/webp")) {
        out = canvasEl.toDataURL("image/png");
    }
    return out;
}

/**
 * Reveal creates a document for a user without one. Hide only edits existing ones.
 *
 * Foundry does not broadcast FogExploration writes, and a viewer's next debounced
 * canvas.fog.save() would clobber the edit from its stale in-memory texture. So:
 * flush this client's pending save first, reload after, and emit "fog-refresh" on
 * the module socket channel after the write of each user, so other viewers reload
 * from the database before their next save. On v14 in SHARED fog mode the server
 * merges the player records, so a reveal for one user shows for all.
 */
async function applyFogRegion(
    scene: any,
    users: any[],
    region: FogRegion,
    action: "reveal" | "hide"
): Promise<{ usersUpdated: string[]; usersCreated: string[]; failed: { user: string; error: string }[] }> {
    const FogClass = getFogExplorationClass();
    if (!FogClass || typeof FogClass.load !== "function") {
        throw new Error("FogExploration is not available in this Foundry version");
    }

    const usersUpdated: string[] = [];
    const usersCreated: string[] = [];
    const failed: { user: string; error: string }[] = [];

    const createFor = async (userId: string, explored: string, level?: string) => {
        if (typeof FogClass.create !== "function") {
            throw new Error("FogExploration.create is not available in this Foundry version");
        }
        const extras = fogHasLevels(FogClass) ? { level: level || fogCreateLevel(scene) } : {};
        await FogClass.create({
            scene: scene.id,
            user: userId,
            explored,
            timestamp: Date.now(),
            ...extras
        }, { loadFog: false });
    };

    for (const user of users) {
        const userId = String(user?.id ?? "");
        const writesBefore = usersUpdated.length + usersCreated.length;
        try {
            // Documents, not ids. See the note above deleteFogExploration.
            const docs = await loadFogExplorations(FogClass, scene, user);
            if (docs.length === 0) {
                if (action === "hide") continue;
                const level = fogHasLevels(FogClass) ? fogCreateLevel(scene) : undefined;
                await createFor(userId, await paintFogRegion(scene, null, region, action), level);
                usersCreated.push(userId);
                emitFogRefresh(String(scene.id));
                continue;
            }
            let updated = false;
            let created = false;
            for (const doc of docs) {
                const explored = await paintFogRegion(scene, doc.explored ?? null, region, action);
                try {
                    await doc.update({ explored, timestamp: Date.now() }, { loadFog: false });
                    updated = true;
                } catch (err) {
                    // A reset can drop the document while the region is painted.
                    if (isCollectedFogDocument(doc)) throw err;
                    if (action === "hide") continue;
                    await createFor(userId, explored, doc.level);
                    created = true;
                }
            }
            if (updated) usersUpdated.push(userId);
            else if (created) usersCreated.push(userId);
        } catch (err) {
            // One user's failure must not abort the rest.
            ModuleLogger.warn(`Could not ${action} fog region for user ${userId}:`, err);
            failed.push({ user: userId, error: (err as Error)?.message ?? String(err) });
        }
        // Not one time after the loop: a save of this user in that window drops the edit.
        if (usersUpdated.length + usersCreated.length > writesBefore) emitFogRefresh(String(scene.id));
    }
    return { usersUpdated, usersCreated, failed };
}

/**
 * On v14, load() answers this user from the collection, and the server does not
 * send the GM write to this client. Remove the local copy so that load() asks
 * the server. This is not a database delete. v12 and v13 always ask the server.
 */
function dropCachedFog(sceneId: string): void {
    if (!fogHasLevels(getFogExplorationClass())) return;
    const collection = fogCollection();
    if (typeof collection?.filter !== "function" || typeof collection.delete !== "function") return;
    const userId = String((game as any).user?.id ?? "");
    const cached: any[] = collection.filter((d: any) =>
        fogRefId(d?.user) === userId && fogRefId(d?.scene) === sceneId);
    for (const doc of cached) collection.delete(doc.id);
}

/**
 * Reload fog from the database when a GM broadcasts an edit to the viewed scene.
 * senderId comes from the Foundry server, so a player cannot forge the broadcast.
 */
export async function handleFogRefresh(data: any, senderId?: string): Promise<void> {
    if (data?.type !== "fog-refresh") return;
    if (!isGMSocketSender(senderId)) return;
    if (!(canvas as any)?.ready || (canvas as any)?.scene?.id !== data.sceneId) return;
    dropCachedFog(String(data.sceneId));
    await refreshLocalFog();
}

// Registered on every client, GM or not: all of them must reload.
Hooks.once("ready", () => {
    (game.socket as any)?.on(`module.${moduleId}`, (data: any, senderId?: string) => {
        void handleFogRefresh(data, senderId);
    });
});

/** fog-reveal and fog-hide differ only in the paint color. */
function addFogRegionRoute(action: "reveal" | "hide"): void {
    const actionType = action === "reveal" ? "fog-reveal" : "fog-hide";
    const resultType = `${actionType}-result`;

    router.addHandledRoute({
        actionType,
        resultType,
        handler: async (data, { user }) => {
            ModuleLogger.info(`Received ${actionType} request`);

            if (user) {
                assertGM(user, `${action} fog of war regions`);
            }

            const scene = resolveFogScene(data);
            const region = parseFogRegion(data);
            const { users: fogUsers, failed: unresolved } = resolveFogUsers(data.users);

            const { usersUpdated, usersCreated, failed } = await runFogWrite(String(scene.id), async () => {
                const viewed = (canvas as any)?.ready && (canvas as any)?.scene?.id === scene.id;

                // Flush the debounced save first, or it lands after the edit and
                // overwrites it from the in-memory texture.
                if (viewed && typeof (canvas as any)?.fog?.save === "function") {
                    await (canvas as any).fog.save();
                }

                const result = await applyFogRegion(scene, fogUsers, region, action);

                if (viewed && result.usersUpdated.length + result.usersCreated.length > 0) {
                    await refreshLocalFog();
                }
                return result;
            });

            return {
                sceneId: scene.id,
                sceneName: scene.name,
                action,
                usersUpdated,
                usersCreated,
                failed: [
                    ...unresolved.map(f => ({ user: f.identifier, error: f.error })),
                    ...failed
                ]
            };
        }
    });
}

addFogRegionRoute("reveal");
addFogRegionRoute("hide");
