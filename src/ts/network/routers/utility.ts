import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { resolveRequestUser, assertGM } from "../../utils/permissions";
import { escapeHtml } from "../../utils/html";
import { moduleNoticeFlags } from "../../utils/moduleNotify";
import { readPath } from "../../utils/values";
import { jsonSafeResult } from "../../utils/serialization";
import { moduleId, SETTINGS } from "../../constants";

export const router = new Router("utilityRouter");

router.addRoute({
  actionType: "execute-js",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received execute-js request:`, data);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "execute-js-result");
      if (shouldReturn) return;

      const allowExecuteJs = !!game.settings.get(moduleId, SETTINGS.ALLOW_EXECUTE_JS);
      if (!allowExecuteJs) {
        throw new Error("execute-js is disabled in the REST API module settings. A GM must enable it before the API can run JavaScript code.");
      }

      if (user) {
        const requiredRole = (game.settings.get(moduleId, SETTINGS.CODE_EXECUTION_PERMISSION) as number) ?? 4;
        if (user.role < requiredRole) {
          throw new Error(`User '${user.name}' does not have permission to execute code (requires role ${requiredRole} or higher)`);
        }
      }

      const { script, requestId } = data;

      if (!script || typeof script !== "string") {
        throw new Error("'script' is required and must be a string");
      }

      let result;
      try {
        result = await (async () => {
          return eval(`(async () => { ${script} })()`);
        })();
      } catch (executionError) {
        const errorMessage = executionError instanceof Error ? executionError.message : String(executionError);
        throw new Error(`Error executing script: ${errorMessage}`);
      }

      socketManager?.send({
        type: "execute-js-result",
        requestId,
        success: true,
        ...jsonSafeResult(result)
      });

      // Local GM whisper only. The relay sends Discord and email itself.
      try {
        if (!!game.settings.get(moduleId, SETTINGS.NOTIFY_ON_EXECUTE_JS)) {
          const snippet = String(script).slice(0, 100);
          const gmIds = (game.users?.filter((u: any) => u.isGM && u.active) ?? []).map((u: any) => u.id);
          await ChatMessage.create({
            whisper: gmIds,
            speaker: { alias: "REST API Module" } as any,
            content: `<b>⚠ REST API execute-js:</b> <code>${escapeHtml(snippet)}</code>${script.length > 100 ? "…" : ""}`,
            flags: moduleNoticeFlags("execute-js"),
          });
        }
      } catch (notifyErr) {
        ModuleLogger.warn(`Failed to post execute-js notification:`, notifyErr);
      }

    } catch (error) {
      ModuleLogger.error(`Error in execute-js handler:`, error);
      socketManager?.send({
        type: "execute-js-result",
        requestId: data.requestId,
        success: false,
        error: (error as Error).message
      });
    }
  }
});

router.addRoute({
  actionType: "players",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received players request`);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "players-result");
      if (shouldReturn) return;

      // The player list carries user ids, so a non-GM gets nothing.
      if (user && !user.isGM) {
        socketManager?.send({
          type: "players-result",
          requestId: data.requestId,
          users: []
        });
        return;
      }

      const users = game.users?.contents.map(u => ({
        id: u.id,
        name: u.name,
        role: u.role,
        isGM: u.isGM,
        active: u.active,
        color: (u as any).color || null,
        avatar: (u as any).avatar || null
      })) || [];

      socketManager?.send({
        type: "players-result",
        requestId: data.requestId,
        users
      });
    } catch (error) {
      ModuleLogger.error(`Error getting players:`, error);
      socketManager?.send({
        type: "players-result",
        requestId: data.requestId,
        error: (error as Error).message,
        users: []
      });
    }
  }
});

router.addRoute({
  actionType: "world-info",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received world-info request`);

    try {
      const { shouldReturn } = resolveRequestUser(data, socketManager, "world-info-result");
      if (shouldReturn) return;

      const modules = (game.modules as any)?.map((m: any) => ({
        id: m.id,
        title: m.title,
        version: m.version,
        active: m.active,
      })) || [];

      const users = game.users?.contents.map((u: any) => ({
        id: u.id,
        name: u.name,
        role: u.role,
        isGM: u.isGM,
        active: u.active,
        color: u.color || null,
        avatar: u.avatar || null,
      })) || [];

      const activeScene = game.scenes?.active;

      socketManager?.send({
        type: "world-info-result",
        requestId: data.requestId,
        data: {
          world: {
            id: (game.world as any).id,
            title: (game.world as any).title,
          },
          paused: (game as any).paused ?? false,
          system: {
            id: game.system.id,
            title: (game.system as any).title,
            version: (game.system as any).version,
          },
          foundryVersion: game.version,
          modules,
          users,
          activeScene: activeScene ? {
            id: activeScene.id,
            name: activeScene.name,
          } : null,
        },
      });
    } catch (error) {
      ModuleLogger.error(`Error in world-info:`, error);
      socketManager?.send({
        type: "world-info-result",
        requestId: data.requestId,
        error: (error as Error).message,
      });
    }
  }
});

router.addRoute({
  actionType: "server-url",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received server-url request`);
    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "server-url-result");
      if (shouldReturn) return;
      if (user) {
        assertGM(user, "get the server URL");
      }
      socketManager?.send({
        type: "server-url-result",
        requestId: data.requestId,
        data: { publicUrl: window.location.origin },
      });
    } catch (error) {
      ModuleLogger.error(`Error in server-url:`, error);
      socketManager?.send({
        type: "server-url-result",
        requestId: data.requestId,
        error: (error as Error).message,
      });
    }
  }
});

