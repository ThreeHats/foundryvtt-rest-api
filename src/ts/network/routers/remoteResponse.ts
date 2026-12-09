import { Router } from "./baseRouter";
import { handleRemoteResponse } from "../remoteRequest";

/**
 * Resolves pending module.api.remoteRequest() promises. Wire format
 * (relay -> source module):
 *   { type: "remote-response", requestId: "rr_...", success: bool, data?, error? }
 */
export const router = new Router("remoteResponseRouter");

router.addRoute({
  actionType: "remote-response",
  handler: (data, _context) => {
    handleRemoteResponse(data);
  },
});
