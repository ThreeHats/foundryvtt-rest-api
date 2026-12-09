import { moduleId, SETTINGS } from "../constants";
import { FoundryRestApi } from "../types";
import { ModuleLogger } from "../utils/logger";
import { WebSocketManager } from "./webSocketManager";
import { routers } from "./routers/all"
import { Router } from "./routers/baseRouter";
import { enableEventChannel, disableEventChannel } from "./eventChannels";
import { normalizeRelayUrl, relayUrlChangedSincePairing } from "../utils/relayUrl";

// Re-exported for existing import sites. The implementation is in utils/relayUrl.
export { normalizeRelayUrl, relayUrlChangedSincePairing };

export function initializeWebSocket() {
    const wsRelayUrl = game.settings.get(moduleId, SETTINGS.WS_RELAY_URL) as string;
    // clientId and pairedRelayUrl are world settings, shared by every GM. The token
    // and its pin are client scope: per-browser, never broadcast, no other writer.
    const clientId = (game.settings.get(moduleId, SETTINGS.CLIENT_ID) as string) || "";
    const pairedUrl = (game.settings.get(moduleId, SETTINGS.PAIRED_RELAY_URL) as string) || "";
    const token = (game.settings.get(moduleId, SETTINGS.CONNECTION_TOKEN) as string) || "";
    const module = game.modules.get(moduleId) as FoundryRestApi;

    if (!wsRelayUrl) {
      ModuleLogger.error(`The relay URL is empty. Set it in the REST API Connection menu.`);
      return;
    }

    if (!clientId) {
      ModuleLogger.warn(`World is not paired with the REST API relay. Open the REST API Connection menu to pair.`);
      return;
    }

    if (!token) {
      // The world is paired but this browser is not. module.ts runs the pairing
      // wizard. Never connect with an empty token.
      ModuleLogger.warn(`This browser is not paired. The Connection menu prompts to pair.`);
      return;
    }

    // The token goes only to the client-scope pinned URL: an Assistant GM can write
    // the world-scope URL and collect the token. A pinless pairing adopts the world value once.
    let pinnedUrl = (game.settings.get(moduleId, SETTINGS.TOKEN_RELAY_URL) as string) || "";
    if (!pinnedUrl && pairedUrl) {
      pinnedUrl = pairedUrl;
      void game.settings.set(moduleId, SETTINGS.TOKEN_RELAY_URL, pinnedUrl);
      ModuleLogger.info(`Pinned the stored token to ${pinnedUrl} for this browser.`);
    }

    if (!pinnedUrl || relayUrlChangedSincePairing(pinnedUrl, wsRelayUrl)) {
      ModuleLogger.warn(`This browser paired with ${pinnedUrl || "(no relay)"}, and the current relay URL is ${wsRelayUrl}. The module keeps the token and does not connect.`);
      ui.notifications?.warn("REST API: The relay URL does not match the relay this browser paired with. The module keeps the token and does not connect. Re-pair, or restore the previous URL.");
      return;
    }

    ModuleLogger.info(`Initializing WebSocket with relay: ${wsRelayUrl}`);

    try {
        if (!module.socketManager) {
            module.socketManager = WebSocketManager.getInstance(wsRelayUrl, token, clientId);
            // getInstance returns an instance only for a full GM.
            if (module.socketManager) {
                module.socketManager.connect();
            }
        } else {
            ModuleLogger.info(`WebSocket manager already exists, not creating a new one`);
        }

        if (!module.socketManager) {
            ModuleLogger.warn(`No WebSocket manager available, skipping message handler setup`);
            return;
        }

        const socketManager = module.socketManager;
        routers.forEach((router: Router) => {
            router.reflect(socketManager);
        });

        // The relay sends this when the subscriber count for a channel changes.
        socketManager.reserveMessageType("event-subscription-update", (data: any) => {
            const { channel, count } = data ?? {};
            if (typeof channel !== "string") return;
            if (count > 0) {
                enableEventChannel(channel);
            } else {
                disableEventChannel(channel);
            }
        });

        ModuleLogger.info(`Registered ${routers.length} routers with WebSocket manager`);

    } catch (error) {
      ModuleLogger.error(`Error initializing WebSocket:`, error);
    }
}
