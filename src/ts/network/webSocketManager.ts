import { WSCloseCodes } from "../types";
import { ModuleLogger } from "../utils/logger";
import {
  moduleId,
  SETTINGS,
} from "../constants";
import { HandlerContext } from "./routers/baseRouter"
import { openConnectionDialog } from "../utils/connectionDialog";
import { escapeHtml } from "../utils/html";
import { moduleNoticeFlags } from "../utils/moduleNotify";
import { normalizeRelayUrl } from "../utils/relayUrl";
import { rejectPairing } from "../utils/pairingStore";
import { isPlaintextToPublicHost, PLAINTEXT_PUBLIC_HOST_MESSAGE } from "../utils/localHost";
import { dropChunkedUploads } from "../utils/chunkedUpload";
import { endAllSessions } from "./streaming/interactiveSession";

type MessageHandler = (data: any, context: HandlerContext) => void;

type ConnectionState = 'disconnected' | 'connecting' | 'authenticating' | 'connected';

/** What this module can take from the relay, as a comma list in the connect URL. */
const RELAY_FEATURES = "upload-chunk-v1";

/** The relay close reason (code 1000) when a newer connection from the same address takes the slot. */
const REPLACED_REASON = "Replaced by reconnect";

const MIN_PING_INTERVAL_SECONDS = 5;
const MIN_RECONNECT_BASE_DELAY_MS = 250;

/** A cleared or zero setting would give a timer with no delay. */
function atLeast(value: unknown, min: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > min ? n : min;
}

export class WebSocketManager {
  private url: string;
  // The closures of these two hold the token. This class never keeps it in a field.
  private sendAuth: () => void;
  private clearRefusedToken: () => Promise<void>;
  private socket: WebSocket | null = null;
  // Released by teardown but still closing. The relay counts it as this world's
  // connection until the close completes, so connect() must respect it.
  private closingSocket: WebSocket | null = null;
  // connect() refused for closingSocket. The close event then connects, or the
  // refused reconnect would leave no timer.
  private connectAfterClose: boolean = false;
  private messageHandlers: Map<string, MessageHandler> = new Map();
  // The types that the routes of this module hold.
  private routeTypes: Set<string> = new Set();
  // Each waiter gets the messages of its type, after the handler of the type.
  private messageWaiters: Map<string, Set<MessageHandler>> = new Map();
  private reconnectTimer: number | null = null;
  private reconnectAttempts: number = 0;
  private isReconnecting: boolean = false;
  private clientId: string;
  private pingInterval: number | null = null;
  private connectionState: ConnectionState = 'disconnected';
  // Set by close code 4004 DuplicateConnection. A successful connect clears it.
  private deferredByDuplicate: boolean = false;
  // A newer connection from this address (a second tab) took the slot. A connect
  // would take it back, thus the deferred retry asks the relay first.
  private replacedByNewer: boolean = false;
  private hasNotifiedDisconnected: boolean = false;
  // Polls for the slot while 4004 defers this client. Separate from
  // reconnectTimer, so it does not spend the reconnect budget.
  private deferredRetryTimer: number | null = null;
  private static readonly DEFERRED_RETRY_INTERVAL_MS = 30_000;
  // Slow poll armed once the reconnect budget is empty, outside the backoff cycle.
  private giveUpRetryTimer: number | null = null;
  private static readonly GIVE_UP_RETRY_INTERVAL_MS = 300_000; // 5 minutes
  // Messages sent before auth completes wait here. onAuthSuccess flushes them.
  private sendQueue: any[] = [];
  private static readonly MAX_QUEUED_MESSAGES = 100;

  private static instance: WebSocketManager | null = null;

