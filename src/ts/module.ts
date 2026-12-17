import "../styles/style.scss";
import { FoundryRestApi } from "./types";
import {
  moduleId,
  CONSTANTS,
  SETTINGS,
  FLAG_SKIP_SETUP_PROMPT,
  DEFAULT_RELAY_URL,
} from "./constants";
import { ModuleLogger } from "./utils/logger";
import { DV2 } from "./utils/dialog";
import { initializeWebSocket } from "./network/webSocketEndpoints";
import { openConnectionDialog, ConnectionSettingsApp } from "./utils/connectionDialog";
import { onSensitiveSettingChange } from "./utils/moduleNotify";
import { remoteRequest, registerDelegateListener, type RemoteRequestOptions } from "./network/remoteRequest";
import { searchIndex, INDEXED_TYPES } from "./utils/searchIndex";
import { parseFilterString } from "./utils/search";
import { normalizeRelayUrl } from "./utils/relayUrl";
import { readPairing } from "./utils/pairingStore";

Hooks.once("init", () => {
  for (let [name, data] of Object.entries(SETTINGS.GET_DEFAULT())) {
    game.settings.register(CONSTANTS.MODULE_ID, name, <any>data);
  }

  ModuleLogger.info(`Initializing ${moduleId}`);

  (game.settings as any).registerMenu(CONSTANTS.MODULE_ID, "connectionSettings", {
    name: "FOUNDRYRESTAPI.Settings.ConnectionMenu.Name",
    label: "FOUNDRYRESTAPI.Settings.ConnectionMenu.Label",
    hint: "FOUNDRYRESTAPI.Settings.ConnectionMenu.Hint",
    icon: "fas fa-link",
    type: ConnectionSettingsApp,
    // Foundry admits role 3 and up here. openConnectionDialog() then requires role 4.
    restricted: true,
  });

  const module = game.modules.get(moduleId) as FoundryRestApi;
  module.api = {
    openConnectionDialog,
    getWebSocketManager: () => {
      if (!module.socketManager) {
        ModuleLogger.warn(`This browser has no relay token. Use "Manage Connection" to pair, or let another GM's browser hold the relay slot.`);
        return null;
      }
      if (!module.socketManager.isConnected()) {
        ModuleLogger.debug(`The relay connection is not open. Another GM's browser can hold the relay slot.`);
      }
      return module.socketManager;
    },
    isRelayConnected: () => !!module.socketManager?.isConnected(),
    search: async (query: string, filter?: string) => {
      if (!searchIndex.isReady) searchIndex.build();
      const filters = filter ? parseFilterString(filter) : undefined;
      const results = await searchIndex.search(query, { filters, limit: 100 });
      return results.map(r => r.entry);
    },
    getByUuid: async (uuid: string) => {
      try {
        return await fromUuid(uuid);
      } catch (error) {
        ModuleLogger.error(`Failed to resolve UUID:`, error);
        return null;
      }
    },

    /**
     * Cross-world tunnel: run an action on another world of the same relay account.
     *   restApi.api.remoteRequest("fvtt_other_world", "create-user", { name: "Alice" })
     * The module holds no credential of its own. allowedTargetClients and
     * remoteScopes on the connection token, set at pair time, are the only
     * limit on what this call can reach.
     */
    remoteRequest: (targetClientId: string, action: string, payload?: Record<string, any>, opts?: RemoteRequestOptions) => {
      return remoteRequest(module.socketManager ?? null, targetClientId, action, payload, opts);
    },
  };
});

// Warn the GMs when a sensitive setting changes. The first write of a world
// setting creates the Setting document, thus createSetting runs too.
Hooks.on("updateSetting", (setting: any, _changes: any, _options: any, userId: string) =>
  onSensitiveSettingChange(setting, userId));
Hooks.on("createSetting", (setting: any, _options: any, userId: string) =>
  onSensitiveSettingChange(setting, userId));

