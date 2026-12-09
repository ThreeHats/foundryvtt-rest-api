/**
 * On-demand event hooks. The relay sends "event-subscription-update" when a
 * channel's external subscriber count crosses 0. A Foundry hook thus stays
 * registered only while someone listens.
 */

import { moduleId, recentRolls, MAX_ROLLS_STORED } from "../constants";
import { FoundryRestApi } from "../types";
import { ModuleLogger } from "../utils/logger";
import { combatantHp, combatantOwnerIds, playerOwnsCombatant } from "../utils/permissions";
import { d20Flags, rollVisibility } from "../utils/rollVisibility";

const activeEventChannels = new Set<string>();
const eventHookHandles = new Map<string, Array<{ name: string; id: number }>>();
let chatMsgHookHandle: number | null = null; // shared by chat-events + roll-events

function getConnectedSocketManager(): any {
  const mod = game.modules.get(moduleId) as FoundryRestApi;
  if (mod.socketManager?.isConnected()) return mod.socketManager;
  return null;
}

function serializeHookArg(arg: any): any {
  if (arg === null || arg === undefined) return arg;
  if (typeof arg !== "object") return arg;
  try {
    if (typeof arg.toObject === "function") return arg.toObject();
    return JSON.parse(JSON.stringify(arg));
  } catch {
    return String(arg);
  }
}

/** The one chat message shape, for the chat routes and the chat events. */
export function serializeChatMessage(message: any): any {
  return {
    id: message.id,
    uuid: message.uuid,
    content: message.content,
    speaker: message.speaker,
    timestamp: message.timestamp,
    whisper: message.whisper || [],
    blind: message.blind === true,
    type: message.type,
    style: message.style ?? null,
    author: message.author
      ? { id: message.author.id, name: message.author.name }
      : null,
    flavor: message.flavor || "",
    isRoll: message.isRoll || false,
    rolls:
      message.rolls?.map((r: any) => ({
        formula: r.formula,
        total: r.total,
        ...d20Flags(r),
        dice:
          r.dice?.map((d: any) => ({
            faces: d.faces,
            results:
              d.results?.map((res: any) => ({
                result: res.result,
                active: res.active,
              })) || [],
          })) || [],
      })) || [],
    flags: message.flags || {},
  };
}

function sendActorEvent(actor: any, eventType: string, extra: any = {}): void {
  if (!actor || actor.documentName !== "Actor") return;
  const sm = getConnectedSocketManager();
  if (!sm) return;
  sm.send({ type: "actor-event", data: { actorUuid: actor.uuid, eventType, ...extra } });
}

function sendSceneEvent(scene: any, eventType: string, extra: any = {}): void {
  if (!scene) return;
  const sm = getConnectedSocketManager();
  if (!sm) return;
  const sceneId = typeof scene === "string" ? scene : scene.id || scene._id;
  sm.send({ type: "scene-event", data: { sceneId, eventType, ...extra } });
}

const FORWARDED_HOOKS = [
  "createActor", "updateActor", "deleteActor",
  "createItem", "updateItem", "deleteItem",
  "createToken", "updateToken", "deleteToken",
  "createCombat", "updateCombat", "deleteCombat",
  "createCombatant", "updateCombatant", "deleteCombatant",
  "createScene", "updateScene", "deleteScene",
  "createActiveEffect", "updateActiveEffect", "deleteActiveEffect",
  "createPlaylist", "updatePlaylist", "deletePlaylist",
  "createPlaylistSound", "updatePlaylistSound", "deletePlaylistSound",
  "combatStart", "combatTurn", "combatRound",
  "updateWorldTime", "pauseGame",
  "canvasReady",
  // Not a core hook. This module emits it when a player answers a prompt.
  "prompt-response",
];

/** Replaces the entry with the same id, else adds the entry at the front. */
export function recordRecentRoll(entry: any): void {
  const existingIndex = recentRolls.findIndex((roll) => roll.id === entry.id);
  if (existingIndex !== -1) {
    recentRolls[existingIndex] = entry;
    return;
  }
  recentRolls.unshift(entry);
  if (recentRolls.length > MAX_ROLLS_STORED)
    recentRolls.length = MAX_ROLLS_STORED;
}

