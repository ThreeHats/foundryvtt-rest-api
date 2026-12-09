/** Read a dotted path, preferring foundry.utils.getProperty when present. */
export function readPath(obj: any, path: string): any {
  if (typeof foundry !== "undefined" && (foundry as any)?.utils?.getProperty) {
    return (foundry as any).utils.getProperty(obj, path);
  }
  return path.split(".").reduce((node: any, key: string) => (node == null ? undefined : node[key]), obj);
}

/** Coerce a value to a finite number, or null when empty, boolean, non-numeric or not finite. */
export function asNumber(value: any): number | null {
  if (value === null || value === undefined || typeof value === "boolean") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Lowercase and strip spaces/hyphens so "Very Rare" matches "veryRare". */
export function normalizeToken(value: any): string {
  return String(value ?? "").toLowerCase().replace(/[\s-]/g, "");
}

/** Caller's `limit` when sane, else `fallback`, never above `max`. */
export function resolveLimit(value: any, fallback: number, max: number = 1000): number {
  const limit = Math.floor(asNumber(value) ?? 0);
  // A limit below 1 is not a page size.
  if (limit < 1) return Math.min(fallback, max);
  return Math.min(limit, max);
}

/** Caller's `offset` as a non-negative integer, 0 when absent. Throws on any other value. */
export function resolveOffset(value: any): number {
  if (value === undefined || value === null || value === "") return 0;
  const offset = asNumber(value);
  if (offset === null || offset < 0 || !Number.isInteger(offset)) {
    throw new Error(`'offset' must be a non-negative integer, got '${value}'`);
  }
  return offset;
}

/** True when the text has more than `max` Unicode code points. A character outside the BMP counts as one. */
export function hasMoreCodePoints(text: string, max: number): boolean {
  // The number of code points is never more than the number of UTF-16 units.
  if (text.length <= max) return false;
  let count = 0;
  for (const _char of text) {
    if (++count > max) return true;
  }
  return false;
}
