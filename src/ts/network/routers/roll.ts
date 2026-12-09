import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { recentRolls } from "../../constants";
import { resolveRequestUser, resolveUser, assertWritePermission } from "../../utils/permissions";
import { rollVisibility, RollVisibility, canUserSeeRoll, d20Flags } from "../../utils/rollVisibility";
import { getFoundryVersionMajor } from "../../utils/version";
import { recordRecentRoll } from "../eventChannels";

export const router = new Router("rollRouter");

/** The recent rolls that a player-bound request can see. A GM sees every roll. */
function visibleRolls(user: User | null): any[] {
  if (!user || user.isGM) return recentRolls.slice();
  return recentRolls.filter(roll => canUserSeeRoll(roll, user.id!));
}

router.addRoute({
  actionType: "rolls",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received request for roll data`);

    // Each user can read rolls. A named user only has to exist.
    const { user, shouldReturn } = resolveRequestUser(data, socketManager, "rolls-result");
    if (shouldReturn) return;

    const numeric = typeof data.limit === "number" || (typeof data.limit === "string" && data.limit.trim() !== "");
    const limit = numeric && Number.isInteger(Number(data.limit)) && Number(data.limit) > 0 ? Number(data.limit) : 20;

    socketManager?.send({
      type: "rolls-result",
      requestId: data.requestId,
      data: visibleRolls(user).slice(0, limit)
    });
  }
});

router.addRoute({
  actionType: "last-roll",
  handler: (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received request for last roll data`);

    const { user, shouldReturn } = resolveRequestUser(data, socketManager, "last-roll-result");
    if (shouldReturn) return;

    const rolls = visibleRolls(user);
    socketManager?.send({
      type: "last-roll-result",
      requestId: data.requestId,
      data: rolls.length > 0 ? rolls[0] : null
    });
  }
});

router.addRoute({
  actionType: "roll",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    try {
      // This user gates speaker impersonation and attributes the roll below.
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "roll-result");
      if (shouldReturn) return;

      const { formula, flavor, createChatMessage, speaker, whisper, requestId } = data;

      const whisperIds: string[] = [];
      for (const entry of whisper || []) {
        const target = resolveUser(String(entry));
        if (!target) {
          socketManager?.send({
            type: "roll-result",
            requestId,
            success: false,
            error: `Whisper target not found: ${entry}`
          });
          return;
        }
        if (!whisperIds.includes(target.id!)) whisperIds.push(target.id!);
      }
      const whispered = whisperIds.length > 0;

      let rollResult;
      let speakerData = {};

      let speakerEntity: any = null;
      if (speaker) {
        try {
          speakerEntity = await fromUuid(speaker);

          if (speakerEntity) {
            if (speakerEntity instanceof TokenDocument) {
              speakerData = {
                token: speakerEntity?.id,
                actor: speakerEntity?.actor?.id,
                scene: speakerEntity?.parent?.id,
                alias: speakerEntity?.name || speakerEntity?.actor?.name
              };
            } else if (speakerEntity instanceof Actor) {
              const activeScene = game.scenes?.active;
              const token = activeScene?.tokens?.filter(t => t.actor?.id === speakerEntity.id)?.[0];
              if (activeScene && token) {
                speakerData = {
                  token: token.id,
                  actor: speakerEntity.id,
                  scene: activeScene.id,
                  alias: token.name || speakerEntity.name
                };
              } else {
                speakerData = {
                  actor: speakerEntity.id,
                  alias: speakerEntity.name
                };
              }
            }
          }
        } catch (err) {
          ModuleLogger.warn(`Failed to process speaker: ${err}`);
        }
      }

      // The roll runs with GM rights on this client, so gate the claimed user
      // here (as chat-send does): a non-GM can only roll as a speaker it owns.
      if (user && !user.isGM && speakerEntity) {
        assertWritePermission(
          (speakerEntity instanceof TokenDocument && speakerEntity.actor) ? speakerEntity.actor : speakerEntity,
          user,
          "roll as"
        );
      }

      try {
        const roll = new Roll(formula);

        await roll.evaluate();

        let message: any = null;
        if (createChatMessage) {
          const messageData: any = {
            speaker: speakerData,
            flavor: flavor || ""
          };
          // Attribute to the requester, not the GM. `author` is the field from
          // v12 on. The `user` alias was a shim that v14 removed.
          if (user) messageData.author = user.id;

          // Foundry reads the mode from the options only. With no whisper, give
          // no mode: the default mode of this GM client decides.
          let modeOptions: any = {};
          if (whispered) {
            modeOptions = getFoundryVersionMajor() >= 14
              ? { messageMode: "gm" }
              : { rollMode: CONST.DICE_ROLL_MODES.PRIVATE };
          }
          const chatData: any = await roll.toMessage(messageData, { ...modeOptions, create: false });
          if (whispered) {
            // A gm mode replaces the whisper list with every GM on v12.
            chatData.whisper = whisperIds;
            chatData.blind = false;
          }
          message = await ChatMessage.create(chatData);
        }

        const visibility: RollVisibility = message
          ? rollVisibility(message)
          : { rollMode: whispered ? "gm" : "public", whisper: whisperIds, blind: false };

        rollResult = {
          id: message?.id ?? `manual_${Date.now()}_${Math.random().toString(36).substring(2, 15)}`,
          chatMessageCreated: !!message,
          ...visibility,
          roll: {
            formula: formula,
            total: roll.total,
            ...d20Flags(roll, true),
            dice: roll.dice.map(d => ({
              faces: d.faces,
              results: d.results.map(r => ({
                result: r.result,
                active: r.active
              }))
            })),
            timestamp: Date.now()
          }
        };
      } catch (err) {
        ModuleLogger.error(`Error rolling formula: ${err}`);
        socketManager?.send({
          type: "roll-result",
          requestId: requestId,
          success: false,
          error: `Failed to roll formula: ${(err as Error).message}`
        });
        return;
      }

      // Add to recentRolls so GET /rolls and GET /lastroll report this roll.
      const rollEntry = {
        id: rollResult.id,
        messageId: rollResult.chatMessageCreated ? rollResult.id : null,
        // Shape matches the createChatMessage hook. null marks a trusted call.
        user: user ? { id: user.id, name: user.name } : null,
        rollMode: rollResult.rollMode,
        whisper: rollResult.whisper,
        blind: rollResult.blind,
        speaker: speakerData || {},
        flavor: flavor || "",
        rollTotal: rollResult.roll.total,
        formula: rollResult.roll.formula,
        isCritical: rollResult.roll.isCritical,
        isFumble: rollResult.roll.isFumble,
        dice: rollResult.roll.dice,
        timestamp: rollResult.roll.timestamp,
      };
      // The hook can record this message first while roll-events is on.
      recordRecentRoll(rollEntry);

      socketManager?.send({
        type: "roll-result",
        requestId: requestId,
        success: true,
        data: rollResult
      });
    } catch (error) {
      ModuleLogger.error(`Error in roll handler: ${error}`);
      socketManager?.send({
        type: "roll-result",
        requestId: data.requestId,
        success: false,
        error: (error as Error).message || "The roll failed for an unknown reason"
      });
    }
  }
});
