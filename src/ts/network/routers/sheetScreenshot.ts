import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { resolveRequestUser, hasPermission } from "../../utils/permissions";
import { renderAndWaitForElement, closeSheet, expandForCapture } from "../../utils/sheetCompat";
import { toPng, toJpeg } from "html-to-image";
import {
    getSessionForSheet, isSheetInSession, leaveSheetToSessions, captureFrame, getFullBoundingBox, clampCaptureOptions
} from "../streaming/interactiveSession";

export const router = new Router("sheetScreenshotRouter");

router.addRoute({
    actionType: "sheet-screenshot",
    handler: async (data, context) => {
        const socketManager = context?.socketManager;
        ModuleLogger.info(`Received sheet screenshot request for UUID: ${data.uuid}`);

        let sheet: any = null;
        let shouldCloseSheet = false;
        let restoreSize: (() => void) | null = null;

        try {
            const { user, shouldReturn } = resolveRequestUser(data, socketManager, "sheet-screenshot-result");
            if (shouldReturn) return;

            let actor: Actor | TokenDocument | null = null;
            if (data.uuid) {
                actor = await fromUuid(data.uuid) as Actor;
            } else if (data.selected && (!user || user.isGM)) {
                // The selection is the selection of the GM, thus a player cannot use it.
                const controlledTokens = canvas?.tokens?.controlled;
                if (controlledTokens && controlledTokens.length > 0) {
                    if (data.actor) {
                        actor = controlledTokens[0].actor;
                    } else {
                        actor = controlledTokens[0].document;
                    }
                }
            }

            // The 'not found' reply does not show that a hidden actor exists.
            if (user && actor && !hasPermission(actor, user, "OBSERVER")) {
                actor = null;
            }

            if (!actor) {
                socketManager?.send({
                    type: "sheet-screenshot-result",
                    requestId: data.requestId,
                    error: "Entity not found",
                    success: false
                });
                return;
            }

            sheet = actor.sheet;
            if (!sheet) {
                socketManager?.send({
                    type: "sheet-screenshot-result",
                    requestId: data.requestId,
                    error: "Actor has no sheet",
                    success: false
                });
                return;
            }

            const { quality, scale } = clampCaptureOptions(data.quality, data.scale, 0.9);
            const useJpeg = data.format === 'jpeg';
            const mimeType = useJpeg ? 'image/jpeg' : 'image/png';

            // Reuse an open session's capture rather than render a second sheet.
            const existingSession = getSessionForSheet(sheet);
            if (existingSession) {
                ModuleLogger.info(`Reusing the open interactive session for the screenshot capture`);

                const frame = await captureFrame(existingSession, false, { quality, scale });

                if (!frame) {
                    socketManager?.send({
                        type: "sheet-screenshot-result",
                        requestId: data.requestId,
                        error: "Failed to capture from active session",
                        success: false
                    });
                    return;
                }

                // captureFrame always returns JPEG, so PNG needs a re-capture.
                let imageData = frame.imageData;
                if (!useJpeg) {
                    const el = existingSession.sheetElement;
                    const fullBox = getFullBoundingBox(el);
                    const captureWidth = Math.max(el.offsetWidth, el.scrollWidth, fullBox.width);
                    const captureHeight = Math.max(el.offsetHeight, el.scrollHeight, fullBox.height);
                    imageData = await toPng(el, {
                        pixelRatio: scale,
                        cacheBust: true,
                        width: captureWidth,
                        height: captureHeight,
                    });
                }

                socketManager?.send({
                    type: "sheet-screenshot-result",
                    requestId: data.requestId,
                    success: true,
                    imageData,
                    mimeType,
                    width: frame.width,
                    height: frame.height
                });
                return;
            }

            // A session that prepares uses this sheet and has no frame to give yet.
            if (isSheetInSession(sheet)) {
                socketManager?.send({
                    type: "sheet-screenshot-result",
                    requestId: data.requestId,
                    error: "An interactive session for this sheet is starting. Try again.",
                    success: false
                });
                return;
            }

            // A sheet that the GM had open stays open.
            shouldCloseSheet = sheet.rendered !== true;
            const element = await renderAndWaitForElement(sheet);

            restoreSize = expandForCapture(element);
            await new Promise<void>(resolve => setTimeout(resolve, 50));

            const fullBox = getFullBoundingBox(element);
            const captureWidth = Math.max(element.offsetWidth, element.scrollWidth, fullBox.width);
            const captureHeight = Math.max(element.offsetHeight, element.scrollHeight, fullBox.height);

            const captureOpts = {
                pixelRatio: scale,
                quality: useJpeg ? quality : undefined,
                cacheBust: true,
                width: captureWidth,
                height: captureHeight,
            };

            const imageData = useJpeg
                ? await toJpeg(element, captureOpts)
                : await toPng(element, captureOpts);

            restoreSize();
            restoreSize = null;

            const width = Math.round(captureWidth * scale);
            const height = Math.round(captureHeight * scale);

            // A session can start on the sheet during the capture.
            if (shouldCloseSheet && !leaveSheetToSessions(sheet)) closeSheet(sheet);
            shouldCloseSheet = false;

            socketManager?.send({
                type: "sheet-screenshot-result",
                requestId: data.requestId,
                success: true,
                imageData,
                mimeType,
                width,
                height
            });

            ModuleLogger.info(`Sent sheet screenshot: ${width}x${height}, ${mimeType}`);
        } catch (error) {
            ModuleLogger.error(`Error capturing sheet screenshot:`, error);
            restoreSize?.();
            if (shouldCloseSheet && !leaveSheetToSessions(sheet)) closeSheet(sheet);
            socketManager?.send({
                type: "sheet-screenshot-result",
                requestId: data.requestId,
                error: "Failed to capture sheet screenshot",
                success: false
            });
        }
    }
});