function ensureChatMsgHook(): void {
  if (chatMsgHookHandle !== null) return;
  chatMsgHookHandle = Hooks.on("createChatMessage", (message: any) => {
    if (
      activeEventChannels.has("roll-events") &&
      message.isRoll &&
      message.rolls?.length > 0
    ) {
      ModuleLogger.info(
        `Detected dice roll from ${message.author?.name || "unknown"}`
      );
      const rollId = message.id;
      const rollData = {
        id: rollId,
        messageId: message.id,
        user: { id: message.author?.id, name: message.author?.name },
        ...rollVisibility(message),
        speaker: message.speaker,
        flavor: message.flavor || "",
        rollTotal: message.rolls[0].total,
        formula: message.rolls[0].formula,
        ...d20Flags(message.rolls[0]),
        dice: message.rolls[0].dice?.map((d: any) => ({
          faces: d.faces,
          results: d.results.map((r: any) => ({
            result: r.result,
            active: r.active,
          })),
        })),
        timestamp: Date.now(),
      };
      recordRecentRoll(rollData);
      const sm = getConnectedSocketManager();
      if (sm) sm.send({ type: "roll-data", data: rollData });
    }

    if (activeEventChannels.has("chat-events")) {
      const sm = getConnectedSocketManager();
      if (sm)
        sm.send({
          type: "chat-event",
          data: {
            eventType: "create",
            data: serializeChatMessage(message),
          },
        });
    }
  });
}

