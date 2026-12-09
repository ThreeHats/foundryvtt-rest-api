/**
 * Interactive sheet sessions: keeps a sheet rendered, observes mutations, captures
 * frames with html-to-image, and dispatches input events back into it.
 */
import { toJpeg } from "html-to-image";
import { ModuleLogger } from "../../utils/logger";
import { renderAndWaitForElement, closeSheet, getSheetElement } from "../../utils/sheetCompat";
import { dispatchInput } from "./inputDispatcher";
import { inlineDocumentStyles } from "../../utils/inlineStyles";

export interface ActiveInteractiveSession {
    sessionId: string;
    sheet: any; // ActorSheet
    sheetElement: HTMLElement;
    observer: MutationObserver;
    quality: number;
    scale: number;
    state: 'preparing' | 'active' | 'closing';
    frameThrottle: number;       // min ms between mutation-triggered frames
    lastFrameTime: number;
    pendingFrame: boolean;       // dirty flag from MutationObserver
    throttleTimer: ReturnType<typeof setTimeout> | null;
    capturing: boolean;          // true while a capture is in flight
    inputDebounceTimer: ReturnType<typeof setTimeout> | null;
    inputDebounceResolvers: Array<{
        resolve: (frame: { imageData: string; width: number; height: number } | null) => void;
        reject: (error: unknown) => void;
    }>;
    cleanupStyles: (() => void) | null;
}

/** What the sessions of one sheet share. The last session to end closes or restores the sheet. */
interface SheetHold {
    sessions: Set<ActiveInteractiveSession>;
    /** False when the GM had the sheet open before the first session. */
    closeOnEnd: boolean;
    pinnedElement: HTMLElement | null;
    restoreElement: (() => void) | null;
}

const activeSessions = new Map<string, ActiveInteractiveSession>();
const sheetHolds = new Map<any, SheetHold>();

/** getBoundingClientRect() on the parent misses absolutely positioned children,
 * such as a vertical tab at left:100%. */
export function getFullBoundingBox(el: HTMLElement): { width: number; height: number } {
    const parentRect = el.getBoundingClientRect();
    let minX = parentRect.left;
    let minY = parentRect.top;
    let maxX = parentRect.right;
    let maxY = parentRect.bottom;

    const all = el.querySelectorAll('*');
    for (let i = 0; i < all.length; i++) {
        const child = all[i] as HTMLElement;
        if (!child.getBoundingClientRect) continue;
        const rect = child.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (rect.right > maxX) maxX = rect.right;
        if (rect.bottom > maxY) maxY = rect.bottom;
    }

    return {
        width: maxX - minX,
        height: maxY - minY,
    };
}

/** The scale is the pixel ratio: a large value asks the GM browser for a very large canvas.
 * A small value has no low limit: it gives a small image. */
export function clampCaptureOptions(
    quality: unknown,
    scale: unknown,
    defaultQuality: number
): { quality: number; scale: number } {
    const q = quality === undefined || quality === null ? NaN : Number(quality);
    const s = Number(scale);
    return {
        quality: Number.isFinite(q) ? Math.min(1, Math.max(0, q)) : defaultQuality,
        scale: Number.isFinite(s) && s > 0 ? Math.min(4, s) : 1,
    };
}

const PINNED_STYLE: Record<string, string> = {
    position: 'absolute',
    top: '0',
    left: '0',
    overflow: 'visible',
    width: 'auto',
    height: 'auto',
    maxWidth: 'none',
    maxHeight: 'none',
    transform: 'none',
};

/**
 * Absolute positioning stops the reposition flash and keeps the DOM layout equal
 * to the captured image. The input coordinate mapping depends on that.
 */
function pinForCapture(el: HTMLElement): () => void {
    const style = el.style as unknown as Record<string, string>;
    const saved: Record<string, string> = {};
    for (const [key, value] of Object.entries(PINNED_STYLE)) {
        saved[key] = style[key];
        style[key] = value;
    }
    return () => {
        for (const key of Object.keys(saved)) style[key] = saved[key] ?? '';
    };
}

/** One pin for each element: a second pin would save the pinned values as the original ones. */
function pinSheet(sheet: any, el: HTMLElement): void {
    const hold = sheetHolds.get(sheet);
    if (!hold || hold.pinnedElement === el) return;
    hold.pinnedElement = el;
    hold.restoreElement = pinForCapture(el);
}

async function waitForCapture(session: ActiveInteractiveSession, maxWaitMs = 5000): Promise<void> {
    const start = Date.now();
    while (session.capturing && Date.now() - start < maxWaitMs) {
        await new Promise<void>(resolve => setTimeout(resolve, 50));
    }
}

/** With skipIfBusy, a capture already in flight returns null (mutation frames).
 * Without it, the call waits for that capture to finish first (input frames).
 * `override` sets the quality and scale of this capture only. */
