import { id } from "../module.json";

export const CONSTANTS:any = {
    MODULE_ID: id
}


export const moduleId = id;

export const DEFAULT_RELAY_URL = "wss://foundryrestapi.com";

export const recentRolls: any[] = [];
export const MAX_ROLLS_STORED = 20;

// Foundry broadcasts per-user flags to every client, so a flag can never hold a
// secret. This one is only a UI preference, dismissed per GM.
export const FLAG_SKIP_SETUP_PROMPT = "skipSetupPrompt";

export const SETTINGS = {
    WS_RELAY_URL: "wsRelayUrl",
    CUSTOM_NAME: "customName",
    LOG_LEVEL: "logLevel",
    PING_INTERVAL: "pingInterval",
    RECONNECT_MAX_ATTEMPTS: "reconnectMaxAttempts",
    RECONNECT_BASE_DELAY: "reconnectBaseDelay",

    // Client scope is the only Foundry storage that does not broadcast, so the
    // secret lives there and the world keeps only non-secret pointers.
    CLIENT_ID: "clientId",
    PAIRED_RELAY_URL: "pairedRelayUrl",
    // Client scope. utils/pairingStore owns these three.
    WORLD_PAIRINGS: "worldPairings",      // clientId/worldId -> the token and the one relay it may reach
    CONNECTION_TOKEN: "connectionToken",  // the single slot of 4.0.0 and earlier, and of a headless session
    TOKEN_RELAY_URL: "tokenRelayUrl",     // the relay pin of that slot
    SERVER_FINGERPRINT: "serverFingerprint",

    CODE_EXECUTION_PERMISSION: "codeExecutionPermission",
    ALLOW_EXECUTE_JS: "allowExecuteJs",
    ALLOW_MACRO_EXECUTE: "allowMacroExecute",
    ALLOW_MACRO_WRITE: "allowMacroWrite",
    NOTIFY_ON_EXECUTE_JS: "notifyOnExecuteJs",
    NOTIFY_ON_MACRO_EXECUTE: "notifyOnMacroExecute",

    COMPENDIUM_INDEX: "compendiumIndex",

    GET_DEFAULT() {
        return foundry.utils.deepClone(SETTINGS.DEFAULTS());
    },

    DEFAULTS: () => ({

        // One pre-computed sub-index per document type. Rebuilt on request.
        [SETTINGS.COMPENDIUM_INDEX]: {
            scope: "world",
            config: false,
            default: null,
            type: Object,
        },

        [SETTINGS.WS_RELAY_URL]: {
            name: "FOUNDRYRESTAPI.Settings.WsRelayUrl.Name",
            hint: "FOUNDRYRESTAPI.Settings.WsRelayUrl.Hint",
            scope: "world",
            config: false,  // The Connection dialog owns this setting.
            type: String,
            default: DEFAULT_RELAY_URL,
            requiresReload: true
        },

        // World scope: shared by every GM, and readable by players, but an opaque
        // clientId and a relay URL grant no access on their own.
        [SETTINGS.CLIENT_ID]: {
            scope: "world",
            config: false,
            type: String,
            default: ""
        },

        [SETTINGS.SERVER_FINGERPRINT]: {
            scope: "world",
            config: false,
            type: String,
            default: ""
        },

        [SETTINGS.PAIRED_RELAY_URL]: {
            scope: "world",
            config: false,
            type: String,
            default: ""
        },

        /**
         * The tokens are the module's only secret, so the scope MUST stay "client",
         * here and for the single slot below: that scope lives in browser
         * localStorage and Foundry never broadcasts it (v13
         * client/helpers/client-settings.mjs:42-46). It is per-device and absent
         * from the world database, thus players cannot read it. Every world at
         * one Foundry address shares it, thus the key names the world.
         */
        [SETTINGS.WORLD_PAIRINGS]: {
            scope: "client",
            config: false,
            type: Object,
            default: {}
        },

        [SETTINGS.CONNECTION_TOKEN]: {
            scope: "client",
            config: false,
            type: String,
            default: ""
        },

        /**
         * The pin for the token beside it, thus client scope as well: the world
         * scope accepts a write from an Assistant GM, who could then send the
         * token of this browser to a relay of their choice.
         */
        [SETTINGS.TOKEN_RELAY_URL]: {
            scope: "client",
            config: false,
            type: String,
            default: ""
        },

        [SETTINGS.CUSTOM_NAME]: {
            name: "FOUNDRYRESTAPI.Settings.CustomName.Name",
            hint: "FOUNDRYRESTAPI.Settings.CustomName.Hint",
            scope: "world",
            config: true,
            type: String,
            default: "",
            requiresReload: true
        },

        [SETTINGS.LOG_LEVEL]: {
            name: "FOUNDRYRESTAPI.Settings.LogLevel.Name",
            hint: "FOUNDRYRESTAPI.Settings.LogLevel.Hint",
            scope: "world",
            config: true,
            type: Number,
            choices: {
                0: "FOUNDRYRESTAPI.Settings.LogLevel.Choices.Debug",
                1: "FOUNDRYRESTAPI.Settings.LogLevel.Choices.Info",
                2: "FOUNDRYRESTAPI.Settings.LogLevel.Choices.Warn",
                3: "FOUNDRYRESTAPI.Settings.LogLevel.Choices.Error"
            },
            default: 2
        },

        [SETTINGS.PING_INTERVAL]: {
            name: "FOUNDRYRESTAPI.Settings.PingInterval.Name",
            hint: "FOUNDRYRESTAPI.Settings.PingInterval.Hint",
            scope: "world",
            config: true,
            type: Number,
            default: 30,
            range: {
              min: 5,
              max: 600,
              step: 1
            },
            requiresReload: true
        },

        [SETTINGS.RECONNECT_MAX_ATTEMPTS]: {
            name: "FOUNDRYRESTAPI.Settings.ReconnectMaxAttempts.Name",
            hint: "FOUNDRYRESTAPI.Settings.ReconnectMaxAttempts.Hint",
            scope: "world",
            config: true,
            type: Number,
            default: 20,
            requiresReload: true
        },

        [SETTINGS.RECONNECT_BASE_DELAY]: {
            name: "FOUNDRYRESTAPI.Settings.ReconnectBaseDelay.Name",
            hint: "FOUNDRYRESTAPI.Settings.ReconnectBaseDelay.Hint",
            scope: "world",
            config: true,
            type: Number,
            default: 1000,
            requiresReload: true
        },

        [SETTINGS.CODE_EXECUTION_PERMISSION]: {
            name: "FOUNDRYRESTAPI.Settings.CodeExecutionPermission.Name",
            hint: "FOUNDRYRESTAPI.Settings.CodeExecutionPermission.Hint",
            scope: "world",
            config: true,
            type: Number,
            default: 4,
            choices: {
                1: "FOUNDRYRESTAPI.Settings.CodeExecutionPermission.Choices.Player",
                2: "FOUNDRYRESTAPI.Settings.CodeExecutionPermission.Choices.TrustedPlayer",
                3: "FOUNDRYRESTAPI.Settings.CodeExecutionPermission.Choices.AssistantGM",
                4: "FOUNDRYRESTAPI.Settings.CodeExecutionPermission.Choices.GameMaster"
            }
        },

        [SETTINGS.ALLOW_EXECUTE_JS]: {
            name: "FOUNDRYRESTAPI.Settings.AllowExecuteJs.Name",
            hint: "FOUNDRYRESTAPI.Settings.AllowExecuteJs.Hint",
            scope: "world",
            config: true,
            type: Boolean,
            default: false
        },

        [SETTINGS.ALLOW_MACRO_EXECUTE]: {
            name: "FOUNDRYRESTAPI.Settings.AllowMacroExecute.Name",
            hint: "FOUNDRYRESTAPI.Settings.AllowMacroExecute.Hint",
            scope: "world",
            config: true,
            type: Boolean,
            default: false
        },

        [SETTINGS.ALLOW_MACRO_WRITE]: {
            name: "FOUNDRYRESTAPI.Settings.AllowMacroWrite.Name",
            hint: "FOUNDRYRESTAPI.Settings.AllowMacroWrite.Hint",
            scope: "world",
            config: true,
            type: Boolean,
            default: false
        },

        [SETTINGS.NOTIFY_ON_EXECUTE_JS]: {
            name: "FOUNDRYRESTAPI.Settings.NotifyOnExecuteJs.Name",
            hint: "FOUNDRYRESTAPI.Settings.NotifyOnExecuteJs.Hint",
            scope: "world",
            config: true,
            type: Boolean,
            default: true
        },

        [SETTINGS.NOTIFY_ON_MACRO_EXECUTE]: {
            name: "FOUNDRYRESTAPI.Settings.NotifyOnMacroExecute.Name",
            hint: "FOUNDRYRESTAPI.Settings.NotifyOnMacroExecute.Hint",
            scope: "world",
            config: true,
            type: Boolean,
            default: true
        },

    })
};