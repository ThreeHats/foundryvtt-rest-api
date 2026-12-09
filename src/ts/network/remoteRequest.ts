import { ModuleLogger } from "../utils/logger";
import { moduleId } from "../constants";
import type { FoundryRestApi } from "../types";
import type { WebSocketManager } from "./webSocketManager";

/**
 * Client side of the cross-world tunnel, exposed as module.api.remoteRequest().
 * A "remote-request" goes out over the existing WS connection. The relay checks the
 * source token's allowedTargetClients and remoteScopes, forwards the action to the
 * target world, and returns a "remote-response" with the same requestId.
 * The module holds no credential of its own. The connection token is the only limit
 * on what this tunnel can reach.
 */

interface PendingRemoteRequest {
  resolve: (data: any) => void;
  reject: (error: Error) => void;
  timeoutHandle: number;
}

const pendingRemoteRequests = new Map<string, PendingRemoteRequest>();

// The relay can take longer: to 60 s for a headless start, then 60 s for the action.
const DEFAULT_TIMEOUT_MS = 60_000;

let nextRequestSeq = 0;
function nextRequestId(action: string): string {
  nextRequestSeq++;
  return `rr_${Date.now()}_${nextRequestSeq}_${action}`;
}

export interface RemoteRequestOptions {
  /** Start a headless session when the target is offline and its KnownClient row
   * allows it. Default true. */
  autoStartIfOffline?: boolean;
  timeoutMs?: number;
}

/**
 * Resolves with the target's response data, and rejects on any failure. Each action
 * maps to a required scope, and the relay enforces that mapping
 * (ActionToScopeRequired in scopes.go): create -> entity:write, create-user ->
 * user:write.
 */
export function remoteRequest(
  socketManager: WebSocketManager | null,
  targetClientId: string,
  action: string,
  payload: Record<string, any> = {},
  opts: RemoteRequestOptions = {}
): Promise<any> {
  return new Promise((resolve, reject) => {
    if (!socketManager) {
      reject(new Error("WebSocketManager is not initialized — module is not connected to the relay"));
      return;
    }
    if (!socketManager.isConnected()) {
      reject(new Error("Not connected to the relay — cannot send remote-request"));
      return;
    }
    if (!targetClientId) {
      reject(new Error("targetClientId is required"));
      return;
    }
    if (!action) {
      reject(new Error("action is required"));
      return;
    }

    const requestId = nextRequestId(action);
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const autoStartIfOffline = opts.autoStartIfOffline ?? true;

    const timeoutHandle = window.setTimeout(() => {
      pendingRemoteRequests.delete(requestId);
      reject(new Error(`remote-request timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    pendingRemoteRequests.set(requestId, {
      resolve,
      reject,
      timeoutHandle,
    });

    const sent = socketManager.send({
      type: "remote-request",
      requestId,
      targetClientId,
      action,
      payload,
      autoStartIfOffline,
    });

    if (!sent) {
      clearTimeout(timeoutHandle);
      pendingRemoteRequests.delete(requestId);
      reject(new Error("Failed to send remote-request over WebSocket"));
    }
  });
}

// Registered by routers/all.ts.
export function handleRemoteResponse(data: any): void {
  const requestId = data?.requestId as string | undefined;
  if (!requestId) {
    ModuleLogger.warn("remote-response received with no requestId");
    return;
  }
  const pending = pendingRemoteRequests.get(requestId);
  if (!pending) {
    ModuleLogger.warn(`remote-response received for unknown requestId: ${requestId}`);
    return;
  }
  pendingRemoteRequests.delete(requestId);
  clearTimeout(pending.timeoutHandle);

  if (data.success === false) {
    pending.reject(new Error(data.error || "remote-request failed"));
    return;
  }
  pending.resolve(data.data ?? null);
}

/**
 * Socket delegation: a GM without the relay slot (deferred by 4004) asks the GM
 * that holds it to send on its behalf. Only a connected full GM answers.
 *
 * These operations run with the answering GM's relay credentials, so the sender must
 * be a full GM. Foundry stamps the sender's user id as the listener's second argument
 * (`handleCustomSocket` emits `(channel, data, socket.user.id)` on every supported
 * version). The `data` payload is attacker-controlled and proves nothing.
 */
export function registerDelegateListener(): void {
  (game.socket as any)?.on(`module.${moduleId}`, (data: any, senderId?: string) => {
    void handleDelegateMessage(data, senderId);
  });
}

/**
 * `User#isGM` is true for an Assistant GM (role 3) on v12, v13 and v14. The relay
 * slot belongs to a full GM (role 4). An Assistant GM that passes `isGM` would
 * drive that connection, in every world the token reaches. Only role 4 qualifies.
 */
function isFullGMSocketSender(senderId: unknown): boolean {
  if (typeof senderId !== "string" || !senderId) return false;
  return (game.users?.get(senderId) as any)?.role === 4;
}

/** Ignores a player, an Assistant GM, and any message with no server-stamped sender. */
export async function handleDelegateMessage(data: any, senderId?: string): Promise<void> {
  if (!data || typeof data !== "object") return;
  if (!isFullGMSocketSender(senderId)) return;

  const mod = game.modules.get(moduleId) as FoundryRestApi;
  if (!mod?.socketManager?.isConnected()) return;

  const { type, delegateId } = data;
  if (!delegateId) return;

  // Reply only to the asking GM: the payload can hold world data other clients
  // must not see.
  const respond = (success: boolean, payload: any) => {
    (game.socket as any).emit(
      `module.${moduleId}`,
      {
        type: "ws-delegate-result",
        delegateId,
        success,
        ...(success ? { data: payload } : { error: String(payload) })
      },
      { recipients: [senderId] }
    );
  };

  if (type === "ws-send-and-wait") {
    const { message, responseType, timeoutMs } = data;
    if (typeof responseType !== "string" || !responseType) {
      respond(false, "responseType is required");
      return;
    }

    // A waiter does not replace the handler of the type. Each waiter reads only
    // its own requestId, thus two waits on one type are safe.
    const manager = mod.socketManager;
    let settled = false;
    const settle = (success: boolean, payload: any) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      manager.removeMessageWaiter(responseType, waiter);
      respond(success, payload);
    };
    const waiter = (msg: any) => {
      if (msg?.requestId !== message?.requestId) return;
      settle(true, msg);
    };
    const timeout = window.setTimeout(() => settle(false, "Relay request timed out"), timeoutMs ?? 30_000);

    // The messages of a route type are API requests, not responses.
    if (!manager.addMessageWaiter(responseType, waiter)) {
      settled = true;
      clearTimeout(timeout);
      respond(false, `Response type '${responseType}' is already handled and cannot be delegated`);
      return;
    }
    // No reply can come for a message that did not go out.
    if (!manager.send(message)) {
      settle(false, "Failed to send the message over WebSocket");
    }
  }

  if (type === "remoteRequest-delegate") {
    const { targetClientId, action, payload, opts } = data;
    try {
      const result = await remoteRequest(mod.socketManager, targetClientId, action, payload, opts);
      respond(true, result);
    } catch (err) {
      respond(false, (err as Error).message);
    }
  }
}
