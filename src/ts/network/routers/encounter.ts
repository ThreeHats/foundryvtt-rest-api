import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { resolveRequestUser, assertGM, assertWritePermission, canUserSeeCombatant, combatantHp } from "../../utils/permissions";

export const router = new Router("encounterRouter");

router.addRoute({
  actionType: "encounters",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received request for encounters`);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "encounters-result");
      if (shouldReturn) return;

      const encounters = game.combats?.contents.map(combat => {
        // combat.turns is the initiative order. As in the combat event stream, a
        // hidden combatant goes to its owners only.
        const combatants: any[] = [];
        // The position of the active combatant in the list that the user gets.
        let userTurn: number | null = null;
        combat.turns.forEach((c: any, index: number) => {
          if (!canUserSeeCombatant(c, user)) return;
          if (index === combat.turn) userTurn = combatants.length;
          combatants.push({
            id: c.id,
            name: c.name,
            tokenUuid: c.token?.uuid,
            actorUuid: c.actor?.uuid,
            img: c.img,
            initiative: c.initiative,
            hidden: c.hidden,
            defeated: c.isDefeated,
            hp: combatantHp(c, user)
          });
        });
        const active: any = combat.combatant;
        const activeVisible = !!active && canUserSeeCombatant(active, user);

        return {
          id: combat.id,
          name: combat.name,
          round: combat.round,
          // The full index tells a user how many hidden combatants come first.
          turn: user ? userTurn : combat.turn,
          current: combat.id === game.combat?.id,
          currentCombatantId: activeVisible ? active.id : null,
          combatants
        };
      }) || [];

      socketManager?.send({
        type: "encounters-result",
        requestId: data.requestId,
        encounters
      });
    } catch (error) {
      ModuleLogger.error(`Error getting encounters list:`, error);
      socketManager?.send({
        type: "encounters-result",
        requestId: data.requestId,
        error: (error as Error).message,
        encounters: []
      });
    }
  }
});

router.addRoute({
  actionType: "start-encounter",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received request to start encounter: ${data.name || "New Encounter"}`);

    let combat: any = null;
    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "start-encounter-result");
      if (shouldReturn) return;

      if (user) {
        assertGM(user, "start encounters");
      }

      combat = await Combat.create({ name: data.name || "New Encounter" });
      const failed: { uuid: string; reason: string }[] = [];

      if (combat) {
        if (data.tokenUuids && data.tokenUuids.length > 0) {
          const tokensData = [];

          for (const uuid of data.tokenUuids) {
            try {
              const token: any = await fromUuid(uuid);
              if (!token) {
                failed.push({ uuid, reason: "Entity not found" });
              } else if (token.documentName !== "Token" || !token.parent?.id) {
                failed.push({ uuid, reason: "Entity must be a Token" });
              } else {
                tokensData.push({
                  tokenId: token.id ?? '',
                  sceneId: token.parent.id
                });
              }
            } catch (err) {
              ModuleLogger.warn(`Failed to add token ${uuid} to combat:`, err);
              failed.push({ uuid, reason: (err as Error).message });
            }
          }

          if (tokensData.length > 0) {
            await combat.createEmbeddedDocuments("Combatant", tokensData);
          }
        }

        let addedTokenIds = new Set();

        if (data.startWithPlayers) {
          const currentScene = game.scenes?.viewed;

          if (currentScene) {
            const playerTokens = currentScene.tokens?.filter(token => !!token.actor && token.actor.hasPlayerOwner) ?? [];

            const tokenData = playerTokens.map(token => {
              addedTokenIds.add(token.id);
              return {
                tokenId: token.id,
                sceneId: currentScene.id
              };
            });

            if (tokenData.length > 0) {
              await combat.createEmbeddedDocuments("Combatant", tokenData);
            }
          }
        }

        if (data.startWithSelected) {
          const selectedTokens = canvas?.tokens?.controlled
            .filter(token => !addedTokenIds.has(token.id))
            .map(token => ({
              tokenId: token.id,
              sceneId: token.scene.id
            })) ?? [];

          if (selectedTokens.length > 0) {
            await combat.createEmbeddedDocuments("Combatant", selectedTokens);
          }
        }

        if (data.rollNPC) {
          await combat.rollNPC();
        }

        if (data.rollAll) {
          await combat.rollAll();
        }

        // Start after the combatants and the rolls. startCombat sets turn 0, the
        // top of the initiative order, and the combatStart hook (the "start"
        // event) then carries the combatants.
        await combat.startCombat();
        await combat.activate();

        socketManager?.send({
          type: "start-encounter-result",
          requestId: data.requestId,
          encounterId: combat.id,
          encounter: {
            id: combat.id,
            name: combat.name,
            round: combat.round,
            turn: combat.turn,
            currentCombatantId: combat.combatant?.id ?? null,
            combatants: combat.turns.map((c: any) => ({
              id: c.id,
              name: c.name,
              tokenUuid: c.token?.uuid,
              actorUuid: c.actor?.uuid,
              img: c.img,
              initiative: c.initiative,
              hidden: c.hidden,
              defeated: c.isDefeated,
              hp: combatantHp(c, user)
            }))
          },
          failed
        });
      } else {
        throw new Error("Could not create the encounter");
      }
    } catch (error) {
      ModuleLogger.error(`Error starting encounter:`, error);
      // A failed call must not leave an encounter in the world.
      try {
        await combat?.delete?.();
      } catch (err) {
        ModuleLogger.warn(`Could not delete the encounter of a failed start:`, err);
      }
      socketManager?.send({
        type: "start-encounter-result",
        requestId: data.requestId,
        error: (error as Error).message
      });
    }
  }
});

