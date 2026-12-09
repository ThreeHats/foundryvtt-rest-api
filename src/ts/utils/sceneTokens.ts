import { hasPermission } from "./permissions";

/**
 * Find a token on `scene` by uuid (Token uuid, or the Actor uuid behind one) or
 * by case-insensitive name. A uuid from another scene does not match: the
 * caller asked about this scene. With `accept`, only a token that passes it matches.
 */
export async function findSceneToken(
  scene: any, uuid?: string, name?: string, accept: (token: any) => boolean = () => true,
): Promise<any | null> {
  if (uuid) {
    const doc: any = await fromUuid(uuid);
    // A token document's parent is its scene.
    if (doc?.documentName === "Token") return doc.parent?.id === scene?.id && accept(doc) ? doc : null;
    if (doc?.documentName === "Actor") {
      return scene.tokens?.find((t: any) => t.actor?.id === doc.id && accept(t)) ?? null;
    }
    return null;
  }
  if (name) {
    return scene.tokens?.find((t: any) => t.name?.toLowerCase() === name.toLowerCase() && accept(t)) ?? null;
  }
  return null;
}

/**
 * The Foundry rule for the vision sources of a player with no controlled token:
 * not hidden, and an actor that the player can observe. Takes a placeable or a TokenDocument.
 */
export function isPlayerVisionToken(token: any, user: User): boolean {
  const doc = token.document ?? token;
  return !doc.hidden && !!token.actor && hasPermission(token.actor, user, "OBSERVER");
}
