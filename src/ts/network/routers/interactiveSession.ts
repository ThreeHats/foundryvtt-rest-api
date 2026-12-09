import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { resolveUser, hasPermission } from "../../utils/permissions";
import { startSession, handleInput, endSession, hasSession } from "../streaming/interactiveSession";

export const router = new Router("interactiveSessionRouter");

router.addRoute({
    actionType: "interactive-session-start",
    handler: async (data, context) => {
        const socketManager = context?.socketManager;
        const sessionId = data.sessionId;

        ModuleLogger.info(`Received interactive session start for UUID: ${data.uuid}, sessionId: ${sessionId}`);

        try {
            const user = data.userId ? resolveUser(data.userId) : null;
            if (data.userId && !user) {
                // The relay finds the session by sessionId and ends it only for fatal true.
                socketManager?.send({
                    type: "interactive-session-error",
                    sessionId,
                    error: `User not found: ${data.userId}`,
                    fatal: true,
                });
                return;
            }

            let actor: Actor | null = null;
            if (data.uuid) {
                actor = await fromUuid(data.uuid) as Actor;
            } else if (data.selected && (!user || user.isGM)) {
                // The selection is the selection of the GM, thus a player cannot use it.
                const controlledTokens = canvas?.tokens?.controlled;
                if (controlledTokens && controlledTokens.length > 0) {
                    actor = data.actor ? controlledTokens[0].actor : controlledTokens[0].document as any;
                }
            }

            // The input goes into the GM sheet, thus a player needs OWNER. The
            // 'not found' reply does not show that a hidden actor exists.
            if (user && !user.isGM && actor && !hasPermission(actor, user, "OWNER")) {
                actor = null;
            }

            if (!actor) {
                socketManager?.send({
                    type: "interactive-session-error",
                    sessionId,
                    error: "Entity not found",
                    fatal: true,
                });
                return;
            }

            const sendMessage = (msg: any) => socketManager?.send(msg);

            const initialFrame = await startSession(
                sessionId,
                actor,
                { quality: data.quality, scale: data.scale, subscribeMutations: data.subscribeMutations },
                sendMessage
            );

            if (!initialFrame) {
                socketManager?.send({
                    type: "interactive-session-error",
                    sessionId,
                    error: "Failed to start interactive session",
                    fatal: true,
                });
                return;
            }

            socketManager?.send({
                type: "interactive-session-started",
                sessionId,
                imageData: initialFrame.imageData,
                mimeType: 'image/jpeg',
                width: initialFrame.width,
                height: initialFrame.height,
            });

        } catch (error) {
            ModuleLogger.error(`Error starting interactive session:`, error);
            socketManager?.send({
                type: "interactive-session-error",
                sessionId,
                error: "Failed to start interactive session",
                fatal: true,
            });
        }
    }
});

router.addRoute({
    actionType: "interactive-input",
    handler: async (data, context) => {
        const socketManager = context?.socketManager;
        const { sessionId } = data;

        try {
            const frame = await handleInput(sessionId, data);

            if (!frame) {
                ModuleLogger.warn(`Interactive input for unknown/inactive session: ${sessionId}`);
                // A session that prepares can take input later, thus only an unknown session is fatal.
                const known = hasSession(sessionId);
                socketManager?.send({
                    type: "interactive-session-error",
                    sessionId,
                    error: known ? "The interactive session is not ready for input" : "Interactive session not found",
                    fatal: !known,
                });
                return;
            }

            socketManager?.send({
                type: "interactive-frame",
                sessionId,
                imageData: frame.imageData,
                mimeType: 'image/jpeg',
                width: frame.width,
                height: frame.height,
                trigger: 'input',
            });
        } catch (error) {
            ModuleLogger.error(`Error handling interactive input:`, error);
            // Not fatal: the relay keeps the session open and reports the error.
            socketManager?.send({
                type: "interactive-session-error",
                sessionId,
                error: (error as Error).message || "Failed to capture a frame for this input",
                fatal: false,
            });
        }
    }
});

router.addRoute({
    actionType: "interactive-session-end",
    handler: async (data, context) => {
        const socketManager = context?.socketManager;
        const { sessionId } = data;

        const ended = endSession(sessionId);
        socketManager?.send({
            type: "interactive-session-ended",
            sessionId,
            reason: ended ? 'client-requested' : 'not-found',
        });
    }
});
