import { moduleId } from "../constants";
import { ModuleLogger } from "./logger";
import { escapeHtml } from "./html";
import { idOf } from "./rollVisibility";

/**
 * Interactive chat cards: a GM posts buttons, players click, and each reply returns
 * as a flagged chat message the GM client records. Used by roll-request-create and
 * player-prompt-create. The click and reply paths run on EVERY client, not only on
 * the relay-connected GM, because the player who clicks does the rolling.
 */

export class CardTracker<T> {
  private readonly entries = new Map<string, T>();

  constructor(
    private readonly maxEntries: number = 100,
    private readonly onEvict?: (entry: T) => void
  ) {}

  set(id: string, entry: T): void {
    this.entries.set(id, entry);
    // Map preserves insertion order, so the first key is the oldest.
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this.entries.get(oldest);
      this.entries.delete(oldest);
      if (evicted !== undefined) this.onEvict?.(evicted);
    }
  }

  get(id: string): T | undefined {
    return this.entries.get(id);
  }

  delete(id: string): boolean {
    return this.entries.delete(id);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

export function makeCardId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).substring(2, 10)}`;
}

/**
 * The author the Foundry server stamped on the message. Foundry refuses a create
 * whose author is not the sender (BaseChatMessage#canCreate), so a client cannot
 * forge this.
 */
function resolveMessageAuthor(message: any): User | null {
  const id = idOf(message?.author) ?? idOf(message?.user);
  return (id ? (game.users?.get(id) as any) : null) ?? null;
}

/**
 * A non-GM may only submit a reply that names themselves. An unresolvable author
 * fails: nothing then binds the reply to a real user.
 */
export function isAuthenticReply(message: any, claimedUserId: string | null | undefined): boolean {
  const author = resolveMessageAuthor(message);
  if (!author) return false;
  if (author.isGM) return true;
  return claimedUserId === author.id;
}

/**
 * The card direction, the counterpart of isAuthenticReply: a card is real only
 * when a GM authored the message that holds the flag. Any player can create a
 * chat message with any content and any flags.
 */
export function gmAuthoredCardFlag(messageId: unknown, flagKey: string): any | null {
  if (typeof messageId !== "string" || !messageId) return null;
  const message: any = (game.messages as any)?.get?.(messageId);
  if (!message) return null;
  const author = resolveMessageAuthor(message);
  if (!author?.isGM) return null;
  return message.flags?.[moduleId]?.[flagKey] ?? null;
}

export type CardKind = "prompt" | "roll-request";

/** A user for prompts, an actor for roll requests. */
export interface CardTarget {
  targetId: string;
  targetName: string;
  /**
   * Who may answer for this target: the target user for a prompt, the actor owners
   * for a roll request. A GM may always answer.
   */
  allowedResponders: string[];
  responded: boolean;
  respondedBy: string | null;
  respondedById: string | null;
  respondedAt: number | null;
  /** An answer string, or { total, formula }. */
  value: any;
}

export interface InteractiveCardEntry {
  id: string;
  kind: CardKind;
  visibility: "public" | "gm-only";
  /** Response window in seconds. 0 = never expires. */
  timeoutSeconds: number;
  createdAt: number;
  expired: boolean;
  messageId: string | null;
  /** { question, options } or { formula, label }. */
  detail: Record<string, any>;
  targets: CardTarget[];
}

/**
 * Lives on the relay-connected GM client. No reply to an evicted card is
 * recorded, thus its buttons go off.
 */
export const cardTracker = new CardTracker<InteractiveCardEntry>(100, entry => { void disableCard(entry); });

export interface InteractiveCardSpec {
  kind: CardKind;
  buttonSelector: string;
  onClick: (button: any, event?: any) => Promise<void> | void;
  /** Flag key under `flags[moduleId]` identifying a reply message. */
  replyFlag: string;
  /** Called only after `isAuthenticReply` passes. `author` is server-stamped. */
  onReply: (reply: any, message: any, author: User) => void;
}

const specs: InteractiveCardSpec[] = [];
let bound = false;

/** The largest delay of setTimeout: 2^31-1 ms, 24.8 days. */
const MAX_TIMER_MS = 2147483647;

export function trackCard(entry: InteractiveCardEntry): void {
  cardTracker.set(entry.id, entry);
  const delay = entry.timeoutSeconds * 1000;
  // setTimeout fires at once for a longer delay. isCardExpired reads the clock,
  // thus a long card still refuses a late reply.
  if (delay > 0 && delay <= MAX_TIMER_MS) {
    // Expiry runs on this GM client and disables the buttons for everyone.
    // Browser setTimeout returns a number, so unref() is Node-only.
    const timer: any = setTimeout(() => { void expireCard(entry.id); }, delay);
    timer?.unref?.();
  }
}

/** The timer normally sets `expired`, but a reloaded GM client loses its timers. */
export function isCardExpired(entry: InteractiveCardEntry): boolean {
  if (entry.expired) return true;
  if (!entry.timeoutSeconds || entry.timeoutSeconds <= 0) return false;
  return Date.now() >= entry.createdAt + entry.timeoutSeconds * 1000;
}

async function expireCard(id: string): Promise<void> {
  const entry = cardTracker.get(id);
  if (entry) await disableCard(entry);
}

async function disableCard(entry: InteractiveCardEntry): Promise<void> {
  const id = entry.id;
  if (entry.expired) return;
  if (entry.targets.length > 0 && entry.targets.every(t => t.responded)) return;
  entry.expired = true;

  const spec = specs.find(s => s.kind === entry.kind);
  const buttonClass = spec?.buttonSelector.replace(/^\./, "");
  try {
    const message: any = entry.messageId ? (game.messages as any)?.get?.(entry.messageId) : null;
    if (buttonClass && message?.content && typeof message.update === "function") {
      // Updating content re-renders the card on every client.
      const content = String(message.content).replace(
        new RegExp(`<button type="button" class="${buttonClass}"`, "g"),
        `<button type="button" disabled class="${buttonClass}"`
      );
      await message.update({ content });
    }
  } catch (err) {
    ModuleLogger.warn(`Could not disable the expired card ${id}:`, err);
  }
}

/** The user ids that own an actor, for a roll-request target. */
export function actorResponderIds(actor: any): string[] {
  const users: any[] = (game.users as any)?.contents ?? [];
  return users
    .filter(u => idOf(u) && actor?.testUserPermission?.(u, 3)) // 3 = OWNER
    .map(u => String(u.id));
}

/**
 * Null when the reply does not count: wrong kind, unknown or expired card, bad
 * target (missing, or already answered), or a barred author.
 */
export function recordCardResponse(
  id: string,
  kind: CardKind,
  targetId: string,
  response: { authorId: string | null; respondedBy: string | null; respondedAt: number | null; value: any }
): InteractiveCardEntry | null {
  const entry = cardTracker.get(id);
  if (!entry || entry.kind !== kind) return null;
  if (isCardExpired(entry)) return null;
  const target = entry.targets.find(t => t.targetId === targetId);
  if (!target || target.responded) return null;

  const author: any = response.authorId ? game.users?.get(response.authorId) : null;
  if (!author) return null;
  if (!author.isGM && !target.allowedResponders?.includes(author.id)) return null;

  target.responded = true;
  target.respondedBy = response.respondedBy;
  target.respondedById = author.id;
  target.respondedAt = response.respondedAt;
  target.value = response.value;
  return entry;
}

/**
 * `status` is derived at read time: answered when every target replied, expired when
 * the deadline passed with replies missing, otherwise pending. `redact` nulls value,
 * respondedBy and respondedById, for a non-GM caller reading a gm-only card.
 */
export function serializeCardStatus(entry: InteractiveCardEntry, redact: boolean): Record<string, any> {
  const responded = entry.targets.filter(t => t.responded).length;
  const answered = entry.targets.length > 0 && responded === entry.targets.length;
  const expired = !answered && isCardExpired(entry);
  return {
    id: entry.id,
    kind: entry.kind,
    status: answered ? "answered" : expired ? "expired" : "pending",
    visibility: entry.visibility,
    messageId: entry.messageId,
    createdAt: entry.createdAt,
    expiresAt: entry.timeoutSeconds > 0 ? entry.createdAt + entry.timeoutSeconds * 1000 : null,
    requested: entry.targets.length,
    responded,
    detail: entry.detail,
    responses: entry.targets.map(t => ({
      targetId: t.targetId,
      targetName: t.targetName,
      responded: t.responded,
      respondedBy: redact ? null : t.respondedBy,
      respondedById: redact ? null : t.respondedById,
      respondedAt: t.respondedAt,
      value: redact ? null : t.value,
    })),
  };
}

/**
 * The authenticity gate on the reply path. The flag key picks the spec, so a reply
 * reaches only the card kind that owns it. The gate drops a reply naming a user its
 * author cannot speak for.
 */
export function handleInteractiveCardReply(message: any): void {
  for (const registered of specs) {
    const reply = message?.flags?.[moduleId]?.[registered.replyFlag];
    if (!reply) continue;
    const author = resolveMessageAuthor(message);
    if (!author || !isAuthenticReply(message, reply.userId)) return;
    try {
      registered.onReply(reply, message, author);
    } catch (err) {
      ModuleLogger.error(`Error recording interactive card reply:`, err);
    }
    return;
  }
}

/** The first registration installs the one shared click listener and reply hook. */
export function registerInteractiveCard(spec: InteractiveCardSpec): void {
  specs.push(spec);
  if (bound) return;
  bound = true;

  // A delegated body listener sidesteps the renderChatMessage (v12, jQuery) vs
  // renderChatMessageHTML (v13+, HTMLElement) split.
  Hooks.once("ready", () => {
    if (typeof document !== "undefined") {
      document.body.addEventListener("click", (event: any) => {
        for (const registered of specs) {
          const button = event?.target?.closest?.(registered.buttonSelector);
          if (!button) continue;
          event.preventDefault?.();
          void (async () => {
            try {
              await registered.onClick(button, event);
            } catch (err) {
              ModuleLogger.error(`Interactive card click failed:`, err);
              ui.notifications?.error(escapeHtml(`Action failed: ${(err as Error).message}`));
            }
          })();
          return;
        }
      });
    }

    Hooks.on("createChatMessage", (message: any) => handleInteractiveCardReply(message));
  });
}
