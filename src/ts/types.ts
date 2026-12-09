import { WebSocketManager } from "./network/webSocketManager";

/** Close codes shared with the relay. The relay sends these values, thus the names
 * and the numbers must not change. */
export enum WSCloseCodes {
  Normal = 1000,
  PolicyViolation = 1008,  // Invalid API key. The module does not reconnect.
  NoClientId = 4001,
  NoAuth = 4002,
  NoConnectedGuild = 4003,
  InternalError = 4000,
  DuplicateConnection = 4004,
  ServerShutdown = 4005,
}

export interface FoundryRestApi extends Game.ModuleData<any> {
  socketManager: WebSocketManager | null;
  api: FoundryRestApiAPI;
}

export interface FoundryRestApiAPI {
  getWebSocketManager: () => WebSocketManager | null;
  /** Returns true when THIS browser holds the relay WebSocket connection. */
  isRelayConnected: () => boolean;
  search: (query: string, filter?: string) => Promise<any[]>;
  getByUuid: (uuid: string) => Promise<any>;
  openConnectionDialog: () => void;
  /**
   * Runs an action on another world through the relay's cross-world tunnel. The
   * token's allowedTargetClients and remoteScopes limit what it can reach.
   */
  remoteRequest: (
    targetClientId: string,
    action: string,
    payload?: Record<string, any>,
    opts?: { autoStartIfOffline?: boolean; timeoutMs?: number }
  ) => Promise<any>;
}

export {};