  constructor(url: string, token: string, clientId: string) {
    if (!clientId) {
      throw new Error("WebSocketManager requires a non-empty clientId");
    }
    this.url = url;
    this.clientId = clientId;

    // Keep the token in a closure, out of reach of `this`.
    const capturedToken = token;
    this.sendAuth = () => {
      // Bypasses send() so the auth payload is not state-gated or queued.
      if (this.socket && this.socket.readyState === WebSocket.OPEN) {
        try {
          this.socket.send(JSON.stringify({ type: "auth", token: capturedToken }));
        } catch (err) {
          ModuleLogger.error(`Error sending auth:`, err);
        }
      }
    };

    this.clearRefusedToken = () => rejectPairing(clientId, capturedToken);

    ModuleLogger.info(`Created WebSocketManager with clientId: ${this.clientId}`);

    // First-come, first-serve: the relay allows one connection per world (4004
    // refuses the rest), so an idle GM claims the slot when the holder leaves.
    if (game.user?.isGM && game.user?.role === 4) {
      // Foundry has no "userDisconnected" hook. "userConnected" fires with
      // connected false when a user leaves.
      Hooks.on("userConnected", (user: any, connected: boolean) => {
        if (!connected && user?.isGM) this.onUserDisconnected();
      });
      Hooks.on("createUser", () => this.sendUserList());
      Hooks.on("updateUser", () => this.sendUserList());
      Hooks.on("deleteUser", () => this.sendUserList());
    }
  }

  /** Singleton factory. Returns null unless the user is a full GM (role 4; Assistant GM does not qualify). */
  public static getInstance(url: string, token: string, clientId: string): WebSocketManager | null {
    if (!game.user?.isGM || game.user?.role !== 4) {
      ModuleLogger.info(`WebSocketManager not created: the user is not a full GM`);
      return null;
    }

    if (!WebSocketManager.instance) {
      ModuleLogger.info(`Creating new WebSocketManager instance`);
      WebSocketManager.instance = new WebSocketManager(url, token, clientId);
    }

    return WebSocketManager.instance;
  }

  /**
   * The only writer of connectionState, so relayConnected/relayDisconnected stay
   * symmetric for every exit cause: clean close, error, or 4004 deferral.
   */
  private setConnectionState(next: ConnectionState): void {
    const prev = this.connectionState;
    if (prev === next) return;
    this.connectionState = next;
    if (next === 'connected') {
      Hooks.callAll("foundry-rest-api.relayConnected", this.clientId);
    } else if (prev === 'connected') {
      Hooks.callAll("foundry-rest-api.relayDisconnected");
    }
  }

  /** A departing user can free the 4004-held slot, so a deferred GM retries at once. */
  private onUserDisconnected(): void {
    if (this.isConnected()) return;

    if (this.deferredByDuplicate) {
      ModuleLogger.info(`A GM disconnected. Retrying now (this client was deferred by 4004)`);
      // Cancel any pending poll so this client does not connect twice.
      if (this.deferredRetryTimer !== null) {
        window.clearTimeout(this.deferredRetryTimer);
        this.deferredRetryTimer = null;
      }
      if (this.replacedByNewer) {
        this.retryDeferred();
        return;
      }
      this.deferredByDuplicate = false;
      this.connect();
    }
  }

  /** Connects, but first asks the relay when a connect would evict the holder. */
  private retryDeferred(): void {
    if (!this.replacedByNewer) {
      this.connect();
      return;
    }
    void this.slotState().then((slot) => {
      if (!this.deferredByDuplicate || this.isConnected()) return;
      if (slot === "free") this.connect();
      else if (slot === "held") this.scheduleDeferredRetry();
      else this.stopDeferredWait();
    });
  }

  /** "free" only when the relay says that no connection holds the slot of this world. */
  private async slotState(): Promise<"free" | "held" | "unknown"> {
    try {
      const httpBase = normalizeRelayUrl(this.url).replace(/^ws/, "http");
      const res = await fetch(`${httpBase}/api/clients/${encodeURIComponent(this.clientId)}/active`, {
        signal: AbortSignal.timeout(10_000),
      });
      // The relay has no record of this client, thus it can never answer "free".
      if (res.status === 404) return "unknown";
      if (!res.ok) return "held";
      return (await res.json())?.active === false ? "free" : "held";
    } catch {
      return "held";
    }
  }

  /** A poll with no possible end would run for the life of the page. */
  private stopDeferredWait(): void {
    this.deferredByDuplicate = false;
    this.replacedByNewer = false;
    ModuleLogger.warn(`The relay does not know this client. The wait for the connection slot stops.`);
    ui.notifications?.warn(
      `REST API: Another tab or GM holds the connection. Reload this page to connect.`,
      { permanent: true } as any
    );
  }

