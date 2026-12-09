import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { hasPermission } from "../../utils/permissions";
import { getSystemAdapter } from "../../systems/adapter";
import { resolveLimit } from "../../utils/values";

export const router = new Router("summaryRouter");

// Paged: a world with hundreds of actors would otherwise put megabytes on the
// relay socket. `total` always reports the unpaged count.
const DEFAULT_SUMMARY_ACTORS = 200;

function summarizeActorEntry(actor: any): Record<string, any> {
  const entry: Record<string, any> = {
    uuid: actor.uuid,
    id: actor.id ?? null,
    name: actor.name,
    type: actor.type ?? null,
    img: actor.img ?? null
  };
  const adapter = getSystemAdapter();
  if (adapter?.summarizeActorForList) {
    Object.assign(entry, adapter.summarizeActorForList(actor));
  }
  return entry;
}

function visibleActors(user: User | null): any[] {
  let actors = game.actors?.contents || [];
  if (user && !user.isGM) {
    actors = actors.filter((a: any) => hasPermission(a, user, "OBSERVER"));
  }
  return actors;
}

router.addHandledRoute({
  actionType: "actor-summary",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received actor-summary request`);

    let actors = visibleActors(user);

    // `actorType`, not `type`: `type` is the WS message envelope's own field.
    if (data.actorType) {
      const wanted = String(data.actorType).toLowerCase();
      actors = actors.filter((a: any) => String(a.type ?? "").toLowerCase() === wanted);
    }

    const total = actors.length;
    const limit = resolveLimit(data.limit, DEFAULT_SUMMARY_ACTORS);
    actors = actors.slice(0, limit);

    const adapter = getSystemAdapter();

    return {
      systemId: (game as any).system?.id ?? null,
      systemAware: !!adapter?.summarizeActorForList,
      total,
      count: actors.length,
      limit,
      truncated: actors.length < total,
      actors: actors.map((a: any) => summarizeActorEntry(a))
    };
  }
});