export async function captureFrame(
    session: ActiveInteractiveSession,
    skipIfBusy = false,
    override?: { quality: number; scale: number }
): Promise<{
    imageData: string;
    width: number;
    height: number;
} | null> {
    if (session.capturing) {
        if (skipIfBusy) return null;
        await waitForCapture(session);
    }
    session.capturing = true;
    const quality = override?.quality ?? session.quality;
    const scale = override?.scale ?? session.scale;

    try {
        // A v13 re-render can replace the DOM node.
        const currentEl = getSheetElement(session.sheet);
        if (currentEl && currentEl !== session.sheetElement) {
            session.sheetElement = currentEl;
            pinSheet(session.sheet, currentEl);

            session.observer.disconnect();
            session.observer.observe(currentEl, {
                childList: true,
                subtree: true,
                attributes: true,
                characterData: true,
            });

            if (session.cleanupStyles) session.cleanupStyles();
            session.cleanupStyles = await inlineDocumentStyles(currentEl);

            // Let the styles settle.
            await new Promise<void>(r => setTimeout(r, 50));
        }

        const el = session.sheetElement;
        const fullBox = getFullBoundingBox(el);
        const captureWidth = Math.max(el.offsetWidth, el.scrollWidth, fullBox.width);
        const captureHeight = Math.max(el.offsetHeight, el.scrollHeight, fullBox.height);

        const imageData = await toJpeg(el, {
            quality,
            pixelRatio: scale,
            cacheBust: true,
            width: captureWidth,
            height: captureHeight,
        });

        return {
            imageData,
            width: Math.round(captureWidth * scale),
            height: Math.round(captureHeight * scale),
        };
    } finally {
        session.capturing = false;
    }
}

export async function startSession(
    sessionId: string,
    actor: any,
    options: { quality?: number; scale?: number; subscribeMutations?: boolean },
    sendMessage: (msg: any) => void
): Promise<{ imageData: string; width: number; height: number } | null> {
    if (activeSessions.has(sessionId)) {
        ModuleLogger.warn(`Session ${sessionId} already exists`);
        return null;
    }

    const { quality, scale } = clampCaptureOptions(options.quality, options.scale, 0.7);

    const sheet = actor.sheet;
    if (!sheet) {
        throw new Error("Actor has no sheet");
    }
    // An actor has one sheet object, thus the sessions for one actor share it.
    let hold = sheetHolds.get(sheet);
    if (!hold) {
        hold = { sessions: new Set(), closeOnEnd: sheet.rendered !== true, pinnedElement: null, restoreElement: null };
        sheetHolds.set(sheet, hold);
    }

    const newSession: ActiveInteractiveSession = {
        sessionId,
        sheet,
        sheetElement: null as unknown as HTMLElement,
        observer: null as any,
        quality,
        scale,
        state: 'preparing',
        frameThrottle: 1000, // Max ~1fps for mutation-triggered frames
        lastFrameTime: 0,
        pendingFrame: false,
        throttleTimer: null,
        capturing: false,
        inputDebounceTimer: null,
        inputDebounceResolvers: [],
        cleanupStyles: null,
    };
    // In the map before the first await, so that an end request can find the session.
    activeSessions.set(sessionId, newSession);
    hold.sessions.add(newSession);
    const stopIfEnded = () => {
        if (newSession.state === 'closing') throw new Error(`Session ${sessionId} ended before it started`);
    };

    try {
        const element = await renderAndWaitForElement(sheet);
        stopIfEnded();
        newSession.sheetElement = element;
        pinSheet(sheet, element);

        // html-to-image cannot fetch relative URLs, so inline the stylesheets to keep
        // font icons and system styles.
        newSession.cleanupStyles = await inlineDocumentStyles(element);
        stopIfEnded();

        // Without mutation frames, frames go out only in reply to interactive-input.
        let observer: MutationObserver;
        if (options.subscribeMutations) {
            observer = new MutationObserver(() => {
                if (newSession.state !== 'active') return;
                if (newSession.inputDebounceTimer) return;

                newSession.pendingFrame = true;

                if (newSession.throttleTimer) return;

                const now = Date.now();
                const timeSinceLast = now - newSession.lastFrameTime;
                const delay = Math.max(0, newSession.frameThrottle - timeSinceLast);

                newSession.throttleTimer = setTimeout(async () => {
                    newSession.throttleTimer = null;
                    if (!newSession.pendingFrame || newSession.state !== 'active') return;
                    if (newSession.inputDebounceTimer) return;
                    newSession.pendingFrame = false;

                    try {
                        const frame = await captureFrame(newSession, true);
                        if (!frame) return;
                        newSession.lastFrameTime = Date.now();
                        sendMessage({
                            type: "interactive-frame",
                            sessionId,
                            imageData: frame.imageData,
                            mimeType: 'image/jpeg',
                            width: frame.width,
                            height: frame.height,
                            trigger: 'mutation',
                        });
                    } catch (err) {
                        ModuleLogger.error(`Error capturing mutation frame for session ${sessionId}:`, err);
                    }
                }, delay);
            });

            observer.observe(element, {
                childList: true,
                subtree: true,
                attributes: true,
                characterData: true,
            });
        } else {
            // A no-op observer keeps the teardown path uniform.
            observer = new MutationObserver(() => {});
        }

        newSession.observer = observer;

        const initialFrame = await captureFrame(newSession);
        if (!initialFrame) {
            throw new Error("Could not capture the first frame");
        }
        stopIfEnded();
        newSession.lastFrameTime = Date.now();
        newSession.state = 'active';

        ModuleLogger.info(`Interactive session ${sessionId} started: ${initialFrame.width}x${initialFrame.height}`);
        return initialFrame;
    } catch (err) {
        newSession.state = 'closing';
        releaseSession(newSession);
        throw err;
    }
}