  /**
   * Safety net for the deferred wait: the `userConnected` hook (connected false) can fire before the relay
   * frees the slot, or never fire at all (abrupt close, network drop, a closed
   * second tab). onClose re-arms this poll on each repeat 4004.
   */
  private scheduleDeferredRetry(): void {
    if (this.deferredRetryTimer !== null) return;
    this.deferredRetryTimer = window.setTimeout(() => {
      this.deferredRetryTimer = null;
      if (this.deferredByDuplicate && !this.isConnected()) {
        ModuleLogger.info(`Deferred retry: polling the relay for a free slot`);
        this.retryDeferred();
      }
    }, WebSocketManager.DEFERRED_RETRY_INTERVAL_MS);
  }

  connect(): void {
    // Second guard. getInstance() already restricts construction to a full GM.
    if (!game.user?.isGM || game.user?.role !== 4) {
      ModuleLogger.info(`WebSocket connection refused: the user is not a full GM`);
      return;
    }
    
    if (this.connectionState === 'connecting' || this.connectionState === 'authenticating') {
      ModuleLogger.info(`A connection attempt is already in progress`);
      return;
    }

    // Single-socket guard: refuse while any socket is not fully CLOSED, or an error
    // during CLOSING lets connect() make a second live socket (relay code 4004).
    if (this.closingSocket && this.closingSocket.readyState === WebSocket.CLOSED) {
      this.closingSocket = null;
    }
    if ((this.socket && this.socket.readyState !== WebSocket.CLOSED) || this.closingSocket) {
      if (this.closingSocket) this.connectAfterClose = true;
      ModuleLogger.info(`WebSocket already open, connecting, or closing — connect() refused`);
      return;
    }

    // Plaintext ws:// to a public host would send the connection token in the clear.
    if (isPlaintextToPublicHost(this.url)) {
      const msg = `REST API: The module does not connect. ${PLAINTEXT_PUBLIC_HOST_MESSAGE}`;
      ModuleLogger.error(`${msg} (relay=${this.url})`);
      ui.notifications?.error(msg, { permanent: true } as any);
      return;
    }

    // Any connect supersedes the post-give-up slow poll.
    if (this.giveUpRetryTimer !== null) {
      window.clearTimeout(this.giveUpRetryTimer);
      this.giveUpRetryTimer = null;
    }

    this.setConnectionState('connecting');

    try {
      // Accepts wss://host or wss://host/relay. Normalize to /relay.
      const wsUrl = new URL(normalizeRelayUrl(this.url) + '/relay');
      wsUrl.searchParams.set('id', this.clientId);
      // Metadata only: the query string carries no secret.
      if (game.world) {
        wsUrl.searchParams.set('worldId', game.world.id);
        wsUrl.searchParams.set('worldTitle', (game.world as any).title);
      }
      wsUrl.searchParams.set('foundryVersion', game.version);
      wsUrl.searchParams.set('systemId', game.system.id);
      wsUrl.searchParams.set('systemTitle', (game.system as any).title || game.system.id);
      wsUrl.searchParams.set('systemVersion', (game.system as any).version || 'unknown');
      wsUrl.searchParams.set('features', RELAY_FEATURES);

      const customName = game.settings.get(moduleId, "customName") as string;
      if (customName) {
        wsUrl.searchParams.set('customName', customName);
      }

      // The token never goes in the URL. It goes as the first message.
      ModuleLogger.info(`Connecting to WebSocket relay at ${wsUrl.host}`);

      // Every handler below checks `this.socket === socket`, so a late event from
      // a superseded socket cannot disturb the live one.
      const socket = new WebSocket(wsUrl.toString());
      this.socket = socket;

      const connectionTimeout = window.setTimeout(() => {
        if (this.socket === socket && socket.readyState === WebSocket.CONNECTING) {
          ModuleLogger.error(`Connection timed out`);
          socket.close();
          this.closingSocket = socket;
          this.socket = null;
          this.sendQueue = []; // stale: they belong to this failed attempt
          this.setConnectionState('disconnected');
          this.scheduleReconnect();
        }
      }, 5000);

      socket.addEventListener('open', (event) => {
        window.clearTimeout(connectionTimeout);
        if (this.socket !== socket) return;
        this.onOpen(event);
      });

      socket.addEventListener('close', (event) => {
        window.clearTimeout(connectionTimeout);
        // The transport finished closing, so the guard can release it.
        if (this.closingSocket === socket) {
          this.closingSocket = null;
          if (this.connectAfterClose) {
            this.connectAfterClose = false;
            this.connect();
          }
        }
        if (this.socket !== socket) return;
        this.onClose(event);
      });

      socket.addEventListener('error', (event) => {
        window.clearTimeout(connectionTimeout);
        if (this.socket !== socket) return;
        this.onError(event);
      });

      socket.addEventListener('message', (event) => {
        if (this.socket !== socket) return;
        void this.onMessage(event);
      });
    } catch (error) {
      ModuleLogger.error(`Error creating WebSocket:`, error);
      this.setConnectionState('disconnected');
      this.scheduleReconnect();
    }
  }

