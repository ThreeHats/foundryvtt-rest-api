import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { assertWritePermission, hasPermission } from "../../utils/permissions";
import { getSystemAdapter } from "../../systems/adapter";
import { readPath, asNumber } from "../../utils/values";
import { queueActorWrite } from "../../utils/actors";

export const router = new Router("hpRouter");

router.addHandledRoute({
  actionType: "modify-hp",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received modify-hp request for: ${data.uuid}`);

    if (typeof data.uuid !== "string" || !data.uuid) {
      throw new Error("'uuid' is required (an actor or token uuid)");
    }

    const delta = asNumber(data.delta);
    if (delta === null) {
      throw new Error("'delta' is required and must be a number (negative = damage)");
    }

    const doc: any = await fromUuid(data.uuid);
    if (!doc) throw new Error(`Entity not found: ${data.uuid}`);
    // An Item on an actor has `actor` too, and it is not a target.
    if (doc.documentName !== "Actor" && doc.documentName !== "Token") {
      throw new Error(`'uuid' must be an actor or token uuid, got ${doc.documentName}`);
    }
    const actor = doc.documentName === "Actor" ? doc : doc.actor;
    if (!actor) throw new Error(`No actor for: ${data.uuid}`);

    // An actor that the user cannot see gives the same error as an absent uuid.
    if (user && !hasPermission(actor, user, "LIMITED")) throw new Error(`Entity not found: ${data.uuid}`);
    if (user) assertWritePermission(actor, user, "modify hp of");

    // Most systems store {value, max, temp} at system.attributes.hp. An adapter can
    // move that path with ACTOR_HP_ATTRIBUTE.
    const hpPath = getSystemAdapter()?.ACTOR_HP_ATTRIBUTE ?? "system.attributes.hp";
    const hp = readPath(actor, hpPath);
    if (!hp || typeof hp !== "object") {
      throw new Error(`No hp at '${hpPath}' for this actor. This game system can keep hp somewhere else.`);
    }

    const temp = data.temp === true;
    const clampToMax = data.clampToMax !== false;

    // Two requests at the same time must not read the same hp.
    return queueActorWrite(actor, async () => {
      const current = readPath(actor, hpPath) ?? {};
      const max = asNumber(current.max);
      const valueBefore = asNumber(current.value);

      const update: Record<string, any> = {};
      if (temp) {
        const newTemp = Math.max(0, (asNumber(current.temp) ?? 0) + delta);
        update[`${hpPath}.temp`] = newTemp;
      } else {
        let newValue = (valueBefore ?? 0) + delta;
        if (newValue < 0) newValue = 0;
        if (clampToMax && max !== null) newValue = Math.min(newValue, max);
        update[`${hpPath}.value`] = newValue;
      }

      await actor.update(update);

      // v14 + dnd5e 5.x: an hp.temp update with a derived (null) max can set hp.value to 0.
      // Write only hp.value: an update with recursive:false replaces all of system.
      if (temp && valueBefore !== null && asNumber(readPath(actor, hpPath)?.value) !== valueBefore) {
        await actor.update({ [`${hpPath}.value`]: valueBefore });
      }

      const after = readPath(actor, hpPath) ?? {};
      return {
        uuid: actor.uuid,
        hp: {
          value: asNumber(after.value),
          max: asNumber(after.max),
          temp: asNumber(after.temp) ?? 0
        }
      };
    });
  }
});