router.addRoute({
  actionType: "next-turn",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received request for next turn in encounter: ${data.encounterId || 'active'}`);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "next-turn-result");
      if (shouldReturn) return;

      if (user) {
        assertGM(user, "advance encounter turns");
      }

      const combat = data.encounterId ? game.combats?.get(data.encounterId) : game.combat;

      if (!combat) {
        throw new Error(data.encounterId ? `Encounter with ID ${data.encounterId} not found` : "No active encounter");
      }

      await combat.nextTurn();

      socketManager?.send({
        type: "next-turn-result",
        requestId: data.requestId,
        encounterId: combat.id,
        action: "nextTurn",
        currentTurn: combat.turn,
        currentRound: combat.round,
        actorTurn: combat.combatant?.actor?.uuid,
        tokenTurn: combat.combatant?.token?.uuid,
        encounter: {
          id: combat.id,
          name: combat.name,
          round: combat.round,
          turn: combat.turn
        }
      });
    } catch (error) {
      ModuleLogger.error(`Error advancing to next turn:`, error);
      socketManager?.send({
        type: "next-turn-result",
        requestId: data.requestId,
        error: (error as Error).message
      });
    }
  }
});

router.addRoute({
  actionType: "next-round",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received request for next round in encounter: ${data.encounterId || 'active'}`);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "next-round-result");
      if (shouldReturn) return;

      if (user) {
        assertGM(user, "advance encounter rounds");
      }

      const combat = data.encounterId ? game.combats?.get(data.encounterId) : game.combat;

      if (!combat) {
        throw new Error(data.encounterId ? `Encounter with ID ${data.encounterId} not found` : "No active encounter");
      }

      await combat.nextRound();

      socketManager?.send({
        type: "next-round-result",
        requestId: data.requestId,
        encounterId: combat.id,
        action: "nextRound",
        currentTurn: combat.turn,
        currentRound: combat.round,
        actorTurn: combat.combatant?.actor?.uuid,
        tokenTurn: combat.combatant?.token?.uuid,
        encounter: {
          id: combat.id,
          name: combat.name,
          round: combat.round,
          turn: combat.turn
        }
      });
    } catch (error) {
      ModuleLogger.error(`Error advancing to next round:`, error);
      socketManager?.send({
        type: "next-round-result",
        requestId: data.requestId,
        error: (error as Error).message
      });
    }
  }
});

