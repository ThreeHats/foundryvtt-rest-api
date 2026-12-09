/**
 * Foundry stores no roll mode on a ChatMessage, only `whisper` and `blind`.
 * These helpers derive the mode from the two stored fields, with the v14 mode
 * names on every Foundry version, and apply the Foundry content visibility rule.
 */

export type RollMode = "public" | "gm" | "blind" | "self";

export interface RollVisibility {
  rollMode: RollMode;
  whisper: string[];
  blind: boolean;
}

/** The id of a document or of an id string. Null for an empty or absent id. */
export function idOf(value: any): string | null {
  const id = typeof value === "string" ? value : value?.id;
  return typeof id === "string" && id ? id : null;
}

/**
 * A gm roll by the only GM of a world has `whisper = [author]`, thus it reads
 * as "self". A player whisper to one other player reads as "gm".
 */
export function rollVisibility(message: any): RollVisibility {
  const whisper: string[] = Array.from(message?.whisper ?? [])
    .map(idOf)
    .filter((id): id is string => !!id);
  const blind = message?.blind === true;
  const authorId = idOf(message?.author) ?? idOf(message?.user);

  let rollMode: RollMode;
  if (blind) rollMode = "blind";
  else if (whisper.length === 0) rollMode = "public";
  else if (whisper.length === 1 && whisper[0] === authorId) rollMode = "self";
  else rollMode = "gm";

  return { rollMode, whisper, blind };
}

/**
 * The flags of the roll class (dnd5e D20Roll). A core Roll has none, and the
 * dice cannot give them: a 20 is the worst result in a roll-under system.
 * With `natural`, a roll with no class flag reads its kept d20s: a dropped 1 is
 * no fumble, and a formula with no d20 ("2d6 + 4d12") is neither.
 */
export function d20Flags(roll: any, natural = false): { isCritical: boolean; isFumble: boolean } {
  if (!natural) return { isCritical: roll?.isCritical || false, isFumble: roll?.isFumble || false };
  const kept: number[] = (roll?.dice ?? [])
    .filter((d: any) => d.faces === 20)
    .flatMap((d: any) => (d.results ?? []).filter((r: any) => r.active !== false))
    .map((r: any) => r.result);
  return {
    isCritical: typeof roll?.isCritical === "boolean" ? roll.isCritical : kept.some(r => r === 20),
    isFumble: typeof roll?.isFumble === "boolean" ? roll.isFumble : kept.some(r => r === 1),
  };
}

/**
 * The Foundry v12 and v13 `isContentVisible` rule, with the arguments of the
 * relay copy (`CanUserSeeMessage`). A blind roll is hidden from its own author.
 */
export function canUserSeeWhisper(
  whisper: string[],
  blind: boolean,
  authorId: string | null | undefined,
  userId: string
): boolean {
  if (whisper.length === 0) return true;
  if (whisper.includes(userId)) return true;
  return authorId === userId && !blind;
}

/** A recent roll entry. An entry with no `rollMode` is private (fail closed). */
export function canUserSeeRoll(roll: any, userId: string): boolean {
  if (!roll || typeof roll.rollMode !== "string") return false;
  const whisper: string[] = Array.isArray(roll.whisper) ? roll.whisper : [];
  return canUserSeeWhisper(whisper, roll.blind === true, roll.user?.id, userId);
}
