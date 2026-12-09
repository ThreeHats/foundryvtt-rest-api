import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { hasPermission, canUserSeeNote } from "../../utils/permissions";
import { requireScene, ResolveSceneOptions } from "../../utils/scenes";
import { isPlayerVisionToken } from "../../utils/sceneTokens";
import { canUserSeeCanvasDocument, isAuthor } from "./canvas";

export const router = new Router("sceneImageRouter");

// A capture moves the canvas view, so only one can run at a time.
let screenshotLock: Promise<void> = Promise.resolve();

function withScreenshotLock<T>(fn: () => Promise<T>): Promise<T> {
    let resolve: () => void;
    const prev = screenshotLock;
    screenshotLock = new Promise(r => { resolve = r; });
    return prev.then(fn).finally(() => resolve!());
}

/** `active` restricts the fallback to the player-facing active scene. */
const IMAGE_SCENE: ResolveSceneOptions = { flags: ["active"], fallback: ["viewed", "active", "canvas"] };

/**
 * The Foundry rule for the scenes a user can view: the active scene, the scene
 * the GM pulled the user to, and a scene with LIMITED or more. Foundry gives no
 * explicit ownership for the active scene. An unclaimed request passes.
 */
function assertSceneViewPermission(scene: any, user: User | null): void {
    if (!user) return;
    if (scene.active === true) return;
    if ((user as any).viewedScene === scene.id) return;
    if (hasPermission(scene, user, "LIMITED")) return;
    throw new Error(`User '${user.name}' does not have permission to view scene '${scene.name}'`);
}

// CONST.TOKEN_DISPLAY_MODES and CONST.TOKEN_DISPOSITIONS.SECRET, v12-v14.
const DISPLAY_CONTROL = 10;
const DISPLAY_OWNER = 40;
const DISPLAY_ALWAYS = 50;
const DISPOSITION_SECRET = -2;

/** `tokens` as ids, uuids or names, in a list or a comma-separated string. */
function parseTokenList(raw: unknown): string[] {
    const list = typeof raw === "string" ? raw.split(",") : Array.isArray(raw) ? raw : [];
    return list.map((s: any) => String(s).trim()).filter(Boolean);
}

function matchNamedTokens(placeables: any[], names: string[]): any[] {
    const wanted = new Set(names.map(s => s.toLowerCase()));
    return placeables.filter((t: any) =>
        wanted.has(String(t.id).toLowerCase())
        || wanted.has(String(t.document?.uuid).toLowerCase())
        || wanted.has(String(t.name).toLowerCase()));
}

/** A synthetic token actor matches by its uuid, a linked actor by its id. A claimed
 * non-GM with no OBSERVER on the actor gets the error of an unknown actor. */
function matchActorTokens(placeables: any[], actorUuid: string, user: User | null): any[] {
    let actor: any = null;
    try {
        actor = (globalThis as any).fromUuidSync?.(actorUuid) ?? null;
    } catch (_) {
        /* An unparsable uuid is an unknown actor. */
    }
    actor ??= placeables.find((t: any) => t.actor?.uuid === actorUuid)?.actor ?? null;
    if (actor?.documentName !== "Actor" || (user && !user.isGM && !hasPermission(actor, user, "OBSERVER"))) {
        throw new Error(`Actor not found: ${actorUuid}`);
    }
    return placeables.filter((t: any) =>
        t.actor?.uuid === actorUuid || (t.document?.actorLink && t.actor?.id === actor.id));
}

function tokenHasSight(token: any): boolean {
    return !!(token.hasSight ?? token.document?.sight?.enabled);
}

interface CapturePlan {
    /** False keeps the selection of the GM client as it is. */
    select: boolean;
    tokens: any[];
    /** The claimed non-GM user whose view the render shows. */
    viewer: User | null;
}

/**
 * `actorUuid` wins over `tokens`, and `tokens` over `userId`. For a claimed non-GM,
 * every selected token must be one that Foundry gives that user as a vision source.
 */
