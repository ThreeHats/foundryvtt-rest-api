import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { moduleId } from "../../constants";
import { assertGM, resolveUser } from "../../utils/permissions";
import { escapeHtml } from "../../utils/html";
import {
  InteractiveCardEntry,
  cardTracker,
  gmAuthoredCardFlag,
  makeCardId,
  recordCardResponse,
  registerInteractiveCard,
  serializeCardStatus,
  trackCard,
} from "../../utils/interactiveCard";

export const router = new Router("playerPromptRouter");

/**
 * A chat card asks targeted players a question. Their answers come back as
 * flagged messages. The GM client records them in the shared tracker and emits a
 * `prompt-response` hook. utils/interactiveCard holds the id, tracker, click,
 * reply and expiry handling that roll requests share.
 */

const MAX_OPTIONS = 6;
/** A longer free-text answer is cut to this length. */
const MAX_ANSWER_LENGTH = 2000;

function buildPromptContent(
  promptId: string,
  question: string,
  options: string[] | null,
  targetIds: string[]
): string {
  const targets = escapeHtml(targetIds.join(","));
  let controls: string;
  if (options && options.length > 0) {
    controls = `<div class="rest-api-player-prompt-buttons">` +
      options.map(o =>
        `<button type="button" class="rest-api-player-prompt-button" ` +
        `data-prompt-id="${escapeHtml(promptId)}" data-answer="${escapeHtml(o)}">` +
        `${escapeHtml(o)}</button>`
      ).join("") +
      `</div>`;
  } else {
    controls = `<div class="rest-api-player-prompt-freetext">` +
      `<input type="text" class="rest-api-player-prompt-input" placeholder="Type your answer…" />` +
      `<button type="button" class="rest-api-player-prompt-button" ` +
      `data-prompt-id="${escapeHtml(promptId)}" data-freetext="1">Submit</button>` +
      `</div>`;
  }

  return `<div class="rest-api-player-prompt" data-prompt-id="${escapeHtml(promptId)}" data-targets="${targets}">` +
    `<p><strong>${escapeHtml(question)}</strong></p>${controls}</div>`;
}

router.addHandledRoute({
  actionType: "player-prompt-create",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received player-prompt-create request`);

    if (user) assertGM(user, "prompt players");

    if (!data.question || typeof data.question !== "string") {
      throw new Error("'question' is required");
    }
    if (!Array.isArray(data.users) || data.users.length === 0) {
      throw new Error("'users' is required (array of user ids or names)");
    }

    let options: string[] | null = null;
    if (data.options !== undefined && data.options !== null) {
      if (!Array.isArray(data.options)) {
        throw new Error("'options' must be an array of strings (omit for a free-text prompt)");
      }
      if (data.options.length > MAX_OPTIONS) {
        throw new Error(`'options' can have at most ${MAX_OPTIONS} entries`);
      }
      const mapped = data.options.map((o: any) => String(o));
      if (mapped.length > 0) options = mapped;
    }

    const visibility = String(data.visibility ?? "public").toLowerCase();
    if (visibility !== "public" && visibility !== "gm-only") {
      throw new Error(`Invalid visibility: '${data.visibility}'. Use public or gm-only`);
    }

    const rawTimeout = Number(data.timeoutSeconds);
    const timeoutSeconds = Number.isFinite(rawTimeout) && rawTimeout >= 0 ? Math.floor(rawTimeout) : 300;

    const resolved: { id: string; name: string }[] = [];
    const failed: { identifier: string; error: string }[] = [];
    const seen = new Set<string>();
    for (const identifier of data.users) {
      const u = resolveUser(String(identifier));
      if (!u || !u.id) {
        failed.push({ identifier: String(identifier), error: `User not found: ${identifier}` });
        continue;
      }
      const uid = String(u.id);
      if (seen.has(uid)) continue;
      seen.add(uid);
      resolved.push({ id: uid, name: u.name ?? uid });
    }
    if (resolved.length === 0) {
      throw new Error(`No users resolved: ${failed.map(f => f.identifier).join(", ")}`);
    }

    const id = makeCardId("prompt");
    const targetIds = resolved.map(r => r.id);
    const content = buildPromptContent(id, data.question, options, targetIds);

    // visibility covers the card and the answers. "public" is table-wide, but
    // only targets get working buttons. "gm-only" whispers to targets and GMs.
    const gmIds = (ChatMessage as any).getWhisperRecipients?.("GM")?.map((u: any) => u.id) ?? [];
    const whisper = visibility === "gm-only"
      ? [...new Set([...targetIds, ...gmIds])]
      : [];

    const message = await ChatMessage.create({
      content,
      whisper,
      speaker: { alias: "Player Prompt" },
      flags: {
        [moduleId]: {
          playerPrompt: { id, question: data.question, options, visibility, targetIds }
        }
      }
    } as any);
    if (!message) throw new Error("Failed to create player prompt chat message");

    const entry: InteractiveCardEntry = {
      id,
      kind: "prompt",
      visibility: visibility as "public" | "gm-only",
      timeoutSeconds,
      createdAt: Date.now(),
      expired: false,
      messageId: (message as any).id ?? null,
      detail: { question: data.question, options },
      targets: resolved.map(r => ({
        targetId: r.id,
        targetName: r.name,
        allowedResponders: [r.id], // only the target user, or a GM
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
      question: data.question,
      options,
      visibility,
      timeoutSeconds,
      users: resolved,
      failed
    };
  }
});

router.addHandledRoute({
  actionType: "player-prompt-status",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received player-prompt-status request for: ${data.promptId}`);

    const entry = cardTracker.get(data.promptId);
    if (!entry || entry.kind !== "prompt") {
      throw new Error(`Prompt not found: ${data.promptId} (prompts are tracked in-memory on the connected GM client)`);
    }

    // A non-GM sees gm-only progress but not the answers or the responders.
    const redact = !!user && !user.isGM && entry.visibility === "gm-only";

    return { ...serializeCardStatus(entry, redact) };
  }
});

