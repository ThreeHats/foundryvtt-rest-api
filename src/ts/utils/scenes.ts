/** `canvas` is the scene on the GM client's canvas. During a load, it can differ from `game.scenes.viewed`. */
export type SceneSource = "active" | "viewed" | "canvas";

export interface ResolveSceneOptions {
  /** Find the scene by `data.name` (exact match) when the request has no `sceneId`. */
  byName?: boolean;
  /** Request flags that select a scene, in order. `data.active` selects the active scene. */
  flags?: ("active" | "viewed")[];
  /** Sources to use, in order, when the request does not name a scene. Default: the active scene. */
  fallback?: SceneSource[];
}

function sceneFrom(source: SceneSource): any | null {
  switch (source) {
    case "active": return game.scenes?.active ?? null;
    case "viewed": return (game.scenes as any)?.viewed ?? null;
    case "canvas": return (canvas as any)?.scene ?? null;
  }
}

/** Returns null when no scene matches. */
export function resolveScene(data: any, options: ResolveSceneOptions = {}): any | null {
  if (data?.sceneId) return game.scenes?.get(String(data.sceneId)) ?? null;
  if (options.byName && data?.name) return game.scenes?.find((s: any) => s.name === data.name) ?? null;

  for (const flag of options.flags ?? []) {
    if (data?.[flag]) return sceneFrom(flag);
  }
  for (const source of options.fallback ?? ["active"]) {
    const scene = sceneFrom(source);
    if (scene) return scene;
  }
  return null;
}

/** Same as resolveScene, but it throws an error when no scene matches. */
export function requireScene(data: any, options: ResolveSceneOptions = {}, noSceneMessage = "No active scene"): any {
  const scene = resolveScene(data, options);
  if (!scene) throw new Error(data?.sceneId ? `Scene not found: ${data.sceneId}` : noSceneMessage);
  return scene;
}