function planCaptureTokens(data: any, user: User | null, scene: any): CapturePlan {
    const placeables: any[] = (canvas as any)?.tokens?.placeables ?? [];
    const viewer = user && !user.isGM ? user : null;
    const names = parseTokenList(data.tokens);

    let tokens: any[] | null = null;
    if (data.actorUuid) tokens = matchActorTokens(placeables, String(data.actorUuid), user);
    else if (names.length) tokens = matchNamedTokens(placeables, names);

    if (!viewer) {
        // A claimed GM gets the full view, thus the capture releases the selection.
        if (tokens === null) return { select: !!user, tokens: [], viewer: null };
        if (!tokens.length) throw new Error("No matching token on the scene");
        return { select: true, tokens, viewer: null };
    }

    tokens = (tokens ?? placeables).filter((t: any) => isPlayerVisionToken(t, viewer));
    // With no token vision, Foundry shows the whole map to a player.
    if (scene.tokenVision && !tokens.some(tokenHasSight)) {
        throw new Error("No token of this user on the scene can see.");
    }
    return { select: true, tokens, viewer };
}

// Public perception manager, v11-v14.
function refreshPerception(): void {
    try {
        (canvas as any)?.perception?.update?.({
            initializeVision: true,
            refreshLighting: true,
            refreshOcclusion: true,
        });
    } catch (_) {
        /* Unavailable: capture the current state instead. */
    }
}

/** The ticker applies the flags, and a hidden browser tab stops the ticker. v12-v14. */
function applyPerception(): void {
    try {
        (canvas as any)?.perception?.applyRenderFlags?.();
    } catch (_) {
        /* Unavailable: the ticker applies the flags. */
    }
}

/**
 * A render with no active vision source shows the GM view. Thus a player capture
 * on a token-vision scene stops unless a selected token has one. v12-v14.
 */
function assertPlayerVision(c: any, tokens: any[]): void {
    const sources: any[] = Array.from(c?.effects?.visionSources?.values?.() ?? []);
    if (sources.some((s: any) => s?.active === true && tokens.includes(s.object))) return;
    throw new Error("The vision of the tokens of this user is not active on the GM client. The capture cannot show the view of this user.");
}

/**
 * Token#control gives false and selects nothing while a layer other than Tokens is
 * active on the GM client, and while the GM measures with the ruler. v12-v14.
 */
function assertTokensSelected(tokens: any[]): void {
    const controlled: any[] = (canvas as any)?.tokens?.controlled ?? [];
    if (tokens.every((t: any) => controlled.includes(t))) return;
    throw new Error("The GM client cannot select the tokens of this user now: the Tokens layer is not active, or the GM uses the ruler. "
        + "The capture cannot show the view of this user.");
}

/** A change of the scene or of the selection during a capture gives a different view. The capture stops. */
function assertCaptureState(c: any, scene: any, tokens: any[]): void {
    const controlled: any[] = c?.tokens?.controlled ?? [];
    // With no token vision, the selection does not change what the player sees.
    const sameSelection = !scene.tokenVision
        || (controlled.length === tokens.length && tokens.every((t: any) => controlled.includes(t)));
    if (c?.scene?.id === scene.id && sameSelection) return;
    throw new Error("The scene or the token selection of the GM client changed during the capture. Try again.");
}

interface TokenSelection {
    /** True when the request asked for a perspective and this changed the selection. */
    active: boolean;
    prevControlledIds: string[];
    /** Undoes the stop on the fog commit of the GM client. */
    resumeFogCommit: () => void;
}

const NO_SELECTION: TokenSelection = { active: false, prevControlledIds: [], resumeFogCommit: () => {} };

/**
 * A selected token with sight makes the GM client commit its vision into the fog
 * exploration of the GM, and save that record. The stop keeps the record as it was.
 */
function stopFogCommit(c: any): () => void {
    const fog = c?.fog;
    if (!fog || typeof fog.commit !== "function") return () => {};
    const own = Object.prototype.hasOwnProperty.call(fog, "commit");
    const prev = fog.commit;
    fog.commit = () => {};
    return () => {
        if (own) fog.commit = prev;
        else delete fog.commit;
    };
}

/** Returns the previous selection for {@link restoreTokenSelection}. */
async function selectCaptureTokens(plan: CapturePlan): Promise<TokenSelection> {
    const layer = (canvas as any)?.tokens;
    if (!plan.select || !layer) return NO_SELECTION;

    const prevControlledIds: string[] = layer.controlled?.map((t: any) => t.id) ?? [];
    const resumeFogCommit = stopFogCommit(canvas);
    layer.releaseAll();
    plan.tokens.forEach((t: any) => t.control({ releaseOthers: false }));
    refreshPerception();
    applyPerception();
    // Let vision and fog settle before the capture reads the render.
    await new Promise(r => setTimeout(r, 120));
    return { active: true, prevControlledIds, resumeFogCommit };
}