export function enableEventChannel(channel: string): void {
  if (activeEventChannels.has(channel)) return;
  activeEventChannels.add(channel);

  const pairs: Array<{ name: string; id: number }> = [];
  const reg = (hookName: string, fn: (...args: any[]) => void) => {
    pairs.push({ name: hookName, id: Hooks.on(hookName, fn) });
  };

  switch (channel) {
    case "chat-events":
      ensureChatMsgHook();
      reg("deleteChatMessage", (message: any) => {
        const sm = getConnectedSocketManager();
        if (sm)
          sm.send({
            type: "chat-event",
            data: {
              eventType: "delete",
              // The relay filters a bound subscriber on these three fields.
              data: {
                id: message.id,
                whisper: message.whisper || [],
                blind: message.blind === true,
                author: message.author ? { id: message.author.id } : null,
              },
            },
          });
      });
      reg("updateChatMessage", (message: any) => {
        const sm = getConnectedSocketManager();
        if (sm)
          sm.send({
            type: "chat-event",
            data: {
              eventType: "update",
              data: serializeChatMessage(message),
            },
          });
      });
      break;

    case "roll-events":
      ensureChatMsgHook();
      // Rolls are emitted from the shared createChatMessage hook.
      break;

    case "hooks":
      for (const hookName of FORWARDED_HOOKS) {
        reg(hookName, (...args: any[]) => {
          const sm = getConnectedSocketManager();
          if (sm)
            sm.send({
              type: "hook-event",
              data: { hook: hookName, args: args.map(serializeHookArg) },
            });
        });
      }
      break;

    case "combat-events":
      // hidden and owners are the fields the relay filters on. With no
      // combatantVisibility, the relay drops the event for a user-bound key.
      const mapCombatant = (c: any) => ({
        id: c.id,
        name: c.name,
        initiative: c.initiative,
        // isDefeated also reads the dead status, as the encounters route does.
        defeated: c.isDefeated ?? c.defeated,
        uuid: c.uuid,
        actorUuid: c.actor?.uuid ?? null,
        tokenUuid: c.token?.uuid ?? null,
        hidden: c.hidden === true,
        owners: combatantOwnerIds(c),
        // The GM view. A consumer that posts in public shows the HP of a player
        // character only, so playerOwned goes with it.
        hp: combatantHp(c, null),
        playerOwned: playerOwnsCombatant(c),
      });
      // combat.turns is initiative order. combat.combatants is creation order.
      const mapTurns = (combat: any) =>
        combat.turns?.map(mapCombatant) || [];

      reg("combatStart", (combat: any) => {
        const sm = getConnectedSocketManager();
        if (!sm) return;
        sm.send({
          type: "combat-event",
          data: {
            eventType: "start",
            combatantVisibility: true,
            encounterId: combat.id,
            round: combat.round,
            turn: combat.turn,
            started: combat.started,
            combatants: mapTurns(combat),
          },
        });
      });
      // v13 combatTurn only fires at a round boundary, so use updateCombat.
      reg("updateCombat", (combat: any, changed: any) => {
        const sm = getConnectedSocketManager();
        if (!sm) return;
        // Ignore non-turn updates (initiative, HP, ...).
        if (!("turn" in changed) && !("round" in changed)) return;
        // "Begin Combat" is reported by combatStart instead.
        if ("started" in changed) return;
        sm.send({
          type: "combat-event",
          data: {
            eventType: "turn",
            combatantVisibility: true,
            encounterId: combat.id,
            round: combat.round,
            turn: combat.turn,
            started: combat.started,
            combatants: mapTurns(combat),
          },
        });
      });
      reg("createCombatant", (combatant: any) => {
        const sm = getConnectedSocketManager();
        if (!sm || !combatant.combat) return;
        sm.send({
          type: "combat-event",
          data: {
            eventType: "combatant-add",
            combatantVisibility: true,
            encounterId: combatant.combat.id,
            combatant: mapCombatant(combatant),
          },
        });
      });
      reg("deleteCombatant", (combatant: any) => {
        const sm = getConnectedSocketManager();
        if (!sm || !combatant.combat) return;
        sm.send({
          type: "combat-event",
          data: {
            eventType: "combatant-remove",
            combatantVisibility: true,
            encounterId: combatant.combat.id,
            combatant: mapCombatant(combatant),
          },
        });
      });
      reg("deleteCombat", (combat: any) => {
        const sm = getConnectedSocketManager();
        if (!sm) return;
        sm.send({
          type: "combat-event",
          data: {
            eventType: "end",
            combatantVisibility: true,
            encounterId: combat.id,
            round: combat.round,
          },
        });
      });
      break;

    case "actor-events":
      reg("updateActor", (actor: any, changes: any) => {
        sendActorEvent(actor, "update", { changes: serializeHookArg(changes) });
      });
      reg("createActiveEffect", (effect: any) => {
        if (effect.parent?.documentName === "Actor")
          sendActorEvent(effect.parent, "effect-add", {
            effect: effect.toObject(),
          });
      });
      reg("deleteActiveEffect", (effect: any) => {
        if (effect.parent?.documentName === "Actor")
          sendActorEvent(effect.parent, "effect-remove", {
            effectId: effect.id,
            effectName: effect.name,
          });
      });
      reg("createItem", (item: any) => {
        if (item.parent?.documentName === "Actor")
          sendActorEvent(item.parent, "item-add", { item: item.toObject() });
      });
      reg("deleteItem", (item: any) => {
        if (item.parent?.documentName === "Actor")
          sendActorEvent(item.parent, "item-remove", {
            itemId: item.id,
            itemName: item.name,
          });
      });
      reg("updateItem", (item: any, changes: any) => {
        if (item.parent?.documentName === "Actor")
          sendActorEvent(item.parent, "item-update", {
            itemId: item.id,
            itemName: item.name,
            changes: serializeHookArg(changes),
          });
      });
      break;

    case "scene-events":
      reg("createToken", (token: any) =>
        sendSceneEvent(token.parent, "token-create", {
          token: token.toObject(),
        })
      );
      reg("updateToken", (token: any, changes: any) =>
        sendSceneEvent(token.parent, "token-update", {
          tokenId: token.id,
          changes: serializeHookArg(changes),
        })
      );
      reg("deleteToken", (token: any) =>
        sendSceneEvent(token.parent, "token-delete", {
          tokenId: token.id,
          tokenName: token.name,
        })
      );
      reg("createAmbientLight", (light: any) =>
        sendSceneEvent(light.parent, "light-create", {
          light: light.toObject(),
        })
      );
      reg("updateAmbientLight", (light: any, changes: any) =>
        sendSceneEvent(light.parent, "light-update", {
          lightId: light.id,
          changes: serializeHookArg(changes),
        })
      );
      reg("deleteAmbientLight", (light: any) =>
        sendSceneEvent(light.parent, "light-delete", { lightId: light.id })
      );
      reg("createWall", (wall: any) =>
        sendSceneEvent(wall.parent, "wall-create", { wall: wall.toObject() })
      );
      reg("updateWall", (wall: any, changes: any) =>
        sendSceneEvent(wall.parent, "wall-update", {
          wallId: wall.id,
          changes: serializeHookArg(changes),
        })
      );
      reg("deleteWall", (wall: any) =>
        sendSceneEvent(wall.parent, "wall-delete", { wallId: wall.id })
      );
      // Foundry has no "activateScene" hook. Scene#activate sets active: true
      // with an update. Only the relay client sends, so the event goes once.
      reg("updateScene", (scene: any, changes: any) => {
        if (changes?.active === true)
          sendSceneEvent(scene, "scene-activate", { name: scene.name });
      });
      reg("createScene", (scene: any) => {
        if (scene?.active === true)
          sendSceneEvent(scene, "scene-activate", { name: scene.name });
      });
      break;

    default:
      ModuleLogger.warn(`enableEventChannel: unknown channel "${channel}"`);
      activeEventChannels.delete(channel);
      return;
  }

  if (pairs.length) eventHookHandles.set(channel, pairs);
  ModuleLogger.info(`Event channel enabled: ${channel}`);
}

export function disableEventChannel(channel: string): void {
  if (!activeEventChannels.has(channel)) return;
  activeEventChannels.delete(channel);

  // The shared hook goes away only once both of its channels are off.
  if (channel === "chat-events" || channel === "roll-events") {
    if (
      !activeEventChannels.has("chat-events") &&
      !activeEventChannels.has("roll-events")
    ) {
      if (chatMsgHookHandle !== null) {
        Hooks.off("createChatMessage", chatMsgHookHandle);
        chatMsgHookHandle = null;
      }
    }
  }

  const pairs = eventHookHandles.get(channel);
  if (pairs) {
    pairs.forEach(({ name, id }) => Hooks.off(name, id));
    eventHookHandles.delete(channel);
  }

  ModuleLogger.info(`Event channel disabled: ${channel}`);
}