router.addRoute({
  actionType: "last-turn",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received request for previous turn in encounter: ${data.encounterId || 'active'}`);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "last-turn-result");
      if (shouldReturn) return;

      if (user) {
        assertGM(user, "revert encounter turns");
      }

      const combat = data.encounterId ? game.combats?.get(data.encounterId) : game.combat;

      if (!combat) {
        throw new Error(data.encounterId ? `Encounter with ID ${data.encounterId} not found` : "No active encounter");
      }

      await combat.previousTurn();

      socketManager?.send({
        type: "last-turn-result",
        requestId: data.requestId,
        encounterId: combat.id,
        action: "previousTurn",
        currentTurn: combat.turn,
        currentRound: combat.round,
        actorTurn: combat.combatant?.actor?.uuid,
        tokenTurn: combat.combatant?.token?.uuid,
        encounter: {
          id: combat.id,
          name: combat.name,
          round: combat.round,
          turn: combat.turn
        }
      });
    } catch (error) {
      ModuleLogger.error(`Error going back to previous turn:`, error);
      socketManager?.send({
        type: "last-turn-result",
        requestId: data.requestId,
        error: (error as Error).message
      });
    }
  }
});

router.addRoute({
  actionType: "last-round",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received request for previous round in encounter: ${data.encounterId || 'active'}`);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "last-round-result");
      if (shouldReturn) return;

      if (user) {
        assertGM(user, "revert encounter rounds");
      }

      const combat = data.encounterId ? game.combats?.get(data.encounterId) : game.combat;

      if (!combat) {
        throw new Error(data.encounterId ? `Encounter with ID ${data.encounterId} not found` : "No active encounter");
      }

      await combat.previousRound();

      socketManager?.send({
        type: "last-round-result",
        requestId: data.requestId,
        encounterId: combat.id,
        action: "previousRound",
        currentTurn: combat.turn,
        currentRound: combat.round,
        actorTurn: combat.combatant?.actor?.uuid,
        tokenTurn: combat.combatant?.token?.uuid,
        encounter: {
          id: combat.id,
          name: combat.name,
          round: combat.round,
          turn: combat.turn
        }
      });
    } catch (error) {
      ModuleLogger.error(`Error going back to previous round:`, error);
      socketManager?.send({
        type: "last-round-result",
        requestId: data.requestId,
        error: (error as Error).message
      });
    }
  }
});

router.addRoute({
  actionType: "end-encounter",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received request to end encounter: ${data.encounterId}`);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "end-encounter-result");
      if (shouldReturn) return;

      if (user) {
        assertGM(user, "end encounters");
      }

      let encounterId = data.encounterId;
      if (!encounterId) {
        encounterId = game.combat?.id;
      }

      const combat = game.combats?.get(encounterId);

      if (!combat) {
        throw new Error(data.encounterId ? `Encounter with ID ${data.encounterId} not found` : "No active encounter");
      }

      await combat.delete();

      socketManager?.send({
        type: "end-encounter-result",
        requestId: data.requestId,
        encounterId: encounterId,
        message: "Encounter ended"
      });
    } catch (error) {
      ModuleLogger.error(`Error ending encounter:`, error);
      socketManager?.send({
        type: "end-encounter-result",
        requestId: data.requestId,
        error: (error as Error).message
      });
    }
  }
});

router.addRoute({
  actionType: "add-to-encounter",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received add-to-encounter request for encounter: ${data.encounterId}`);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "add-to-encounter-result");
      if (shouldReturn) return;

      const combat = data.encounterId ? game.combats?.get(data.encounterId) : game.combat;

      if (!combat) {
        throw new Error(data.encounterId ? `Encounter with ID ${data.encounterId} not found` : "No active encounter");
      }

      const addedEntities: string[] = [];
      const failedEntities = [];
      const addedCombatantIds: string[] = [];
      const addCombatant = async (combatantData: any) => {
        const created: any[] = await combat.createEmbeddedDocuments("Combatant", [combatantData]) ?? [];
        for (const c of created) {
          if (c?.id) addedCombatantIds.push(c.id);
        }
      };

      if (data.uuids && Array.isArray(data.uuids)) {
        for (const uuid of data.uuids) {
          try {
            const entity = await fromUuid(uuid);

            if (!entity) {
              failedEntities.push({ uuid, reason: "Entity not found" });
              continue;
            }

            if (user) {
              assertWritePermission(entity, user, "add to encounter");
            }

            if (entity.documentName === "Token") {
              const token = entity;
              const combatantData = {
                tokenId: token.id,
                sceneId: token.parent?.id
              };

              await addCombatant(combatantData);
              addedEntities.push(uuid);
            } else if (entity.documentName === "Actor") {
              const scene = game.scenes?.viewed;
              if (scene) {
                const tokenForActor = scene.tokens?.find(t => t.actor?.id === entity.id);
                if (tokenForActor) {
                  const combatantData = {
                    tokenId: tokenForActor.id,
                    sceneId: scene.id
                  };

                  await addCombatant(combatantData);
                  addedEntities.push(uuid);
                } else {
                  failedEntities.push({ uuid, reason: "No token found for this actor in the current scene" });
                }
              } else {
                failedEntities.push({ uuid, reason: "No active scene" });
              }
            } else {
              failedEntities.push({ uuid, reason: "Entity must be a Token or Actor" });
            }
          } catch (err) {
            failedEntities.push({ uuid, reason: (err as Error).message });
          }
        }
      }

      if (data.selected === true) {
        const selectedTokens = canvas?.tokens?.controlled || [];

        for (const token of selectedTokens) {
          try {
            if (user) {
              assertWritePermission(token.document, user, "add to encounter");
            }

            if (!combat.combatants.find(c =>
              (c as any).tokenId === token.id && ((c as any).sceneId ?? c.combat?.scene?.id) === token.scene.id
            )) {
              const combatantData = {
                tokenId: token.id,
                sceneId: token.scene.id
              };

              await addCombatant(combatantData);
              addedEntities.push(token.document.uuid);
            }
          } catch (err) {
            failedEntities.push({ uuid: token.document.uuid, reason: (err as Error).message });
          }
        }
      }

      // An error reply here would hide the combatants that are now in the encounter.
      let rollError: string | undefined;
      if (data.rollInitiative === true && addedEntities.length > 0) {
        try {
          if (user && !user.isGM) {
            // In Foundry a player rolls only for a combatant that the player owns.
            if (addedCombatantIds.length > 0) await combat.rollInitiative(addedCombatantIds);
          } else {
            await combat.rollAll();
          }
        } catch (err) {
          ModuleLogger.error(`Error rolling initiative after add-to-encounter:`, err);
          rollError = (err as Error)?.message || "The initiative roll failed";
        }
      }

      socketManager?.send({
        type: "add-to-encounter-result",
        requestId: data.requestId,
        encounterId: combat.id,
        added: addedEntities,
        failed: failedEntities,
        ...(rollError !== undefined ? { rollError } : {})
      });
    } catch (error) {
      ModuleLogger.error(`Error adding to encounter:`, error);
      socketManager?.send({
        type: "add-to-encounter-result",
        requestId: data.requestId,
        error: (error as Error).message
      });
    }
  }
});

