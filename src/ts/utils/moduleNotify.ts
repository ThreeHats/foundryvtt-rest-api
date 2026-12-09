import { moduleId } from "../constants";
import { ModuleLogger } from "./logger";
import { FoundryRestApi } from "../types";
import { escapeHtml } from "./html";

/**
 * Emits module events to the relay over the authenticated WebSocket. The relay owns
 * all webhook and email routing per account and per scoped key. This file only emits
 * the event.
 */

export type ModuleEventName = "settings-change" | "execute-js" | "macro-execute";

export interface ModuleNotifyEvent {
  event: ModuleEventName;
  details?: string;
  actor?: string;
  world?: string;
}

/** Fire and forget: logs failures, and drops the event when the socket is down. */
export function notifyRelay(evt: ModuleNotifyEvent): void {
  const module = game.modules.get(moduleId) as FoundryRestApi | undefined;
  const sm = module?.socketManager;
  if (!sm || !sm.isConnected()) {
    ModuleLogger.debug(`module-notify skipped (WS not connected): ${evt.event}`);
    return;
  }

  try {
    sm.send({
      type: "module-notify",
      event: evt.event,
      details: evt.details ?? "",
      actor: evt.actor ?? game.user?.name ?? "",
      world: evt.world ?? (game.world as any)?.title ?? "",
    });
  } catch (err) {
    ModuleLogger.warn(`Failed to emit module-notify event ${evt.event}:`, err);
  }
}

/** The kinds of GM notice whispers that this module posts. */
export type ModuleNoticeKind = ModuleEventName | "relay-connect" | "relay-disconnect";

/**
 * The chat message flags of a GM notice whisper: `flags[moduleId].notice`.
 * A consumer that relays whispers (for example to Discord) can skip these.
 */
export function moduleNoticeFlags(kind: ModuleNoticeKind): Record<string, any> {
  return { [moduleId]: { notice: kind } };
}

const SENSITIVE_SETTING_KEYS = [
  "wsRelayUrl",
  "pairedRelayUrl",
  "clientId",
  "serverFingerprint",
  "allowExecuteJs",
  "allowMacroExecute",
  "allowMacroWrite",
  "codeExecutionPermission",
  "notifyOnExecuteJs",
  "notifyOnMacroExecute",
];

/**
 * Warns the GMs when a sensitive world setting changes. The hook fires on every
 * client, thus only the client of the user who made the change posts the
 * whisper. The relay event goes from the client that holds the relay connection.
 */
export function onSensitiveSettingChange(setting: any, userId: string | undefined): void {
  const key: string | undefined = setting?.key;
  if (!key || !key.startsWith(moduleId + ".")) return;
  const settingName = key.substring(moduleId.length + 1);
  if (!SENSITIVE_SETTING_KEYS.includes(settingName)) return;

  const changer: any = (userId ? game.users?.get(userId) : null) ?? null;
  const changerName = changer?.name ?? userId ?? "Unknown user";

  // notifyRelay sends nothing from a client with no relay connection.
  notifyRelay({
    event: "settings-change",
    details: `${changerName} changed the setting \`${settingName}\``,
    actor: changerName,
  });

  if (game.user?.isGM) {
    ui.notifications?.warn(`The REST API setting "${escapeHtml(settingName)}" changed`);
  }

  if (!userId || userId !== game.user?.id) return;

  const gmUserIds = (game.users?.filter((u: any) => u.isGM && u.active) ?? []).map((u: any) => u.id);
  Promise.resolve()
    .then(() => ChatMessage.create({
      whisper: gmUserIds,
      speaker: { alias: "REST API Module" } as any,
      content: `<b>⚠ REST API setting changed:</b> ${escapeHtml(changerName)} changed <code>${escapeHtml(settingName)}</code>`,
      flags: moduleNoticeFlags("settings-change"),
    } as any))
    .catch(err => ModuleLogger.warn(`Failed to post settings-change chat message:`, err));
}
