import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { moduleId } from "../../constants";
import { assertGM, isGMSocketSender, resolveUser } from "../../utils/permissions";
import { getFoundryVersionMajor } from "../../utils/version";

export const router = new Router("showImageRouter");

/**
 * Shows an image or handout on player screens. Core ImagePopout#shareImage obeys a
 * `users` list only on v13+, so a targeted request would silently broadcast on v12.
 * This module shares on its own socket channel and each client decides whether it is
 * a target, so targeting behaves the same on v12-v14.
 */

/** Payload broadcast on `module.<id>`. */
interface ShowImageMessage {
  type: "show-image";
  src: string;
  title: string;
  /** Ids that see the image. null or absent means every player. */
  users: string[] | null;
}

/** On v12 ImagePopout is only a global lexical binding: a bare identifier reaches it, globalThis does not. */
function getImagePopoutClass(): any {
  return (foundry as any)?.applications?.apps?.ImagePopout            // v13+
    ?? (typeof ImagePopout !== "undefined" ? ImagePopout : undefined); // v12 global
}

/** Title lives under options.window.title on v13 (ApplicationV2), options.title on v12. */
function buildPopout(src: string, title: string): any {
  const ImagePopoutClass = getImagePopoutClass();
  if (!ImagePopoutClass) throw new Error("ImagePopout is not available in this Foundry version");
  return getFoundryVersionMajor() >= 13
    ? new ImagePopoutClass(src, { window: { title } })
    : new ImagePopoutClass(src, { title, shareable: true });
}

/**
 * Foundry-served paths and http(s) URLs only. The popout makes every targeted
 * browser load the source, so javascript:, data:, blob: and file: are refused.
 */
function isAllowedImageSrc(src: unknown): boolean {
  if (typeof src !== "string" || !src) return false;
  // A browser reads "//host/x" and "/\host/x" as a different origin, which the HEAD check does not ask.
  if (/^(\\|\/[\\/])/.test(src.trim())) return false;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(src.trim());
  if (!scheme) return true; // relative path served by Foundry
  const name = scheme[1].toLowerCase();
  return name === "http" || name === "https";
}

/**
 * True when Foundry can serve the source. A relative path comes from this Foundry,
 * thus a HEAD request settles it and a typo becomes an error, not a silent success.
 * An http(s) URL is on another origin. The GM browser sends no request to it, thus
 * the result is "unverified".
 */
async function checkImageSource(src: string): Promise<{ ok: boolean; verified: boolean }> {
  if (/^https?:/i.test(src.trim())) return { ok: true, verified: false };
  const target = foundryRoute(src);
  try {
    const response = await fetch(target, { method: "HEAD" });
    return { ok: response.ok, verified: true };
  } catch (err) {
    ModuleLogger.warn(`show-image: could not check ${target}:`, err);
    return { ok: false, verified: false };
  }
}

/** Prefixes a relative path with the route that this Foundry serves files from. */
function foundryRoute(src: string): string {
  const path = src.replace(/^\/+/, "");
  const prefix = (globalThis as any).ROUTE_PREFIX;
  return prefix ? `/${String(prefix).replace(/^\/+|\/+$/g, "")}/${path}` : `/${path}`;
}

/** A failed render must not break the share. */
async function renderSharedImage(src: string, title: string): Promise<void> {
  try {
    await buildPopout(src, title).render(true);
  } catch (err) {
    ModuleLogger.warn(`show-image: popout render failed:`, err);
  }
}

Hooks.once("ready", () => {
  (game.socket as any)?.on(`module.${moduleId}`, (data: any, senderId?: string) => {
    void handleShowImage(data, senderId);
  });
});

/**
 * Renders only if a GM shared it and this client is in the audience. The sender id
 * comes from the Foundry server, so a player cannot force a popout on everyone.
 */
export function handleShowImage(data: any, senderId?: string): void {
  if (data?.type !== "show-image") return;
  if (!isGMSocketSender(senderId)) return;
  const message = data as ShowImageMessage;
  if (Array.isArray(message.users) && !message.users.includes(game.user?.id ?? "")) return;
  if (!isAllowedImageSrc(message.src)) {
    ModuleLogger.warn(`show-image: refused source with a scheme that is not http(s): ${message.src}`);
    return;
  }
  void renderSharedImage(message.src, message.title ?? "");
}

router.addHandledRoute({
  actionType: "show-image",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received show-image request: ${data.src}`);

    if (user) assertGM(user, "show images to players");

    if (typeof data.src !== "string" || !data.src) {
      throw new Error("'src' is required (a Foundry-served path or URL)");
    }
    if (!isAllowedImageSrc(data.src)) {
      throw new Error("'src' must be a Foundry-served path or an http(s) URL");
    }

    // The popout reports success even for a path Foundry cannot serve, thus check
    // the source first: a typo must not look like a working share.
    const check = await checkImageSource(data.src);
    if (!check.ok) {
      throw new Error(`'src' does not resolve to an image this world can serve: ${data.src}`);
    }

    const title = typeof data.title === "string" ? data.title : "";

    // An absent list means all players. Unresolved identifiers are reported, not
    // dropped, so a typo cannot widen the audience.
    let userIds: string[] | null = null;
    const failed: { identifier: string; error: string }[] = [];
    if (Array.isArray(data.users) && data.users.length > 0) {
      userIds = [];
      for (const identifier of data.users) {
        const u = resolveUser(String(identifier));
        if (u?.id) userIds.push(String(u.id));
        else failed.push({ identifier: String(identifier), error: `User not found: ${identifier}` });
      }
      if (userIds.length === 0) {
        throw new Error(`No users resolved from: ${data.users.join(", ")}`);
      }
    }

    const message: ShowImageMessage = { type: "show-image", src: data.src, title, users: userIds };
    (game.socket as any)?.emit(`module.${moduleId}`, message);

    // Foundry does not loop an emit back to its sender, so this is the GM's own copy.
    if (data.popout !== false) {
      await renderSharedImage(data.src, title);
    }

    return {
      src: data.src,
      title,
      users: userIds,
      failed,
      // False for an http(s) URL, which is not checked.
      srcVerified: check.verified,
      shared: true
    };
  }
});
