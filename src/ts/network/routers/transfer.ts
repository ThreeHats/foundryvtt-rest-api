import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { escapeHtml } from "../../utils/html";

export const router = new Router("transferRouter");

router.addRoute({
  actionType: "transfer-result",
  handler: (data, _context) => {
    ModuleLogger.info(`Received transfer result:`, data);

    // The pending-request system already resolved this, so only notify. The relay's
    // message renders as HTML: raw on v12, allowlist-cleaned on v13 and v14.
    if (data.success) {
      ui.notifications?.info(
        `Transfer complete: ${escapeHtml(data.data?.entityType)} moved to ${escapeHtml(data.data?.targetClientId)}`
      );
    } else {
      ui.notifications?.error(`Transfer failed: ${escapeHtml(data.error)}`);
    }
  }
});
