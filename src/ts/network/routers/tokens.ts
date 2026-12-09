import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { actorFromUuid } from "../../utils/actors";
import { assertGM, lacksScope } from "../../utils/permissions";
import { requireScene } from "../../utils/scenes";
import { findSceneToken } from "../../utils/sceneTokens";

export const router = new Router("tokensRouter");

const MAX_SPAWN_COUNT = 50;

// Spawns `count` tokens from an actor's prototype token, optionally into
// combat, so a caller never assembles a TokenDocument payload itself.
router.addHandledRoute({
  actionType: "spawn-token",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received spawn-token request for actor: ${data.actorUuid}`);

    if (user) assertGM(user, "spawn tokens");

    if (typeof data.actorUuid !== "string" || !data.actorUuid) {
      throw new Error("'actorUuid' is required");
    }
    const actor = await actorFromUuid(data.actorUuid);
    if (!actor) throw new Error(`Actor not found: ${data.actorUuid}`);

    const scene = requireScene(data);

    const gridSize = scene.grid?.size ?? (scene.grid as any)?.sizeX ?? 100;
    const hidden = data.hidden === true;

    let count = Number(data.count ?? 1);
    if (!Number.isFinite(count) || count < 1) count = 1;
    count = Math.min(Math.floor(count), MAX_SPAWN_COUNT);

    let baseX: number;
    let baseY: number;
    if (data.nearUuid) {
      const nearToken = await findSceneToken(scene, data.nearUuid);
      if (!nearToken) throw new Error(`nearUuid token not found on this scene: ${data.nearUuid}`);
      baseX = nearToken.x + gridSize;
      baseY = nearToken.y;
    } else if (typeof data.x === "number" && typeof data.y === "number") {
      baseX = data.x;
      baseY = data.y;
    } else {
      const d = scene.dimensions ?? {};
      baseX = (d.sceneX ?? 0) + (d.sceneWidth ?? scene.width ?? gridSize * 10) / 2;
      baseY = (d.sceneY ?? 0) + (d.sceneHeight ?? scene.height ?? gridSize * 10) / 2;
    }

    // Re-check the relay's encounter:manage gate: a batch request can reach the
    // module by a path that skips it. Runs before any token is made.
    if (data.addToCombat === true && lacksScope(data._scopes, "encounter:manage")) {
      throw new Error("encounter:manage scope is required to add spawned tokens to combat");
    }

    const tokenData: any[] = [];
    for (let i = 0; i < count; i++) {
      const tokenDoc = await actor.getTokenDocument({ x: baseX + i * gridSize, y: baseY, hidden });
      tokenData.push(tokenDoc.toObject());
    }

    const created = await scene.createEmbeddedDocuments("Token", tokenData);
    const tokenUuids = created.map((t: any) => t.uuid);

    let combatId: string | null = null;
    let combatError: string | undefined;
    if (data.addToCombat === true && created.length > 0) {
      // The tokens exist now. A combat failure must not hide them from the caller.
      try {
        // Reuse the active encounter only when it belongs to this scene:
        // Combat.create({}) leaves scene unset, and combatants then never appear.
        let combat: any = game.combat;
        if (!combat || (combat.scene?.id ?? combat.scene) !== scene.id) {
          combat = await Combat.create({ scene: scene.id } as any);
          await combat.activate();
        }
        combatId = combat.id;
        const combatantData = created.map((t: any) => ({ tokenId: t.id, sceneId: scene.id }));
        const combatants = await combat.createEmbeddedDocuments("Combatant", combatantData);
        if (data.rollInitiative === true && combatants.length > 0) {
          await combat.rollInitiative(combatants.map((c: any) => c.id));
        }
      } catch (error) {
        combatError = (error as Error).message;
        ModuleLogger.error(`spawn-token made the tokens, but the combat step failed:`, error);
      }
    }

    return {
      actorUuid: actor.uuid,
      sceneId: scene.id,
      count: created.length,
      tokenUuids,
      combatId,
      ...(combatError ? { combatError } : {})
    };
  }
});