/** Runs in a `finally`, so it must never throw. */
function restoreTokenSelection(selection: TokenSelection): void {
    if (!selection.active) return;
    try {
        const layer = (canvas as any)?.tokens;
        if (!layer) return;
        layer.releaseAll();
        for (const id of selection.prevControlledIds) {
            const t = layer.get?.(id);
            if (t) t.control({ releaseOthers: false });
        }
        refreshPerception();
    } catch (error) {
        ModuleLogger.error(`Failed to restore token selection after capture:`, error);
    } finally {
        selection.resumeFogCommit();
    }
}

/** Display object -> its `visible` value before the capture. */
type HiddenObjects = Map<any, boolean>;

function hideObject(hidden: HiddenObjects, obj: any): void {
    if (!obj || obj.visible === undefined) return;
    if (!hidden.has(obj)) hidden.set(obj, obj.visible);
    obj.visible = false;
}

function restoreHiddenObjects(hidden: HiddenObjects): void {
    for (const [obj, prev] of hidden) {
        try {
            obj.visible = prev;
        } catch (_) {
            /* A display object destroyed during the capture has nothing to restore. */
        }
    }
}

/**
 * With `hideOverlays`, hides weather, effects, the HUD and the controls. Fog and
 * vision go too, except in a perspective render. A perspective render always hides
 * the HUD and the controls of the GM.
 */
function hideOverlayLayers(c: any, hidden: HiddenObjects, hideOverlays: boolean, showGrid: boolean, perspective: boolean): void {
    if (perspective) {
        hideObject(hidden, c.controls);
        hideObject(hidden, c.hud);
    }
    if (!hideOverlays) return;

    if (!perspective) {
        hideObject(hidden, c.visibility);
        hideObject(hidden, c.fog);
    }
    hideObject(hidden, c.weather);
    hideObject(hidden, c.effects);
    hideObject(hidden, c.controls);
    hideObject(hidden, c.hud);
    if (!showGrid) {
        hideObject(hidden, c.interface);
        hideObject(hidden, c.grid);
    }
}

/** The Foundry `_canViewMode` rule with no pointer: a hover mode never shows. */
function canViewMode(mode: number | undefined, owner: boolean, controlled: boolean): boolean {
    if (mode === DISPLAY_ALWAYS) return true;
    if (mode === DISPLAY_OWNER) return owner;
    if (mode === DISPLAY_CONTROL) return controlled;
    return false;
}

/**
 * Hides what the GM client draws and the viewer does not see: hidden tokens,
 * tiles, drawings and templates, notes and regions the viewer cannot see, the
 * wall, light and sound objects of the active GM layer, and the token
 * names, bars and effects that the display modes or the secret disposition keep
 * from the viewer. Foundry can show these again on a refresh, thus the capture
 * calls this before each render.
 */
function hidePlayerHiddenObjects(c: any, hidden: HiddenObjects, viewer: User): void {
    const controlled = new Set<any>(c.tokens?.controlled ?? []);
    for (const t of c.tokens?.placeables ?? []) {
        const doc = t.document;
        if (doc?.hidden) {
            hideObject(hidden, t);
            hideObject(hidden, t.mesh);
            continue;
        }
        const owner = hasPermission(doc, viewer, "OWNER");
        const isControlled = owner && controlled.has(t);
        const secret = doc?.disposition === DISPOSITION_SECRET && !hasPermission(doc, viewer, "OBSERVER");
        if (secret || !canViewMode(doc?.displayName, owner, isControlled)) hideObject(hidden, t.nameplate);
        if (secret || !t.actor || !canViewMode(doc?.displayBars, owner, isControlled)) hideObject(hidden, t.bars);
        if (secret || !isControlled) hideObject(hidden, t.border);
        if (secret) {
            hideObject(hidden, t.effects);
            hideObject(hidden, t.tooltip);
        }
    }
    for (const tile of c.tiles?.placeables ?? []) {
        if (!tile.document?.hidden) continue;
        hideObject(hidden, tile);
        hideObject(hidden, tile.mesh);
    }
    for (const layer of [c.drawings, c.templates]) {
        for (const p of layer?.placeables ?? []) {
            if (!p.document?.hidden || isAuthor(p.document, viewer)) continue;
            hideObject(hidden, p);
            hideObject(hidden, p.shape);
            // The grid highlight of a template is on the interface layer.
            if (p.highlightId) hideObject(hidden, c.interface?.grid?.getHighlightLayer?.(p.highlightId));
        }
    }
    for (const note of c.notes?.placeables ?? []) {
        if (!canUserSeeNote(note.document, viewer)) hideObject(hidden, note);
    }
    for (const region of c.regions?.placeables ?? []) {
        if (!canUserSeeCanvasDocument(region.document, "regions", viewer)) hideObject(hidden, region);
    }
    // The GM client draws the objects of its active layer. A player has none of these layers.
    for (const layer of [c.walls, c.lighting, c.sounds]) hideObject(hidden, layer?.objects);
}

