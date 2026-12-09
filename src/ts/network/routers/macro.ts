import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { resolveRequestUser, hasPermission, assertWritePermission, assertGM } from "../../utils/permissions";
import { escapeHtml } from "../../utils/html";
import { jsonSafeResult } from "../../utils/serialization";
import { moduleNoticeFlags } from "../../utils/moduleNotify";
import { moduleId, SETTINGS } from "../../constants";

export const router = new Router("macroRouter");

router.addRoute({
  actionType: "macros",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received request for macros`);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "macros-result");
      if (shouldReturn) return;

      let macros = game.macros?.contents.map(macro => {
        return {
          uuid: macro.uuid,
          id: macro.id,
          name: macro.name,
          type: (macro as any).type || "unknown",
          author: (macro as any).author?.name || "unknown",
          command: (macro as any).command || "",
          img: (macro as any).img,
          scope: (macro as any).scope,
          canExecute: (macro as any).canExecute
        };
      }) || [];

      if (user) {
        macros = macros.filter(macroData => {
          const macro = game.macros?.get(macroData.id);
          return macro && hasPermission(macro, user, "LIMITED");
        });
      }

      socketManager?.send({
        type: "macros-result",
        requestId: data.requestId,
        macros
      });
    } catch (error) {
      ModuleLogger.error(`Error getting macros list:`, error);
      socketManager?.send({
        type: "macros-result",
        requestId: data.requestId,
        error: (error as Error).message,
        macros: []
      });
    }
  }
});

router.addRoute({
  actionType: "macro-execute",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received request to execute macro: ${data.uuid}`);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "macro-execute-result");
      if (shouldReturn) return;

      const allowMacroExecute = !!game.settings.get(moduleId, SETTINGS.ALLOW_MACRO_EXECUTE);
      if (!allowMacroExecute) {
        throw new Error("macro-execute is disabled in the REST API module settings. A GM must enable it before the API can run a macro.");
      }

      if (!data.uuid) {
        throw new Error("Macro UUID is required");
      }

      const macro = await fromUuid(data.uuid) as Macro;
      if (!macro) {
        throw new Error(`Macro not found: ${data.uuid}`);
      }

      if (!(macro instanceof CONFIG.Macro.documentClass)) {
        throw new Error(`Entity with UUID ${data.uuid} is not a macro`);
      }

      if (user) {
        // Each macro runs on the GM client: a script runs as the GM, and a chat macro
        // can start a script with /macro. Thus OWNER on the macro is not sufficient.
        assertGM(user, "execute macros");
        assertWritePermission(macro, user, "execute");
      }

      if (!macro.canExecute) {
        throw new Error(`The current user cannot execute the macro '${macro.name}'`);
      }

      const args = data.args || {};

      let result;
      if (typeof args === "object") {
        result = await macro.execute({ args } as any);
      } else {
        result = await macro.execute();
      }

      socketManager?.send({
        type: "macro-execute-result",
        requestId: data.requestId,
        uuid: data.uuid,
        success: true,
        ...jsonSafeResult(typeof result === 'object' ? result : { value: result })
      });

      // Local GM whisper only. The relay sends Discord and email itself.
      try {
        if (!!game.settings.get(moduleId, SETTINGS.NOTIFY_ON_MACRO_EXECUTE)) {
          const gmIds = (game.users?.filter((u: any) => u.isGM && u.active) ?? []).map((u: any) => u.id);
          await ChatMessage.create({
            whisper: gmIds,
            speaker: { alias: "REST API Module" } as any,
            content: `<b>⚠ REST API macro-execute:</b> <code>${escapeHtml(macro.name || "")}</code> (${escapeHtml(data.uuid)})`,
            flags: moduleNoticeFlags("macro-execute"),
          });
        }
      } catch (notifyErr) {
        ModuleLogger.warn(`Failed to post macro-execute notification:`, notifyErr);
      }

    } catch (error) {
      ModuleLogger.error(`Error executing macro:`, error);
      socketManager?.send({
        type: "macro-execute-result",
        requestId: data.requestId,
        uuid: data.uuid || "",
        success: false,
        error: (error as Error).message
      });
    }
  }
});