Hooks.once("ready", async () => {
  // One-time migration off the old fly.dev host. A self-hosted URL never matches.
  if (game.user?.isGM && game.user?.role === 4) {
    const OLD_FLY_HOST = "foundryvtt-rest-api-relay.fly.dev";
    const relayUrl = (game.settings.get(moduleId, SETTINGS.WS_RELAY_URL) as string) || "";
    const pairedUrl = (game.settings.get(moduleId, SETTINGS.PAIRED_RELAY_URL) as string) || "";
    let migrated = false;
    if (relayUrl.includes(OLD_FLY_HOST)) {
      await game.settings.set(moduleId, SETTINGS.WS_RELAY_URL, DEFAULT_RELAY_URL);
      migrated = true;
    }
    if (pairedUrl.includes(OLD_FLY_HOST)) {
      await game.settings.set(moduleId, SETTINGS.PAIRED_RELAY_URL, DEFAULT_RELAY_URL);
      migrated = true;
    }
    if (migrated) {
      ui.notifications?.info("REST API: The relay URL is now foundryrestapi.com.");
      ModuleLogger.info("Migrated relay URL from old fly.dev host to foundryrestapi.com");
    }
  }

  setTimeout(() => {
    searchIndex.build();
    initializeWebSocket();
  }, 1000);

  // Lets a full GM without the relay slot (deferred by 4004) send through the GM
  // that holds it. Only a connected full GM answers, and registration is the same.
  if (game.user?.role === 4) registerDelegateListener();

  for (const type of INDEXED_TYPES) {
    Hooks.on(`create${type}`, (doc: any) => searchIndex.updateFromDocument(doc));
    Hooks.on(`update${type}`, (doc: any) => searchIndex.updateFromDocument(doc));
    Hooks.on(`delete${type}`, (doc: any) => searchIndex.removeWorldEntry(doc.uuid));
  }

  // Setup wizard. When the world is paired but this browser is not, probe first:
  // another GM can hold the single slot, and the prompt must then stay silent.
  if (game.user?.isGM && game.user?.role === 4) {
    const clientId = (game.settings.get(moduleId, SETTINGS.CLIENT_ID) as string) || "";
    const localToken = readPairing(clientId).token;
    const skip = !!game.user.getFlag(moduleId, FLAG_SKIP_SETUP_PROMPT);

    if (localToken && clientId) {
      // Already paired. initializeWebSocket above does the work.
    } else if (clientId && !localToken) {
      void (async () => {
        try {
          const wsRelayUrl = game.settings.get(moduleId, SETTINGS.WS_RELAY_URL) as string;
          // Normalizing strips /relay and trailing slashes, so no double slash below.
          const httpBase = normalizeRelayUrl(wsRelayUrl)
            .replace(/^wss:\/\//, "https://")
            .replace(/^ws:\/\//, "http://");
          const probeUrl = `${httpBase}/api/clients/${encodeURIComponent(clientId)}/active`;
          let active = false;
          let probeFailed = false;
          let worldUnregistered = false;
          try {
            const r = await fetch(probeUrl, { method: "GET" });
            if (r.status === 404) {
              // The world was removed from the dashboard.
              worldUnregistered = true;
            } else if (r.ok) {
              const body = await r.json().catch(() => ({} as any));
              active = !!body.active;
            } else {
              probeFailed = true;
            }
          } catch {
            probeFailed = true;
          }

          if (worldUnregistered) {
            // Clearing this makes the next load show the fresh-pair prompt.
            await game.settings.set(moduleId, SETTINGS.CLIENT_ID, "");
            await game.settings.set(moduleId, SETTINGS.PAIRED_RELAY_URL, "");
            ui.notifications?.warn("REST API: The relay no longer has a registration for this world. Re-pair to reconnect.");
            if (!skip) {
              new (DV2())({
                window: { title: "REST API - World Not Found" },
                content: `<p>This world's relay pairing was removed. Re-pair to reconnect.</p>`,
                buttons: [
                  { action: "pair", icon: 'fas fa-link', label: "Re-Pair", default: true, callback: () => openConnectionDialog() },
                  { action: "later", label: "Later" },
                ],
              }).render(true);
            }
            return;
          }

          if (probeFailed) {
            // Unverifiable: stay silent rather than claim another GM is connected.
            ModuleLogger.warn(`REST API relay unreachable (${probeUrl}). Cannot confirm whether another GM is connected.`);
            return;
          }

          if (active) {
            ui.notifications?.info("REST API: Connected through another GM's browser.");
            return;
          }
          if (skip) return;

          new (DV2())({
            window: { title: "REST API - Pair" },
            content: `<p>This world is connected to the relay, but this browser is not paired yet.</p>`,
            buttons: [
              { action: "pair", icon: 'fas fa-link', label: "Pair", default: true, callback: () => openConnectionDialog() },
              { action: "later", label: "Later" },
              { action: "never", label: "Don't Ask Again", callback: async () => { await game.user?.setFlag(moduleId, FLAG_SKIP_SETUP_PROMPT, true); } },
            ],
          }).render(true);
        } catch (err) {
          ModuleLogger.warn("Init wizard probe failed:", err);
        }
      })();
    } else {
      if (!skip) {
        new (DV2())({
          window: { title: "REST API - Setup" },
          content: `<p>This world is not paired with a relay. Pair it to let external applications reach your game data.</p>`,
          buttons: [
            { action: "pair", icon: 'fas fa-link', label: "Pair", default: true, callback: () => openConnectionDialog() },
            { action: "later", label: "Later" },
            { action: "never", label: "Don't Ask Again", callback: async () => { await game.user?.setFlag(moduleId, FLAG_SKIP_SETUP_PROMPT, true); } },
          ],
        }).render(true);
      }
    }
  }
});


// Event hooks are registered on demand from eventChannels.ts, driven by the relay's
// "event-subscription-update" messages (see webSocketEndpoints.ts).