  disconnect(): void {
    if (this.socket) {
      ModuleLogger.info(`Disconnecting WebSocket`);
      this.socket.close(WSCloseCodes.Normal, "Disconnecting");
      // close() is not immediate. Hold the reference so connect() refuses until
      // the transport closes and the relay frees the slot.
      this.closingSocket = this.socket;
      this.socket = null;
    }

    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.deferredRetryTimer !== null) {
      window.clearTimeout(this.deferredRetryTimer);
      this.deferredRetryTimer = null;
    }

    if (this.giveUpRetryTimer !== null) {
      window.clearTimeout(this.giveUpRetryTimer);
      this.giveUpRetryTimer = null;
    }

    if (this.pingInterval !== null) {
      window.clearInterval(this.pingInterval);
      this.pingInterval = null;
    }

    this.reconnectAttempts = 0;
    this.isReconnecting = false;
    this.connectAfterClose = false;
    this.deferredByDuplicate = false;
    this.replacedByNewer = false;
    this.sendQueue = [];
    dropChunkedUploads();
    // The relay drops the sessions of a closed socket, except when a reconnect
    // from the same address evicts it. Close their sheets here.
    endAllSessions();
    this.setConnectionState('disconnected');
  }

  isConnected(): boolean {
    // Authenticated, not merely OPEN: during 'authenticating' the socket is OPEN
    // but the relay has not authorized any traffic.
    return (
      this.connectionState === 'connected' &&
      this.socket !== null &&
      this.socket.readyState === WebSocket.OPEN
    );
  }

  getClientId(): string {
    return this.clientId;
  }

  send(data: any): boolean {
    // Queue until auth completes. onAuthSuccess flushes the queue, and the auth
    // payload itself bypasses this method (see sendAuth).
    if (this.connectionState === 'connecting' || this.connectionState === 'authenticating') {
      if (this.sendQueue.length >= WebSocketManager.MAX_QUEUED_MESSAGES) {
        ModuleLogger.warn(`Send queue full — dropping message of type: ${data?.type}`);
        return false;
      }
      ModuleLogger.debug(`Connection not authenticated yet — queueing message of type: ${data?.type}`);
      this.sendQueue.push(data);
      return true;
    }

    if (this.connectionState === 'connected' && this.socket && this.socket.readyState === WebSocket.OPEN) {
      try {
        this.socket.send(JSON.stringify(data));
        return true;
      } catch (error) {
        ModuleLogger.error(`Error sending message:`, error);
        return false;
      }
    } else {
      ModuleLogger.debug(`WebSocket not ready, state: ${this.socket?.readyState}`);
      return false;
    }
  }

  /**
   * The last handler set for a type gets its messages. Returns false for a type
   * that a route of this module holds: that handler stays.
   */
  onMessageType(type: string, handler: MessageHandler): boolean {
    if (this.routeTypes.has(type) && this.messageHandlers.get(type) !== handler) {
      ModuleLogger.warn(`Refused to replace the route handler for message type: ${type}`);
      return false;
    }
    this.messageHandlers.set(type, handler);
    return true;
  }

  /** For the routes of this module. onMessageType() cannot replace this handler. */
  reserveMessageType(type: string, handler: MessageHandler): void {
    this.routeTypes.add(type);
    this.messageHandlers.set(type, handler);
  }

  /** Removes a handler only while it is still the registered one. */
  offMessageType(type: string, handler: MessageHandler): void {
    if (this.messageHandlers.get(type) === handler) {
      this.messageHandlers.delete(type);
    }
  }

  /**
   * Adds a listener that does not replace the handler of the type. Returns false
   * for a type that a route of this module holds: its messages are API requests.
   */
  addMessageWaiter(type: string, waiter: MessageHandler): boolean {
    if (this.routeTypes.has(type)) return false;
    const waiters = this.messageWaiters.get(type) ?? new Set<MessageHandler>();
    waiters.add(waiter);
    this.messageWaiters.set(type, waiters);
    return true;
  }

  removeMessageWaiter(type: string, waiter: MessageHandler): void {
    const waiters = this.messageWaiters.get(type);
    if (!waiters) return;
    waiters.delete(waiter);
    if (waiters.size === 0) this.messageWaiters.delete(type);
  }

  private onOpen(_event: Event): void {
    ModuleLogger.info(`WebSocket transport connected. Sending authentication.`);
    this.setConnectionState('authenticating');

    this.sendAuth();
    // onMessage completes the setup when auth-success arrives.
  }

  private onAuthSuccess(): void {
    ModuleLogger.info(`WebSocket authenticated`);
    this.setConnectionState('connected');
    this.reconnectAttempts = 0;
    this.isReconnecting = false;
    this.deferredByDuplicate = false;
    this.replacedByNewer = false;
    this.hasNotifiedDisconnected = false;
    if (this.deferredRetryTimer !== null) {
      window.clearTimeout(this.deferredRetryTimer);
      this.deferredRetryTimer = null;
    }
    if (this.giveUpRetryTimer !== null) {
      window.clearTimeout(this.giveUpRetryTimer);
      this.giveUpRetryTimer = null;
    }

    const queued = this.sendQueue.splice(0, this.sendQueue.length);
    for (const msg of queued) {
      this.send(msg);
    }

    let relayHost = this.url;
    try { relayHost = new URL(this.url).host; } catch { /* noop */ }

    ui.notifications?.info(`REST API: Connected to ${escapeHtml(relayHost)}.`);

    try {
      const gmIds = (game.users?.filter((u: any) => u.isGM && u.active) ?? []).map((u: any) => u.id);
      Promise.resolve(ChatMessage.create({
        whisper: gmIds,
        speaker: { alias: "REST API Module" } as any,
        content: `<i class="fas fa-link"></i> REST API connected to <code>${escapeHtml(relayHost)}</code>`,
        flags: moduleNoticeFlags("relay-connect"),
      })).catch(err => ModuleLogger.warn(`Failed to post connect chat message:`, err));
    } catch (err) {
      ModuleLogger.warn(`Failed to post connect chat message:`, err);
    }

    // The relay sends the Discord and email notifications. Do not duplicate them.
    this.send({ type: "ping" });
    this.sendUserList();

    const pingIntervalSeconds = atLeast(game.settings.get(moduleId, SETTINGS.PING_INTERVAL), MIN_PING_INTERVAL_SECONDS);
    const pingIntervalMs = pingIntervalSeconds * 1000;
    ModuleLogger.info(`Starting application ping interval: ${pingIntervalSeconds} seconds`);

    if (this.pingInterval !== null) {
      window.clearInterval(this.pingInterval);
    }

    this.pingInterval = window.setInterval(() => {
      if (this.isConnected()) {
        this.send({ type: "ping" });
      }
    }, pingIntervalMs);
  }

  private onClose(event: CloseEvent): void {
    ModuleLogger.info(`WebSocket disconnected: ${event.code} - ${event.reason}`);
    const wasConnected = this.connectionState === 'connected';
    this.socket = null;
    // Stale: they queued during a handshake that never completed.
    this.sendQueue = [];
    dropChunkedUploads();
    // The relay drops the sessions of a closed socket, except when a reconnect
    // from the same address evicts it. Close their sheets here.
    endAllSessions();
    this.setConnectionState('disconnected');

    if (this.pingInterval !== null) {
      window.clearInterval(this.pingInterval);
      this.pingInterval = null;
    }

    // Only after a live connection drops, so a relay that is down does not toast
    // on every retry.
    if (wasConnected && event.code !== WSCloseCodes.Normal) {
      let relayHost = this.url;
      try { relayHost = new URL(this.url).host; } catch { /* noop */ }

      ui.notifications?.warn(`REST API: Disconnected from the relay (code ${event.code}).`);

      try {
        const gmIds = (game.users?.filter((u: any) => u.isGM && u.active) ?? []).map((u: any) => u.id);
        Promise.resolve(ChatMessage.create({
          whisper: gmIds,
          speaker: { alias: "REST API Module" } as any,
          content: `<i class="fas fa-unlink"></i> REST API disconnected from <code>${escapeHtml(relayHost)}</code> (code ${event.code}${event.reason ? `: ${escapeHtml(event.reason)}` : ""})`,
          flags: moduleNoticeFlags("relay-disconnect"),
        })).catch(err => ModuleLogger.warn(`Failed to post disconnect chat message:`, err));
      } catch (err) {
        ModuleLogger.warn(`Failed to post disconnect chat message:`, err);
      }

    }

    // No reconnect on 1000, 1008, 4001, 4002 or 4004. An auth failure clears the
    // bad token, or the module loops forever. 4004 defers and polls instead.
    // The relay also sends 4002 "Authentication timeout" when the auth message
    // does not arrive in 10 seconds (a slow browser). The token is then still
    // good, so keep it and reconnect.
    const isAuthTimeout =
      event.code === WSCloseCodes.NoAuth && /timeout/i.test(event.reason || "");
    // The token's IP allowlist refused this address. The token is still good, and
    // a new pair would get the same allowlist: keep the token and stop.
    const isIpRefused =
      event.code === WSCloseCodes.NoAuth && /ip address not allowed/i.test(event.reason || "");
    if (isIpRefused) {
      ModuleLogger.error(`The relay refused this IP address. The token stays. Not reconnecting.`);
      ui.notifications?.error(
        `REST API: The relay refused the IP address of this browser. Add it to the IP allowlist of the connection token in the relay dashboard, then reload.`,
        { permanent: true } as any
      );
      return;
    }
    const isPermanentAuthFailure = !isAuthTimeout && (
      event.code === WSCloseCodes.PolicyViolation ||
      event.code === WSCloseCodes.NoAuth ||
      event.code === WSCloseCodes.NoClientId);

    // Without this rule the tab stops in silence and never connects again.
    const isReplaced = event.code === WSCloseCodes.Normal && event.reason === REPLACED_REASON;
    if (event.code === WSCloseCodes.DuplicateConnection || isReplaced) {
      ModuleLogger.info(`Connection slot held by another GM or tab (${event.code}). Waiting for the slot.`);
      this.replacedByNewer = isReplaced;
      // Only on entry to the deferred state. The poll re-enters here each time.
      if (!this.deferredByDuplicate) {
        ui.notifications?.info(`REST API: Connected through another GM's browser.`);
        this.deferredByDuplicate = true;
        Hooks.callAll("foundry-rest-api.relayDeferred");
      }
      this.scheduleDeferredRetry();
      return;
    }

    if (event.code === WSCloseCodes.Normal || isPermanentAuthFailure) {
      if (isPermanentAuthFailure) {
        const reason = event.reason || `code ${event.code}`;
        ModuleLogger.error(`The relay rejected the connection (${reason}). Clearing the local token and prompting a re-pair.`);
        // The relay chooses the close reason. ui.notifications renders its
        // message as HTML: raw on v12, allowlist-cleaned on v13 and v14.
        ui.notifications?.error(
          `REST API: The relay rejected the connection (${escapeHtml(reason)}). Use "Manage Connection" in the module settings to re-pair.`,
          { permanent: true } as any
        );

        // The token of this world in this browser only. Clearing the world
        // settings would force every other GM of this world to pair again.
        void (async () => {
          try {
            await this.clearRefusedToken();
            ModuleLogger.info("Cleared invalid connection token from this browser's local storage.");
            openConnectionDialog();
          } catch (err) {
            ModuleLogger.warn("Failed to clear invalid token from client-scope settings:", err);
          }
        })();
      }
      return;
    }

    if (isAuthTimeout) {
      ModuleLogger.warn(`The relay closed the connection: the auth message was too late. The token stays. Reconnecting.`);
    }
    this.scheduleReconnect();
  }

  // The browser sends close after error. onClose sets the state, thus it can
  // see that a live connection dropped and tell the GM.
  private onError(event: Event): void {
    ModuleLogger.error(`WebSocket error:`, event);
  }

  private async onMessage(event: MessageEvent): Promise<void> {
    try {
      const data = JSON.parse(event.data);

      // A repeat auth-success must not re-run onAuthSuccess: it would toast,
      // whisper, and flush the queue a second time.
      if (data.type === 'auth-success') {
        if (this.connectionState === 'connected') {
          ModuleLogger.warn(`Ignoring a repeat auth-success — already authenticated`);
          return;
        }
        this.onAuthSuccess();
        return;
      }

      if (this.connectionState === 'authenticating') {
        ModuleLogger.warn(`Received non-auth message during authentication: ${data.type}`);
        return;
      }

      if (!data.type) return;
      const handler = this.messageHandlers.get(data.type);
      const waiters = this.messageWaiters.get(data.type);
      if (!handler && !waiters) {
        ModuleLogger.debug(`No handler for message type: ${data.type}`);
        return;
      }
      const context = { socketManager: this } as HandlerContext;
      try {
        handler?.(data, context);
      } finally {
        // A waiter removes itself, thus the loop reads a copy.
        for (const waiter of [...(waiters ?? [])]) waiter(data, context);
      }
    } catch (error) {
      ModuleLogger.error(`Error processing message:`, error);
    }
  }

  private sendUserList(): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    const users = (game.users?.contents ?? []).map((u: any) => ({
      id: u.id,
      name: u.name ?? '',
      role: u.role,
      active: u.active,
    }));
    if (users.length === 0) return;
    try {
      this.socket.send(JSON.stringify({ type: 'player-list', users }));
    } catch (err) {
      ModuleLogger.warn('Failed to send player-list:', err);
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null || this.isReconnecting) {
      return;
    }
    this.isReconnecting = true;

    const maxAttempts = game.settings.get(moduleId, SETTINGS.RECONNECT_MAX_ATTEMPTS) as number;
    const baseDelay = atLeast(game.settings.get(moduleId, SETTINGS.RECONNECT_BASE_DELAY), MIN_RECONNECT_BASE_DELAY_MS);
    
    this.reconnectAttempts++;

    if (this.reconnectAttempts === 1 && !this.hasNotifiedDisconnected) {
      this.hasNotifiedDisconnected = true;
      let relayHost = this.url;
      try { relayHost = new URL(this.url).host; } catch { /* noop */ }
      ui.notifications?.warn(`REST API: No connection to ${escapeHtml(relayHost)}. Retrying.`);
    }

    if (this.reconnectAttempts > maxAttempts) {
      ModuleLogger.error(`Reached the maximum reconnect attempts (${maxAttempts}). Retrying every ${WebSocketManager.GIVE_UP_RETRY_INTERVAL_MS / 60000} minutes from now on.`);
      // reconnectAttempts stays above the cap, so each failed slow-poll returns
      // here instead of starting a new backoff burst.
      this.isReconnecting = false;
      this.scheduleGiveUpRetry();
      return;
    }
    
    const delay = Math.min(30000, baseDelay * Math.pow(2, this.reconnectAttempts - 1));
    ModuleLogger.info(`Scheduling reconnect in ${delay}ms (attempt ${this.reconnectAttempts}/${maxAttempts})`);
    
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.isReconnecting = false;
      ModuleLogger.info(`Reconnecting`);
      this.connect();
    }, delay);
  }

  /** One connect attempt per interval after the backoff budget is spent, so the
   * module keeps probing for a relay that comes back. */
  private scheduleGiveUpRetry(): void {
    if (this.giveUpRetryTimer !== null) return;
    this.giveUpRetryTimer = window.setTimeout(() => {
      this.giveUpRetryTimer = null;
      if (!this.isConnected()) {
        ModuleLogger.info(`Slow retry after the reconnect budget ran out`);
        this.connect();
      }
    }, WebSocketManager.GIVE_UP_RETRY_INTERVAL_MS);
  }
}