router.addRoute({
  actionType: "update-initiative",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received update-initiative request for combatant: ${data.combatantId}`);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "update-initiative-result");
      if (shouldReturn) return;

      const combat = data.encounterId ? game.combats?.get(data.encounterId) : game.combat;
      if (!combat) {
        throw new Error(data.encounterId ? `Encounter with ID ${data.encounterId} not found` : "No active encounter");
      }

      const combatant = combat.combatants.get(data.combatantId);
      // A hidden combatant reads as absent, so the reply does not confirm it.
      if (!combatant || !canUserSeeCombatant(combatant, user)) {
        throw new Error(`Combatant with ID ${data.combatantId} not found in encounter ${combat.id}`);
      }

      // Number() reads "", true and [] as a number, thus test the type first.
      const raw = data.initiative;
      const numeric = typeof raw === "number" || (typeof raw === "string" && raw.trim() !== "");
      const initiative = Number(raw);
      if (!numeric || !Number.isFinite(initiative)) {
        throw new Error("'initiative' must be a number");
      }

      if (user) {
        assertWritePermission(combatant.actor ?? combatant, user, "update initiative for");
      }

      await combatant.update({ initiative });

      socketManager?.send({
        type: "update-initiative-result",
        requestId: data.requestId,
        encounterId: combat.id,
        combatant: {
          id: combatant.id,
          name: combatant.name,
          initiative: combatant.initiative
        }
      });
    } catch (error) {
      ModuleLogger.error(`Error updating initiative:`, error);
      socketManager?.send({
        type: "update-initiative-result",
        requestId: data.requestId,
        error: (error as Error).message
      });
    }
  }
});

router.addRoute({
  actionType: "reroll-initiative",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received reroll-initiative request for combatant: ${data.combatantId}`);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "reroll-initiative-result");
      if (shouldReturn) return;

      const combat = data.encounterId ? game.combats?.get(data.encounterId) : game.combat;
      if (!combat) {
        throw new Error(data.encounterId ? `Encounter with ID ${data.encounterId} not found` : "No active encounter");
      }

      const combatant = combat.combatants.get(data.combatantId);
      // A hidden combatant reads as absent, so the reply does not confirm it.
      if (!combatant || !canUserSeeCombatant(combatant, user)) {
        throw new Error(`Combatant with ID ${data.combatantId} not found in encounter ${combat.id}`);
      }

      if (user) {
        assertWritePermission(combatant.actor ?? combatant, user, "reroll initiative for");
      }

      await combat.rollInitiative([data.combatantId]);

      const updated = combat.combatants.get(data.combatantId);

      socketManager?.send({
        type: "reroll-initiative-result",
        requestId: data.requestId,
        encounterId: combat.id,
        combatant: {
          id: updated?.id ?? data.combatantId,
          name: updated?.name,
          initiative: updated?.initiative ?? null
        }
      });
    } catch (error) {
      ModuleLogger.error(`Error rerolling initiative:`, error);
      socketManager?.send({
        type: "reroll-initiative-result",
        requestId: data.requestId,
        error: (error as Error).message
      });
    }
  }
});

