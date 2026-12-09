import { hasPermission } from "./permissions";

/** Resolve an actor from an Actor uuid or a Token uuid. */
export async function actorFromUuid(uuid: string): Promise<any | null> {
  const doc: any = await fromUuid(uuid);
  if (!doc) return null;
  return doc.documentName === "Actor" ? doc : doc.actor ?? null;
}

function worldActorByName(name: string): any | null {
  return game.actors?.find((a: any) => a.name?.toLowerCase() === name.toLowerCase()) ?? null;
}

/** Resolve an actor by uuid, id, or case-insensitive world-actor name. */
export async function resolveActorByIdentifier(identifier: string): Promise<any | null> {
  if (!identifier) return null;

  if (identifier.includes(".")) {
    try {
      const actor = await actorFromUuid(identifier);
      if (actor) return actor;
    } catch {
      /* fall through to id/name lookup */
    }
  }

  return game.actors?.get(identifier) ?? worldActorByName(identifier);
}

/**
 * Resolve the actor that a request names by `actorUuid` (an Actor or a Token)
 * or by `actorName` (case-insensitive world actor). Throws when none matches.
 * With a `user`, an actor that the user cannot see gives the same error.
 */
export async function resolveRequestActor(data: any, user: User | null = null): Promise<any> {
  const { actorUuid, actorName } = data;
  if (!actorUuid && !actorName) throw new Error("actorUuid or actorName is required");
  const notFound = `Actor not found: ${actorUuid || actorName}`;

  const doc: any = actorUuid ? await fromUuid(actorUuid) : worldActorByName(actorName);
  if (!doc) throw new Error(notFound);

  // An Item on an actor has `actor` too, and it is not a target.
  const actor = doc.documentName === "Actor" ? doc : doc.documentName === "Token" ? doc.actor : null;
  if (user &&!hasPermission(actor ?? doc, user, "LIMITED")) throw new Error(notFound);
  if (!actor || actor.documentName !== "Actor") {
    throw new Error(`Target must be an Actor, got ${doc.documentName}`);
  }
  return actor;
}

const actorWrites = new Map<string, Promise<void>>();

/**
 * Run `task` after each earlier task of the same actor. A handler that reads a
 * value and then writes it must not start before the write before it is complete.
 */
export function queueActorWrite<T>(actor: any, task: () => Promise<T>): Promise<T> {
  const key = String(actor.uuid);
  const run = (actorWrites.get(key) ?? Promise.resolve()).then(task);
  // The chain continues after a task that fails.
  const tail = run.then(() => undefined, () => undefined);
  actorWrites.set(key, tail);
  void tail.then(() => {
    if (actorWrites.get(key) === tail) actorWrites.delete(key);
  });
  return run;
}
