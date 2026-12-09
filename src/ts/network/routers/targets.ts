import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { moduleId } from "../../constants";
import { hasPermission, isGMSocketSender } from "../../utils/permissions";
import { canPlayerSeeToken } from "./canvas";

export const router = new Router("targetRouter");

/**
 * Foundry broadcasts a target change only from the target user's own client
 * (UserTargets checks user.isSelf). A GM-side setTarget for another user moves
 * only the GM's local mirror. Thus targeting for someone else goes over the
 * module socket, and the resulting broadcast updates the mirror on each client
 * that views the same scene. get-targets reads that mirror.
 *
 * Only v12 reads the `user` option of setTarget. v13 and v14 use game.user, thus
 * each setTarget call here is for game.user.
 */

/** The claimed user, else the connected GM. */
function targetUser(user: User | null): any {
  return user ?? game.user;
}

/** Payload on `module.<id>`. Only the named user's client applies it. */
interface SetUserTargetsMessage {
  type: "set-user-targets";
  userId: string;
  /** Empty array clears all targets. */
  uuids: string[];
}

function serializeToken(t: any): object {
  return {
    tokenId: t.id,
    tokenUuid: t.document?.uuid ?? null,
    name: t.name ?? null,
    actorUuid: t.actor?.uuid ?? null
  };
}

/** A token that is not hidden and not secret for the player. Fails closed. */
function isOpenToPlayer(tokenDoc: any, user: any): boolean {
  try {
    if (tokenDoc?.documentName !== "Token" || tokenDoc.hidden !== false) return false;
    const secret = (CONST as any)?.TOKEN_DISPOSITIONS?.SECRET ?? -2;
    // TokenDocument#isSecret uses OBSERVER.
    return tokenDoc.disposition !== secret || hasPermission(tokenDoc, user, "OBSERVER");
  } catch {
    return false;
  }
}

/** The Foundry rule for a new target of a player: a token that the player can see. */
function playerCanTarget(tokenDoc: any, user: any): boolean {
  return isOpenToPlayer(tokenDoc, user) && canPlayerSeeToken(tokenDoc, user);
}

function isPlayer(user: any): boolean {
  return !!user && !user.isGM;
}

/** Foundry keeps a target that went out of sight, thus a player loses only a hidden or secret target. */
function serializeTargets(user: any): object[] {
  const targets = Array.from((user?.targets as Iterable<any>) ?? []);
  const shown = isPlayer(user) ? targets.filter(t => isOpenToPlayer(t?.document, user)) : targets;
  return shown.map(serializeToken);
}

/** For a player, each uuid that is not a token the player can see reads as not found. */
async function resolveTargetable(uuid: string, user: any = null): Promise<{ token?: any; reason?: string }> {
  const doc: any = await fromUuid(uuid);
  if (!doc) return { reason: "Token not found" };
  if (isPlayer(user) && !playerCanTarget(doc.document ?? doc, user)) return { reason: "Token not found" };
  // A TokenDocument exposes its placeable as .object.
  const token = (doc as any).object ?? doc;
  if (!token || typeof token.setTarget !== "function") {
    return { reason: "Not a targetable token. Its scene must be the viewed scene." };
  }
  return { token };
}

/** Retarget the local user. Releases the current targets first. */
export async function applyOwnTargets(uuids: string[]): Promise<void> {
  const self: any = game.user;
  for (const token of Array.from((self?.targets as Iterable<any>) ?? [])) {
    (token as any).setTarget(false, { user: self, releaseOthers: false });
  }
  for (const uuid of uuids) {
    try {
      const { token } = await resolveTargetable(uuid);
      token?.setTarget(true, { user: self, releaseOthers: false });
    } catch (err) {
      ModuleLogger.warn(`set-user-targets: could not target ${uuid}:`, err);
    }
  }
}

/**
 * `data.userId` is only the address. Authority comes from senderId, which the
 * Foundry server supplies, so a player cannot retarget another user.
 */
export async function handleSetUserTargets(data: any, senderId?: string): Promise<void> {
  if (data?.type !== "set-user-targets") return;
  if (!isGMSocketSender(senderId)) return;
  if (data.userId !== game.user?.id) return;
  await applyOwnTargets(Array.isArray(data.uuids) ? data.uuids : []);
}

