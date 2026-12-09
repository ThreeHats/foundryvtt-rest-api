/**
 * Normalize a relay URL for comparison. A trailing /relay, the case of the scheme
 * and host, and a default port (443 or 80) all stop mattering. A path before
 * /relay is kept.
 */
export function normalizeRelayUrl(u: string): string {
  const stripped = (u || "").trim().replace(/\/relay\/?$/, "").replace(/\/+$/, "");
  if (!stripped) return stripped;
  try {
    // A value the parser rejects (no scheme, say) keeps its plain string form.
    const parsed = new URL(stripped);
    const path = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol}//${parsed.host}${path}`;
  } catch {
    return stripped;
  }
}

/** True when the token was paired with a different relay URL. Blank means never pinned. */
export function relayUrlChangedSincePairing(pairedUrl: string, currentUrl: string): boolean {
  if (!pairedUrl) return false;
  return normalizeRelayUrl(pairedUrl) !== normalizeRelayUrl(currentUrl);
}