/** Safe to call two times: a start that stops late releases its session again. */
function releaseSession(session: ActiveInteractiveSession): void {
    session.observer?.disconnect();
    session.cleanupStyles?.();
    session.cleanupStyles = null;
    const hold = sheetHolds.get(session.sheet);
    if (hold?.sessions.delete(session) && hold.sessions.size === 0) {
        sheetHolds.delete(session.sheet);
        if (hold.closeOnEnd) closeSheet(session.sheet);
        else hold.restoreElement?.();
    }
    if (activeSessions.get(session.sessionId) === session) activeSessions.delete(session.sessionId);
}

/** Captures are debounced: fast inputs share one capture, taken 100 ms after the
 * last input, so transitions can finish. */
export async function handleInput(
    sessionId: string,
    inputData: any
): Promise<{ imageData: string; width: number; height: number } | null> {
    const session = activeSessions.get(sessionId);
    if (!session || session.state !== 'active') {
        return null;
    }

    // Await async actions such as a changeTab re-render.
    await dispatchInput(session.sheetElement, inputData, session.sheet);

    return new Promise((resolve, reject) => {
        session.inputDebounceResolvers.push({ resolve, reject });

        if (session.inputDebounceTimer) {
            clearTimeout(session.inputDebounceTimer);
        }

        session.inputDebounceTimer = setTimeout(async () => {
            session.inputDebounceTimer = null;
            const resolvers = session.inputDebounceResolvers.splice(0);

            // Every waiter must settle, or the relay requests behind them hang
            // until they time out.
            try {
                const frame = await captureFrame(session);
                if (frame) {
                    session.lastFrameTime = Date.now();
                    session.pendingFrame = false;
                }
                for (const r of resolvers) {
                    r.resolve(frame);
                }
            } catch (err) {
                ModuleLogger.error(`Error capturing input frame for session ${sessionId}:`, err);
                for (const r of resolvers) {
                    r.reject(err);
                }
            }
        }, 100);
    });
}

export function endSession(sessionId: string): boolean {
    const session = activeSessions.get(sessionId);
    if (!session || session.state === 'closing') return false;
    const preparing = session.state === 'preparing';
    session.state = 'closing';
    ModuleLogger.info(`Interactive session ${sessionId} ended`);
    // startSession reads the mark after its current step, then releases the session.
    if (preparing) return true;

    if (session.throttleTimer) {
        clearTimeout(session.throttleTimer);
        session.throttleTimer = null;
    }
    if (session.inputDebounceTimer) {
        clearTimeout(session.inputDebounceTimer);
        session.inputDebounceTimer = null;
        for (const r of session.inputDebounceResolvers) r.resolve(null);
        session.inputDebounceResolvers = [];
    }

    releaseSession(session);
    return true;
}

/** For a socket close: the relay drops its sessions and sends no end message. */
export function endAllSessions(): void {
    for (const sessionId of Array.from(activeSessions.keys())) endSession(sessionId);
}

export function hasSession(sessionId: string): boolean {
    return activeSessions.has(sessionId);
}

/** True for a session in each state, also while it prepares. */
export function isSheetInSession(sheet: any): boolean {
    return sheetHolds.has(sheet);
}

/**
 * For a caller that opened the sheet and must close it. With a session on the
 * sheet, the last session closes it, and the result is true.
 */
export function leaveSheetToSessions(sheet: any): boolean {
    const hold = sheetHolds.get(sheet);
    if (!hold) return false;
    hold.closeOnEnd = true;
    return true;
}

/** Lets the screenshot router reuse a live session's element instead of rendering
 * and repositioning a second sheet. */
export function getSessionForSheet(sheet: any): ActiveInteractiveSession | undefined {
    for (const session of activeSessions.values()) {
        if (session.sheet === sheet && session.state === 'active') {
            return session;
        }
    }
    return undefined;
}
