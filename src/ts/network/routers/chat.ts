import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { stripHtml } from "../../utils/html";
import { resolveRequestUser, assertGM, assertWritePermission } from "../../utils/permissions";
import { canUserSeeWhisper } from "../../utils/rollVisibility";
import { serializeChatMessage } from "../eventChannels";

export const router = new Router("chatRouter");

// Whispers are visible to their recipients, GMs, and the author unless the roll is blind.
function canUserSeeMessage(message: any, user: any): boolean {
    if (user.isGM) return true;
    return canUserSeeWhisper(message.whisper ?? [], message.blind === true, message.author?.id, user.id);
}

/** A count from a number or a numeric string. A string must not be added as text. */
function pageCount(value: any, fallback: number): number {
    const numeric = typeof value === "number" || (typeof value === "string" && value.trim() !== "");
    const count = Number(value);
    return numeric && Number.isInteger(count) && count >= 0 ? count : fallback;
}

router.addRoute({
    actionType: "chat-messages",
    handler: async (data, context) => {
        const socketManager = context?.socketManager;
        ModuleLogger.info(`Received request for chat messages`);

        try {
            const { user, shouldReturn } = resolveRequestUser(data, socketManager, "chat-messages-result");
            if (shouldReturn) return;

            let messages = Array.from(game.messages || []);

            if (user) {
                messages = messages.filter((m: any) => canUserSeeMessage(m, user));
            }

            // chatType avoids a collision with the WS message type. A number is the
            // v12+ `style` enum, a string is the subtype in `type` on v12-v14.
            if (data.chatType !== undefined && data.chatType !== null) {
                if (typeof data.chatType === "number") {
                    messages = messages.filter((m: any) => (m.style ?? m.type) === data.chatType);
                } else {
                    messages = messages.filter((m: any) => m.type === data.chatType);
                }
            }

            if (data.speaker) {
                messages = messages.filter((m: any) => m.speaker?.alias === data.speaker);
            }

            messages.sort((a: any, b: any) => b.timestamp - a.timestamp);

            const offset = pageCount(data.offset, 0);
            const limit = pageCount(data.limit, 50) || 50;
            const total = messages.length;
            const paginated = messages.slice(offset, offset + limit);

            socketManager?.send({
                type: "chat-messages-result",
                requestId: data.requestId,
                success: true,
                data: {
                    messages: paginated.map(serializeChatMessage),
                    total,
                    offset,
                    limit
                }
            });
        } catch (error) {
            ModuleLogger.error(`Error getting chat messages:`, error);
            socketManager?.send({
                type: "chat-messages-result",
                requestId: data.requestId,
                success: false,
                error: (error as Error).message
            });
        }
    }
});

router.addRoute({
    actionType: "chat-send",
    handler: async (data, context) => {
        const socketManager = context?.socketManager;
        ModuleLogger.info(`Received request to send chat message`);

        try {
            const { user, shouldReturn } = resolveRequestUser(data, socketManager, "chat-send-result");
            if (shouldReturn) return;

            const messageData: any = {
                content: data.content
            };

            if (data.whisper) messageData.whisper = data.whisper;
            if (data.flavor) messageData.flavor = data.flavor;
            if (data.chatType !== undefined && data.chatType !== null) {
                // A number is the v12+ `style` enum. On v13/v14 `type` is the subtype string.
                if (typeof data.chatType === "number") messageData.style = data.chatType;
                else messageData.type = data.chatType;
            }

            let speakerEntity: any = null;
            if (data.speaker) {
                let resolveError: Error | null = null;
                try {
                    speakerEntity = await fromUuid(data.speaker);
                } catch (err) {
                    resolveError = err as Error;
                }
                // The relay docs name an Actor ID, and fromUuid finds no bare ID.
                if (!speakerEntity && !String(data.speaker).includes(".")) {
                    speakerEntity = game.actors?.get(data.speaker) ?? null;
                }
                if (!speakerEntity) {
                    const reason = resolveError
                        ? `Could not resolve speaker '${data.speaker}': ${resolveError.message}`
                        : `Speaker not found: ${data.speaker}`;
                    // The owner check below needs a document, thus a player request fails here.
                    if (user && !user.isGM) throw new Error(reason);
                    ModuleLogger.warn(`${reason}. The message gets the default speaker.`);
                } else {
                    // For a different document, Foundry speaks as the token that the GM selected.
                    if (!["Actor", "Token"].includes(speakerEntity.documentName)) {
                        throw new Error(`Speaker must be an Actor or a Token: ${data.speaker}`);
                    }
                    messageData.speaker = speakerEntity.documentName === "Token"
                        ? ChatMessage.getSpeaker({ token: speakerEntity as any })
                        : ChatMessage.getSpeaker({ actor: speakerEntity as any });
                }
            }

            if (data.alias) {
                messageData.speaker = messageData.speaker || {};
                messageData.speaker.alias = data.alias;
            }

            // This client creates messages with GM rights, thus it must gate what
            // the claimed user can do, or a request can impersonate anyone.
            // Foundry lets a player set `speaker.alias`, thus the alias has no gate.
            if (user) {
                if (!user.isGM && speakerEntity) {
                    assertWritePermission(speakerEntity, user, "send chat messages as");
                }
                // `author` since v12. The `user` alias shim was removed in v14.
                messageData.author = user.id;
            }

            const message = await ChatMessage.create(messageData);

            if (!message) {
                throw new Error("Could not create the chat message");
            }

            socketManager?.send({
                type: "chat-send-result",
                requestId: data.requestId,
                success: true,
                data: serializeChatMessage(message)
            });
        } catch (error) {
            ModuleLogger.error(`Error sending chat message:`, error);
            socketManager?.send({
                type: "chat-send-result",
                requestId: data.requestId,
                success: false,
                error: (error as Error).message
            });
        }
    }
});