export interface CaptureResult {
    imageData: string;
    width: number;
    height: number;
}

function encodeCanvasElement(cnv: HTMLCanvasElement, fmt: string, qual: number): string {
    return fmt === "jpeg" ? cnv.toDataURL("image/jpeg", qual) : cnv.toDataURL("image/png");
}

/** Exactly what the browser currently shows. */
async function captureViewport(c: any, fmt: string, qual: number, beforeRender?: () => void): Promise<CaptureResult> {
    const renderer = c.app?.renderer;
    if (!renderer) throw new Error("Canvas renderer not available");
    const stage = c.app?.stage;
    if (!stage) throw new Error("Canvas stage not available");
    if (!renderer.extract) throw new Error("PixiJS extract plugin not available");

    beforeRender?.();
    renderer.render(stage);
    const viewCanvas = renderer.extract.canvas();
    return {
        imageData: encodeCanvasElement(viewCanvas, fmt, qual),
        width: viewCanvas.width,
        height: viewCanvas.height,
    };
}

/**
 * Pans across the scene capturing screen-sized tiles at scale 1, stitches them at
 * native resolution, then crops. Restores the original pan and zoom in a `finally`.
 */
async function captureFullScene(
    c: any, scene: any, fmt: string, qual: number,
    reqWidth?: number, reqHeight?: number, beforeRender?: () => void,
): Promise<CaptureResult> {
    const renderer = c.app?.renderer;
    if (!renderer) throw new Error("Canvas renderer not available");
    const stage = c.app?.stage;
    if (!stage) throw new Error("Canvas stage not available");
    if (!renderer.extract) throw new Error("PixiJS extract plugin not available");

    const canvasStage = c.stage;
    const savedView = {
        pivotX: canvasStage.pivot.x, pivotY: canvasStage.pivot.y,
        scale: canvasStage.scale.x,
    };

    try {
        const d = scene.dimensions;
        const sceneRect = d.sceneRect ?? d.rect ?? {
            x: d.sceneX ?? 0,
            y: d.sceneY ?? 0,
            width: d.sceneWidth ?? d.width ?? 1000,
            height: d.sceneHeight ?? d.height ?? 1000,
        };

        const outWidth = reqWidth || sceneRect.width;
        const outHeight = reqHeight || sceneRect.height;

        // At scale 1 each tile covers exactly one screen of scene pixels.
        const tileW = renderer.width;
        const tileH = renderer.height;
        const cols = Math.ceil(sceneRect.width / tileW);
        const rows = Math.ceil(sceneRect.height / tileH);

        ModuleLogger.info(`Screenshot: renderer=${tileW}x${tileH}, scene=${sceneRect.width}x${sceneRect.height}, tiles=${cols}x${rows}=${cols * rows}`);

        const stitchCanvas = document.createElement("canvas");
        stitchCanvas.width = sceneRect.width;
        stitchCanvas.height = sceneRect.height;
        const stitchCtx = stitchCanvas.getContext("2d")!;

        for (let row = 0; row < rows; row++) {
            for (let col = 0; col < cols; col++) {
                const tileCenterX = sceneRect.x + col * tileW + tileW / 2;
                const tileCenterY = sceneRect.y + row * tileH + tileH / 2;

                c.pan({ x: tileCenterX, y: tileCenterY, scale: 1 });
                // Let fog and visibility settle.
                await new Promise(resolve => setTimeout(resolve, 50));
                beforeRender?.();
                renderer.render(stage);

                const tileCanvas = renderer.extract.canvas();
                stitchCtx.drawImage(tileCanvas, 0, 0, tileW, tileH, col * tileW, row * tileH, tileW, tileH);
            }
        }

        // Crop from the center.
        if (outWidth !== sceneRect.width || outHeight !== sceneRect.height) {
            const cropX = Math.round((sceneRect.width - outWidth) / 2);
            const cropY = Math.round((sceneRect.height - outHeight) / 2);
            const cropCanvas = document.createElement("canvas");
            cropCanvas.width = outWidth;
            cropCanvas.height = outHeight;
            const cropCtx = cropCanvas.getContext("2d")!;
            cropCtx.drawImage(stitchCanvas, cropX, cropY, outWidth, outHeight, 0, 0, outWidth, outHeight);
            return { imageData: encodeCanvasElement(cropCanvas, fmt, qual), width: outWidth, height: outHeight };
        }

        return { imageData: encodeCanvasElement(stitchCanvas, fmt, qual), width: outWidth, height: outHeight };
    } finally {
        try {
            c.pan({ x: savedView.pivotX, y: savedView.pivotY, scale: savedView.scale });
        } catch (_) {
            /* The view restore is optional. */
        }
    }
}

