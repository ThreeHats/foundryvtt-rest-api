import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { moduleId } from "../../constants";
import { assertGM } from "../../utils/permissions";
import { resolveActorByIdentifier } from "../../utils/actors";
import { escapeHtml } from "../../utils/html";
import { getFoundryVersionMajor } from "../../utils/version";
import {
  InteractiveCardEntry,
  actorResponderIds,
  cardTracker,
  gmAuthoredCardFlag,
  makeCardId,
  recordCardResponse,
  registerInteractiveCard,
  serializeCardStatus,
  trackCard,
} from "../../utils/interactiveCard";

export const router = new Router("rollRequestRouter");

/**
 * Interactive player roll requests. roll-request-create posts a chat card with
 * one button per character. A click rolls on that player's client, and a flag on
 * the result message lets the GM client record it. utils/interactiveCard holds
 * the handling that player prompts share.
 */

function buildRollRequestContent(
  rollRequestId: string,
  formula: string,
  label: string,
  characters: { uuid: string; name: string }[]
): string {
  // Buttons carry identifiers only. The formula, label and visibility stay out of
  // the DOM and come from the message flag, which a player cannot forge.
  const buttons = characters.map(c =>
    `<button type="button" class="rest-api-roll-request-button" ` +
    `data-request-id="${escapeHtml(rollRequestId)}" ` +
    `data-actor-uuid="${escapeHtml(c.uuid)}">` +
    `<i class="fas fa-dice-d20"></i> Roll for ${escapeHtml(c.name)}</button>`
  ).join("");

  return `<div class="rest-api-roll-request" data-request-id="${escapeHtml(rollRequestId)}">` +
    `<p><strong>${escapeHtml(label)}</strong> <span class="rest-api-roll-request-formula">(${escapeHtml(formula)})</span></p>` +
    `<div class="rest-api-roll-request-buttons">${buttons}</div>` +
    `</div>`;
}

router.addHandledRoute({
  actionType: "roll-request-create",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received roll-request-create request`);

    if (user) {
      assertGM(user, "request player rolls");
    }

    if (!data.formula || typeof data.formula !== "string") {
      throw new Error("'formula' is required (e.g. \"1d20+@abilities.dex.mod\")");
    }
    // Each click on a card with a bad formula fails.
    if (!Roll.validate(data.formula)) {
      throw new Error(`Invalid roll formula: '${data.formula}'`);
    }
    if (!Array.isArray(data.characters) || data.characters.length === 0) {
      throw new Error("'characters' is required (array of actor uuids, ids, or names)");
    }

    const visibility = String(data.visibility ?? "public").toLowerCase();
    if (visibility !== "public" && visibility !== "gm-only") {
      throw new Error(`Invalid visibility: '${data.visibility}'. Use public or gm-only`);
    }

    const rawTimeout = Number(data.timeoutSeconds);
    const timeoutSeconds = Number.isFinite(rawTimeout) && rawTimeout >= 0 ? Math.floor(rawTimeout) : 300;

    const label = data.label && typeof data.label === "string"
      ? data.label
      : `Roll ${data.formula}`;

    const resolved: { uuid: string; id: string | null; name: string }[] = [];
    const failed: { identifier: string; error: string }[] = [];
    const seen = new Set<string>();
    // Record who can roll for each character now, while the actor is resolved.
    const responders = new Map<string, string[]>();

    for (const identifier of data.characters) {
      const actor = await resolveActorByIdentifier(identifier);
      if (!actor) {
        failed.push({ identifier, error: `Character not found: ${identifier}` });
        continue;
      }
      if (seen.has(actor.uuid)) continue;
      seen.add(actor.uuid);
      resolved.push({ uuid: actor.uuid, id: actor.id ?? null, name: actor.name });
      responders.set(actor.uuid, actorResponderIds(actor));
    }

    if (resolved.length === 0) {
      throw new Error(`No characters resolved: ${failed.map(f => f.identifier).join(", ")}`);
    }

    const id = makeCardId("rollreq");
    const content = buildRollRequestContent(id, data.formula, label, resolved);

    const messageData: any = {
      content,
      speaker: { alias: "Roll Request" },
      flags: {
        [moduleId]: {
          rollRequest: {
            id,
            formula: data.formula,
            label,
            visibility,
            actorUuids: resolved.map(c => c.uuid)
          }
        }
      }
    };

    // The request message stays public so players can click it. gm-only applies
    // to the result rolls: the click handler sets the gm mode on each one.
    const message = await ChatMessage.create(messageData);
    if (!message) {
      throw new Error("Failed to create roll request chat message");
    }

    const entry: InteractiveCardEntry = {
      id,
      kind: "roll-request",
      visibility: visibility as "public" | "gm-only",
      timeoutSeconds,
      createdAt: Date.now(),
      expired: false,
      messageId: (message as any).id ?? null,
      detail: { formula: data.formula, label },
      targets: resolved.map(c => ({
        targetId: c.uuid,
        targetName: c.name,
        allowedResponders: responders.get(c.uuid) ?? [],
        responded: false,
        respondedBy: null,
        respondedById: null,
        respondedAt: null,
        value: null
      }))
    };
    trackCard(entry);

    return {
      id,
      messageId: entry.messageId,
      formula: data.formula,
      label,
      visibility,
      timeoutSeconds,
      characters: resolved,
      failed
    };
  }
});

router.addHandledRoute({
  actionType: "roll-request-status",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received roll-request-status request for: ${data.rollRequestId}`);

    const entry = cardTracker.get(data.rollRequestId);
    if (!entry || entry.kind !== "roll-request") {
      throw new Error(`Roll request not found: ${data.rollRequestId} (requests are tracked in-memory on the connected GM client)`);
    }

    // gm-only rolls go out as gmroll, so a claimed non-GM sees the progress but
    // not the values or the responders.
    const redact = !!user && !user.isGM && entry.visibility === "gm-only";

    return { ...serializeCardStatus(entry, redact) };
  }
});