router.addRoute({
    actionType: "chat-delete",
    handler: async (data, context) => {
        const socketManager = context?.socketManager;
        ModuleLogger.info(`Received request to delete chat message: ${data.messageId}`);

        try {
            const { user, shouldReturn } = resolveRequestUser(data, socketManager, "chat-delete-result");
            if (shouldReturn) return;

            const message = game.messages?.get(data.messageId);
            if (!message) {
                throw new Error(`Chat message not found: ${data.messageId}`);
            }

            if (user) {
                const isAuthor = (message as any).author?.id === user.id;
                if (!isAuthor && !user.isGM) {
                    throw new Error(`User '${user.name}' does not have permission to delete this message`);
                }
            }

            await message.delete();

            socketManager?.send({
                type: "chat-delete-result",
                requestId: data.requestId,
                success: true,
                data: { messageId: data.messageId }
            });
        } catch (error) {
            ModuleLogger.error(`Error deleting chat message:`, error);
            socketManager?.send({
                type: "chat-delete-result",
                requestId: data.requestId,
                success: false,
                error: (error as Error).message
            });
        }
    }
});

router.addRoute({
    actionType: "chat-flush",
    handler: async (data, context) => {
        const socketManager = context?.socketManager;
        ModuleLogger.info(`Received request to flush all chat messages`);

        try {
            const { user, shouldReturn } = resolveRequestUser(data, socketManager, "chat-flush-result");
            if (shouldReturn) return;

            if (user) {
                assertGM(user, "flush chat messages");
            }

            await ChatMessage.deleteDocuments([], { deleteAll: true });

            socketManager?.send({
                type: "chat-flush-result",
                requestId: data.requestId,
                success: true,
                data: { message: "Deleted all chat messages" }
            });
        } catch (error) {
            ModuleLogger.error(`Error flushing chat messages:`, error);
            socketManager?.send({
                type: "chat-flush-result",
                requestId: data.requestId,
                success: false,
                error: (error as Error).message
            });
        }
    }
});

/** Accepts epoch milliseconds (number or numeric string) or any Date.parse()-able string. */
function parseExportTimestamp(value: any, label: string): number | null {
    if (value === undefined || value === null || value === "") return null;
    if (typeof value === "number") return value;
    if (typeof value !== "string") {
        throw new Error(`Invalid '${label}' date: '${value}'. Use epoch milliseconds or an ISO date string`);
    }
    const numeric = Number(value);
    if (!Number.isNaN(numeric) && String(value).trim() !== "") return numeric;
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) {
        throw new Error(`Invalid '${label}' date: '${value}'. Use epoch milliseconds or an ISO date string`);
    }
    return parsed;
}

function htmlToPlainText(html: string): string {
    return stripHtml(html, { preserveLineBreaks: true });
}

function messageToTextLine(message: any): string {
    const when = new Date(message.timestamp).toISOString();
    const alias = message.speaker?.alias
        || message.author?.name
        || "Unknown";
    const parts: string[] = [];

    const content = htmlToPlainText(message.content);
    if (content) parts.push(content);

    if (message.rolls?.length) {
        for (const roll of message.rolls) {
            parts.push(`(rolled ${roll.total ?? "?"} on ${roll.formula ?? "?"})`);
        }
    }
    if (message.flavor) {
        const flavor = htmlToPlainText(message.flavor);
        if (flavor && !parts.includes(flavor)) parts.unshift(`[${flavor}]`);
    }
    const whisperTag = message.whisper?.length ? " (whisper)" : "";

    return `[${when}] ${alias}${whisperTag}: ${parts.join(" ") || "(no content)"}`;
}

router.addHandledRoute({
    actionType: "export-chat",
    handler: async (data, { user }) => {
        ModuleLogger.info(`Received request to export chat log`);

        const format = String(data.format ?? "json").toLowerCase();
        if (format !== "json" && format !== "text") {
            throw new Error(`Invalid format: '${data.format}'. Use json or text`);
        }

        const from = parseExportTimestamp(data.from, "from");
        const to = parseExportTimestamp(data.to, "to");

        let messages = Array.from(game.messages || []) as any[];

        // A claimed user exports only what that user can see. A call with no
        // claimed user gets everything.
        if (user) {
            messages = messages.filter((m: any) => canUserSeeMessage(m, user));
        }

        if (from !== null) messages = messages.filter((m: any) => m.timestamp >= from);
        if (to !== null) messages = messages.filter((m: any) => m.timestamp <= to);

        messages.sort((a: any, b: any) => a.timestamp - b.timestamp);

        const exported: any = {
            format,
            count: messages.length,
            from,
            to,
            worldTitle: (game as any).world?.title ?? null,
            exportedAt: Date.now()
        };

        if (format === "json") {
            exported.messages = messages.map(serializeChatMessage);
        } else {
            exported.content = messages.map(messageToTextLine).join("\n");
        }

        return { success: true, data: exported };
    }
});