// Every client hears the channel. Only the addressed user acts.
Hooks.once("ready", () => {
  (game.socket as any)?.on(`module.${moduleId}`, (data: any, senderId?: string) => {
    void handleSetUserTargets(data, senderId);
  });
});

/** A client drops the mirror of a user who views a different scene. */
function viewsOtherScene(forUser: any): boolean {
  const here = (globalThis as any).canvas?.scene?.id;
  return String(forUser?.viewedScene ?? "") !== String(here ?? "");
}

function assertDelegatable(forUser: any): void {
  if (!forUser?.active) {
    throw new Error(
      `User '${forUser?.name ?? forUser?.id}' is not connected. Targeting for another user runs on the client of that user.`
    );
  }
}

router.addHandledRoute({
  actionType: "get-targets",
  handler: async (_data, { user }) => {
    ModuleLogger.info(`Received get-targets request`);

    const forUser = targetUser(user);
    const isSelf = !forUser?.id || forUser.id === game.user?.id;

    return {
      userId: forUser?.id ?? null,
      targets: serializeTargets(forUser),
      // The list is not valid: the mirror is empty for a user on a different scene.
      ...(!isSelf && viewsOtherScene(forUser) ? { sceneMismatch: true } : {})
    };
  }
});

router.addHandledRoute({
  actionType: "set-targets",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received set-targets request:`, data);

    if (!data.uuids || !Array.isArray(data.uuids)) {
      throw new Error("'uuids' must be an array of token UUIDs");
    }

    const forUser = targetUser(user);
    const isSelf = !forUser?.id || forUser.id === game.user?.id;

    const targeted: string[] = [];
    const failed: { uuid: string; reason: string }[] = [];
    const tokens: any[] = [];

    for (const uuid of data.uuids) {
      try {
        const { token, reason } = await resolveTargetable(uuid, forUser);
        if (!token) {
          failed.push({ uuid, reason: reason ?? "Token not found" });
          continue;
        }
        tokens.push(token);
        targeted.push(uuid);
      } catch (err) {
        failed.push({ uuid, reason: (err as Error).message });
      }
    }

    if (isSelf) {
      for (const token of Array.from((forUser?.targets as Iterable<any>) ?? [])) {
        (token as any).setTarget(false, { user: forUser, releaseOthers: false });
      }
      for (const token of tokens) {
        token.setTarget(true, { user: forUser, releaseOthers: false });
      }
      return {
        userId: forUser?.id ?? null,
        targeted,
        failed,
        targets: serializeTargets(forUser)
      };
    }

    // Another user's targets: only their client can apply the change.
    assertDelegatable(forUser);
    // The uuids resolve on this canvas. The other client resolves them on its own canvas.
    if (viewsOtherScene(forUser)) {
      throw new Error(
        `User '${forUser.name ?? forUser.id}' views a different scene from the GM client. The two must view the same scene to set targets.`
      );
    }
    const message: SetUserTargetsMessage = {
      type: "set-user-targets",
      userId: String(forUser.id),
      uuids: targeted
    };
    (game.socket as any)?.emit(`module.${moduleId}`, message);

    return {
      userId: forUser.id,
      targeted,
      failed,
      delegated: true,
      // What that client will target. Its broadcast then updates every mirror.
      targets: tokens.map(serializeToken)
    };
  }
});

router.addHandledRoute({
  actionType: "clear-targets",
  handler: async (_data, { user }) => {
    ModuleLogger.info(`Received clear-targets request`);

    const forUser = targetUser(user);
    const isSelf = !forUser?.id || forUser.id === game.user?.id;
    const targets = Array.from((forUser?.targets as Iterable<any>) ?? []);

    if (isSelf) {
      for (const token of targets) {
        (token as any).setTarget(false, { user: forUser, releaseOthers: false });
      }
      return {
        userId: forUser?.id ?? null,
        cleared: targets.length
      };
    }

    assertDelegatable(forUser);
    const message: SetUserTargetsMessage = {
      type: "set-user-targets",
      userId: String(forUser.id),
      uuids: []
    };
    (game.socket as any)?.emit(`module.${moduleId}`, message);

    return {
      userId: forUser.id,
      // From the GM's mirror, which matches what that client will release.
      cleared: targets.length,
      delegated: true,
      // The count is not valid: the mirror is empty for a user on a different scene.
      ...(viewsOtherScene(forUser) ? { sceneMismatch: true } : {})
    };
  }
});