/** The server gave an answer for the image, and the answer is not OK. */
export class ImageResponseError extends Error {}

async function fetchImageAsBase64(src: string): Promise<{ imageData: string; mimeType: string }> {
    const response = await fetch(src);
    if (!response.ok) throw new ImageResponseError(`HTTP ${response.status}`);
    const blob = await response.blob();
    const reader = new FileReader();
    const imageData = await new Promise<string>((resolve, reject) => {
        reader.onloadend = () => resolve(reader.result as string);
        reader.onerror = () => reject(new Error("Could not read image data"));
        reader.readAsDataURL(blob);
    });
    return { imageData, mimeType: blob.type };
}

// A larger render can go past the texture limit of the GPU.
const OFFSCREEN_MAX_SIDE = 4096;

/** What an offscreen render shows. The response sends this text as `note`. */
export const OFFSCREEN_NOTE = "Offscreen render of a scene that the GM client does not show: "
    + "background, foreground and visible tiles only. No tokens, lighting, fog, walls, drawings or notes.";

/**
 * Renders a scene that the GM client does not show, with Scene#createThumbnail
 * (v12-v14). The method draws the background, the foreground and the tiles that
 * are not hidden into an offscreen texture. The canvas view does not change.
 */
async function captureOffscreenScene(scene: any, fmt: string, qual: number, reqWidth?: number, reqHeight?: number): Promise<CaptureResult> {
    if (typeof scene.createThumbnail !== "function") {
        throw new Error(`Scene '${scene.name}' is not the currently viewed scene, and this Foundry version cannot render it offscreen. Switch to it first.`);
    }
    const d = scene.dimensions ?? scene.getDimensions?.() ?? {};
    const sceneWidth = d.sceneWidth || d.width || 1000;
    const sceneHeight = d.sceneHeight || d.height || 1000;
    for (const side of [reqWidth, reqHeight]) {
        if (side && !(Number.isFinite(side) && side > 0)) throw new Error("'width' and 'height' must be positive numbers");
    }
    // One side alone keeps the shape of the scene.
    let width = reqWidth || (reqHeight ? sceneWidth * reqHeight / sceneHeight : sceneWidth);
    let height = reqHeight || (reqWidth ? sceneHeight * reqWidth / sceneWidth : sceneHeight);
    const scale = Math.min(1, OFFSCREEN_MAX_SIDE / Math.max(width, height));
    width = Math.round(width * scale);
    height = Math.round(height * scale);

    const format = fmt === "jpeg" ? "image/jpeg" : "image/png";
    const result = await scene.createThumbnail({ width, height, format, quality: qual });
    if (!result?.thumb) throw new Error(`Could not render scene '${scene.name}'`);
    return { imageData: result.thumb, width, height };
}

/** Test seam: replace these to avoid a real canvas or a real network. */
export const captureDeps = {
    captureViewport,
    captureFullScene,
    captureOffscreenScene,
    fetchImageAsBase64,
};

/**
 * With a viewer, the render shows the view of that player: the vision of the
 * selected tokens, with fog. The fog shows only the current vision. The explored
 * fog of the GM is hidden, thus an area out of vision is black, also where the
 * player explored it before. The restore is in a `finally`, so a failed capture
 * cannot leave a display object hidden.
 */