router.addRoute({
  actionType: "remove-from-encounter",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received remove-from-encounter request for encounter: ${data.encounterId}`);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "remove-from-encounter-result");
      if (shouldReturn) return;

      const combat = data.encounterId ? game.combats?.get(data.encounterId) : game.combat;

      if (!combat) {
        throw new Error(data.encounterId ? `Encounter with ID ${data.encounterId} not found` : "No active encounter");
      }

      const removedEntities = [];
      const failedEntities = [];
      const combatantIdsToRemove = [];

      if (data.uuids && Array.isArray(data.uuids)) {
        for (const uuid of data.uuids) {
          try {
            const entity = await fromUuid(uuid);

            if (!entity) {
              failedEntities.push({ uuid, reason: "Entity not found" });
              continue;
            }

            if (user) {
              assertWritePermission(entity, user, "remove from encounter");
            }

            let foundCombatant = false;

            if (entity.documentName === "Token") {
              const combatant = combat.combatants.find(c =>
                (c as any).tokenId === entity.id && ((c as any).sceneId ?? c.combat?.scene?.id) === entity.parent?.id
              );

              if (combatant) {
                combatantIdsToRemove.push(combatant.id);
                foundCombatant = true;
              }
            } else if (entity.documentName === "Actor") {
              const combatants = combat.combatants.filter(c => c.actor?.id === entity.id);

              if (combatants.length > 0) {
                combatantIdsToRemove.push(...combatants.map(c => c.id));
                foundCombatant = true;
              }
            }

            if (foundCombatant) {
              removedEntities.push(uuid);
            } else {
              failedEntities.push({ uuid, reason: "No combatant found for this entity" });
            }
          } catch (err) {
            failedEntities.push({ uuid, reason: (err as Error).message });
          }
        }
      }

      if (data.selected === true) {
        const selectedTokens = canvas?.tokens?.controlled || [];

        for (const token of selectedTokens) {
          if (user) {
            try {
              assertWritePermission(token.document, user, "remove from encounter");
            } catch (err) {
              failedEntities.push({ uuid: token.document.uuid, reason: (err as Error).message });
              continue;
            }
          }

          const combatant = combat.combatants.find(c =>
            (c as any).tokenId === token.id && ((c as any).sceneId ?? c.combat?.scene?.id) === token.scene.id
          );

          if (combatant) {
            combatantIdsToRemove.push(combatant.id);
            removedEntities.push(token.document.uuid);
          }
        }
      }

      if (combatantIdsToRemove.length > 0) {
        const validIds = combatantIdsToRemove.filter((id): id is string => id !== null);
        if (validIds.length > 0) {
          await combat.deleteEmbeddedDocuments("Combatant", validIds);
        }
      }

      socketManager?.send({
        type: "remove-from-encounter-result",
        requestId: data.requestId,
        encounterId: combat.id,
        removed: removedEntities,
        failed: failedEntities
      });
    } catch (error) {
      ModuleLogger.error(`Error removing from encounter:`, error);
      socketManager?.send({
        type: "remove-from-encounter-result",
        requestId: data.requestId,
        error: (error as Error).message
      });
    }
  }
});