// The code below runs on every client, not only the relay-connected GM.

/**
 * Read the request from the chat message flag, never the button dataset: DOM
 * data can be forged to evaluate any Roll or turn a gm-only request public. The
 * message must come from a GM, because any player can post a flag.
 */
function rollRequestFromMessage(container: any, requestId: string): any | null {
  const messageId = container?.closest?.("[data-message-id]")?.dataset?.messageId;
  const flag = gmAuthoredCardFlag(messageId, "rollRequest");
  if (!flag || flag.id !== requestId) return null;
  return flag;
}

/** Tracker entry reshaped like the message flag. */
function rollRequestFromTracker(requestId: string): any | null {
  const entry = cardTracker.get(requestId);
  if (!entry || entry.kind !== "roll-request") return null;
  return {
    id: entry.id,
    formula: entry.detail.formula,
    label: entry.detail.label,
    visibility: entry.visibility,
    actorUuids: entry.targets.map(t => t.targetId)
  };
}

export async function onRollRequestClick(button: any): Promise<void> {
  const { requestId, actorUuid } = button?.dataset || {};
  if (!requestId || !actorUuid) return;

  // The flag is authoritative. The tracker fallback on the GM client keeps a
  // re-render from stranding a button.
  const flag = rollRequestFromMessage(button.closest?.(".rest-api-roll-request"), requestId)
    ?? rollRequestFromTracker(requestId);
  if (!flag) {
    ui.notifications?.warn("This roll request is no longer available");
    return;
  }
  const formula: string = flag.formula;
  const label: string = flag.label;
  const visibility: string = flag.visibility;
  if (!formula) return;

  // A forged button that points at another actor is not part of this request.
  const allowedUuids: string[] = flag.actorUuids ?? [];
  if (allowedUuids.length > 0 && !allowedUuids.includes(actorUuid)) {
    ui.notifications?.warn("That character is not part of this roll request");
    return;
  }

  try {
    const actor: any = await fromUuid(actorUuid);
    if (!actor) {
      ui.notifications?.warn(escapeHtml(`Roll request: actor not found (${actorUuid})`));
      return;
    }

    const isOwner = actor.isOwner ?? actor.testUserPermission?.(game.user, 3) ?? false;
    if (!game.user?.isGM && !isOwner) {
      ui.notifications?.warn(escapeHtml(`You do not own ${actor.name}. Ask the owner of this character to roll.`));
      return;
    }

    button.disabled = true;

    const roll = new Roll(formula, actor.getRollData?.() ?? {});
    await roll.evaluate();

    // v14 names the option messageMode. rollMode is deprecated there.
    const gmOnly = visibility === "gm-only";
    const modeOptions: any = getFoundryVersionMajor() >= 14
      ? { messageMode: gmOnly ? "gm" : "public" }
      : { rollMode: gmOnly ? "gmroll" : "publicroll" };

    await roll.toMessage(
      {
        speaker: ChatMessage.getSpeaker({ actor }),
        flavor: label ? `${escapeHtml(label)} — ${escapeHtml(actor.name)}` : `Roll request — ${escapeHtml(actor.name)}`,
        flags: {
          [moduleId]: {
            rollRequestResult: {
              requestId,
              actorUuid,
              userId: game.user?.id ?? null,
              userName: game.user?.name ?? null
            }
          }
        }
      },
      modeOptions
    );
  } catch (err) {
    if (button) button.disabled = false;
    ModuleLogger.error(`Roll request button failed:`, err);
    ui.notifications?.error(escapeHtml(`Roll request failed: ${(err as Error).message}`));
  }
}

/**
 * `author` is the server-stamped message author, so the recorded responder is real.
 * recordCardResponse then checks that the author can roll for that character.
 */
function recordRollRequestResult(reply: any, message: any, author: User): void {
  recordCardResponse(reply.requestId, "roll-request", reply.actorUuid, {
    authorId: author?.id ?? null,
    respondedBy: author?.name ?? author?.id ?? null,
    respondedAt: message?.timestamp ?? Date.now(),
    value: {
      total: message?.rolls?.[0]?.total ?? null,
      formula: message?.rolls?.[0]?.formula ?? null
    }
  });
}

registerInteractiveCard({
  kind: "roll-request",
  buttonSelector: ".rest-api-roll-request-button",
  onClick: onRollRequestClick,
  replyFlag: "rollRequestResult",
  onReply: recordRollRequestResult,
});