router.addRoute({
  actionType: "pause-game",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received pause-game request`);
    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "pause-game-result");
      if (shouldReturn) return;
      if (user) {
        assertGM(user, "pause the game");
      }

      (game as any).togglePause(true, true);

      socketManager?.send({
        type: "pause-game-result",
        requestId: data.requestId,
        paused: (game as any).paused ?? true
      });
    } catch (error) {
      ModuleLogger.error(`Error pausing game:`, error);
      socketManager?.send({
        type: "pause-game-result",
        requestId: data.requestId,
        error: (error as Error).message
      });
    }
  }
});

router.addRoute({
  actionType: "resume-game",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received resume-game request`);
    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "resume-game-result");
      if (shouldReturn) return;
      if (user) {
        assertGM(user, "resume the game");
      }

      (game as any).togglePause(false, true);

      socketManager?.send({
        type: "resume-game-result",
        requestId: data.requestId,
        paused: (game as any).paused ?? false
      });
    } catch (error) {
      ModuleLogger.error(`Error resuming game:`, error);
      socketManager?.send({
        type: "resume-game-result",
        requestId: data.requestId,
        error: (error as Error).message
      });
    }
  }
});

router.addRoute({
  actionType: "select",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received select entities request:`, data);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "select-result");
      if (shouldReturn) return;

      if (user) {
        assertGM(user, "select tokens");
      }

      // The canvas holds the placeables of the viewed scene, which is not always the active scene.
      const scene = canvas?.scene;
      if (!scene) {
        throw new Error("No active scene");
      }

      if (data.overwrite) {
        canvas?.tokens?.releaseAll();
      }

      const targetSet = new Set<TokenDocument>();

      if (data.all) {
        const allTokens = scene.tokens?.contents || [];
        allTokens.forEach(token => targetSet.add(token));
      }
      if (data.uuids && Array.isArray(data.uuids)) {
        const matchingTokens = scene.tokens?.filter(token =>
          data.uuids.includes(token.uuid)
        ) || [];
        matchingTokens.forEach(token => targetSet.add(token));
      }
      if (data.name) {
        const matchingTokens = scene.tokens?.filter(token =>
          token.name?.toLowerCase() === data.name?.toLowerCase()
        ) || [];
        matchingTokens.forEach(token => targetSet.add(token));
      }
      if (data.data) {
        const matchingTokens = scene.tokens?.filter(token =>
          Object.entries(data.data).every(([key, value]) => {
            if (key.startsWith("actor.") && token.actor) {
              const actorKey = key.replace("actor.", "");
              // v14 removed the bare getProperty global. readPath covers v12-v14.
              return readPath(token.actor, actorKey) === value;
            }
            const tokenData = token.toObject();
            return readPath(tokenData, key) === value;
          })
        ) || [];
        matchingTokens.forEach(token => targetSet.add(token));
      }

      const targets = Array.from(targetSet);

      if (targets.length === 0) {
        throw new Error("No matching entities. Pass 'all', 'uuids', 'name' or 'data'.");
      }

      // Report only the tokens that the canvas has.
      const selectedUuids: string[] = [];
      for (const token of targets) {
        const t = token.id ? canvas?.tokens?.get(token.id) : null;
        if (t) {
          t.control({ releaseOthers: false });
          selectedUuids.push(token.uuid);
        }
      }

      socketManager?.send({
        type: "select-result",
        requestId: data.requestId,
        success: true,
        count: selectedUuids.length,
        message: `${selectedUuids.length} entities selected`,
        selected: selectedUuids
      });
    } catch (error) {
      ModuleLogger.error(`Error selecting entities:`, error);
      socketManager?.send({
        type: "select-result",
        requestId: data.requestId,
        success: false,
        error: (error as Error).message
      });
    }
  }
});

router.addRoute({
  actionType: "selected",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received get selected entities request:`, data);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "selected-result");
      if (shouldReturn) return;

      if (user) {
        assertGM(user, "get selected tokens");
      }

      if (!canvas?.scene) {
        throw new Error("No active scene");
      }

      const selectedTokens = canvas?.tokens?.controlled || [];
      const selectedUuids = selectedTokens.map(token => ({
        tokenUuid: token.document.uuid,
        actorUuid: token.actor?.uuid || null
      }));

      socketManager?.send({
        type: "selected-result",
        requestId: data.requestId,
        success: true,
        selected: selectedUuids
      });
    } catch (error) {
      ModuleLogger.error(`Error getting selected entities:`, error);
      socketManager?.send({
        type: "selected-result",
        requestId: data.requestId,
        success: false,
        error: (error as Error).message
      });
    }
  }
});