// Runs on every client: the clicker posts a flagged answer, and the GM client
// records it because only the GM holds the tracker.

/** Delegated from document.body. */
export async function onPlayerPromptClick(button: any): Promise<void> {
  const container = button?.closest?.(".rest-api-player-prompt");
  const { promptId, answer, freetext } = button?.dataset || {};
  if (!promptId) return;

  const targets = (container?.dataset?.targets || "").split(",").filter((s: string) => s.length > 0);
  const isTarget = targets.length === 0 || targets.includes(game.user?.id);
  if (!game.user?.isGM && !isTarget) {
    ui.notifications?.warn("The GM did not send this prompt to you");
    return;
  }

  let finalAnswer = answer as string | undefined;
  if (freetext) {
    const input = container?.querySelector?.(".rest-api-player-prompt-input");
    finalAnswer = (input?.value ?? "").trim();
    if (!finalAnswer) {
      ui.notifications?.warn("Type an answer first");
      return;
    }
  }
  if (finalAnswer === undefined) return;

  try {
    // Any player can post a flag, thus only a GM-authored card counts.
    const messageId = container?.closest?.("[data-message-id]")?.dataset?.messageId;
    const flag = gmAuthoredCardFlag(messageId, "playerPrompt");
    if (!flag || flag.id !== promptId) {
      ui.notifications?.warn("This prompt is no longer available");
      return;
    }
    const visibility = flag.visibility ?? "public";

    // A GM who is not a target answers for the one target. With several
    // targets, the GM cannot tell which player the answer is for.
    const cardTargets: string[] = Array.isArray(flag.targetIds) ? flag.targetIds : targets;
    let answerUserId = game.user?.id ?? null;
    let answerUserName = game.user?.name ?? null;
    if (game.user?.isGM && cardTargets.length > 0 && !cardTargets.includes(game.user.id)) {
      if (cardTargets.length > 1) {
        ui.notifications?.warn("A GM cannot answer a prompt for several players");
        return;
      }
      answerUserId = cardTargets[0];
      answerUserName = (game.users?.get(answerUserId) as any)?.name ?? null;
    }
    const answeredFor = answerUserId !== game.user?.id
      ? ` (for ${escapeHtml(answerUserName ?? answerUserId ?? "")})`
      : "";

    container?.querySelectorAll?.(".rest-api-player-prompt-button")
      .forEach((b: any) => { b.disabled = true; });

    const messageData: any = {
      content: `<div class="rest-api-player-prompt-answer"><em>${escapeHtml(game.user?.name ?? "")}</em>${answeredFor}: ${escapeHtml(finalAnswer)}</div>`,
      speaker: { alias: game.user?.name ?? "Player" },
      flags: {
        [moduleId]: {
          playerPromptResponse: {
            promptId,
            userId: answerUserId,
            userName: answerUserName,
            answer: finalAnswer
          }
        }
      }
    };
    if (visibility === "gm-only") {
      messageData.whisper = (ChatMessage as any).getWhisperRecipients?.("GM")?.map((u: any) => u.id) ?? [];
    }

    await ChatMessage.create(messageData);
  } catch (err) {
    container?.querySelectorAll?.(".rest-api-player-prompt-button")
      .forEach((b: any) => { b.disabled = false; });
    ModuleLogger.error(`Player prompt answer failed:`, err);
    ui.notifications?.error(escapeHtml(`Prompt answer failed: ${(err as Error).message}`));
  }
}

/**
 * A GM can answer for a target, so the answered target stays `reply.userId`. The
 * responder name comes from the server-stamped author, which recordCardResponse
 * also checks against the target.
 */
function recordPlayerPromptResponse(reply: any, message: any, author: User): void {
  // A target can post the reply flag by hand, thus the answer is not trusted.
  if (typeof reply.answer !== "string") return;
  const options = cardTracker.get(reply.promptId)?.detail?.options;
  if (Array.isArray(options) && !options.includes(reply.answer)) return;
  const answer = reply.answer.slice(0, MAX_ANSWER_LENGTH);

  const respondedAt = message?.timestamp ?? Date.now();
  const entry = recordCardResponse(reply.promptId, "prompt", reply.userId, {
    authorId: author?.id ?? null,
    respondedBy: author?.name ?? author?.id ?? null,
    respondedAt,
    value: answer
  });
  if (!entry) return;

  const responded = entry.targets.filter(t => t.responded).length;
  const target = entry.targets.find(t => t.targetId === reply.userId);
  // Goes out on the "hooks" SSE channel (see FORWARDED_HOOKS), so subscribers do
  // not have to poll player-prompt-status.
  Hooks.callAll("prompt-response", {
    promptId: entry.id,
    userId: reply.userId ?? null,
    // The name in the reply flag is text that the author wrote.
    userName: target?.targetName ?? null,
    answer,
    respondedById: target?.respondedById ?? null,
    respondedAt,
    complete: responded === entry.targets.length
  });
}

registerInteractiveCard({
  kind: "prompt",
  buttonSelector: ".rest-api-player-prompt-button",
  onClick: onPlayerPromptClick,
  replyFlag: "playerPromptResponse",
  onReply: recordPlayerPromptResponse,
});