async function captureScene(scene: any, data: any, plan: CapturePlan): Promise<CaptureResult> {
    const viewer = plan.viewer;
    const fmt = data.format || "png";
    const qual = data.quality ?? 0.9;
    const c = canvas as any;

    const hidden: HiddenObjects = new Map();
    try {
        hideOverlayLayers(c, hidden, !!data.hideOverlays, !!data.showGrid, !!viewer);
        let beforeRender: (() => void) | undefined;
        if (viewer) {
            hideObject(hidden, c.fog?.sprite);
            beforeRender = () => {
                assertCaptureState(c, scene, plan.tokens);
                if (scene.tokenVision) assertPlayerVision(c, plan.tokens);
                hidePlayerHiddenObjects(c, hidden, viewer);
            };
        }
        return data.viewport
            ? await captureDeps.captureViewport(c, fmt, qual, beforeRender)
            : await captureDeps.captureFullScene(c, scene, fmt, qual, data.width, data.height, beforeRender);
    } finally {
        restoreHiddenObjects(hidden);
    }
}

router.addHandledRoute({
    actionType: "scene-screenshot",
    handler: async (data, { user }) => {
        ModuleLogger.info(`Received scene-screenshot request`);

        return withScreenshotLock(async () => {
            let selection: TokenSelection = NO_SELECTION;
            try {
                const scene = requireScene(data, IMAGE_SCENE);
                assertSceneViewPermission(scene, user);
                const mimeType = (data.format === "jpeg") ? "image/jpeg" : "image/png";

                // Do not change the scene that the GM sees. Render a scene that
                // the GM client does not show offscreen, with no tokens and no fog.
                if (canvas?.scene?.id !== scene.id) {
                    if (user && !user.isGM && scene.tokenVision) {
                        throw new Error(`Scene '${scene.name}' is not the currently viewed scene and uses token vision. `
                            + "An offscreen render has no fog, so it is not available to a player.");
                    }
                    const result = await captureDeps.captureOffscreenScene(
                        scene, data.format || "png", data.quality ?? 0.9, data.width, data.height);
                    return {
                        imageData: result.imageData,
                        mimeType,
                        width: result.width,
                        height: result.height,
                        offscreen: true,
                        note: OFFSCREEN_NOTE,
                    };
                }

                const plan = planCaptureTokens(data, user, scene);

                // Select first, so the capture renders from their perspective.
                selection = await selectCaptureTokens(plan);
                if (plan.viewer && scene.tokenVision) assertTokensSelected(plan.tokens);

                const result = await captureScene(scene, data, plan);

                return {
                    imageData: result.imageData,
                    mimeType,
                    width: result.width,
                    height: result.height,
                };
            } finally {
                restoreTokenSelection(selection);
            }
        });
    }
});

router.addHandledRoute({
    actionType: "scene-raw-image",
    handler: async (data, { user }) => {
        ModuleLogger.info(`Received scene-raw-image request`);

        const scene = requireScene(data, IMAGE_SCENE);

        // The raw background reveals the whole map, so gate it like the render.
        assertSceneViewPermission(scene, user);
        // Token vision hides the map out of sight. The full background then
        // needs OBSERVER.
        if (user && !user.isGM && scene.tokenVision && !hasPermission(scene, user, "OBSERVER")) {
            throw new Error(`User '${user.name}' does not have permission to view the full map of scene '${scene.name}'`);
        }

        // On v14 scene.background is a deprecated shim over firstLevel.background.
        // The level goes first, thus v14 logs no deprecation warning.
        const backgroundSrc = (scene as any).firstLevel?.background?.src
            || scene.background?.src
            || scene.img || null;
        if (!backgroundSrc) {
            throw new Error(`Scene '${scene.name}' has no background image`);
        }

        const info = { sceneId: scene.id, sceneName: scene.name, src: backgroundSrc };
        try {
            const fetched = await captureDeps.fetchImageAsBase64(backgroundSrc);
            return { data: { ...info, imageData: fetched.imageData, mimeType: fetched.mimeType } };
        } catch (fetchError) {
            const cause = (fetchError as Error).message;
            if (fetchError instanceof ImageResponseError) {
                throw new Error(`Could not fetch background image '${backgroundSrc}': ${cause}`);
            }
            // A host with no CORS header stops the fetch of the browser. The caller can download `src`.
            ModuleLogger.warn(`Could not fetch background image '${backgroundSrc}': ${cause}`);
            return { data: { ...info, warning: `The GM browser could not fetch the image: ${cause}` } };
        }
    }
});
