import { normalizeRelayUrl } from "./relayUrl";

export const PLAINTEXT_PUBLIC_HOST_MESSAGE = "Use wss:// for a relay on a public host.";

// `.ts.net` is Tailscale MagicDNS: plaintext goes only through the tailnet (Funnel serves TLS only).
const LOCAL_NAME_SUFFIXES = [".localhost", ".local", ".lan", ".internal", ".home.arpa", ".ts.net"];

function ipv4Octets(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every(p => /^\d{1,3}$/.test(p))) return null;
  const octets = parts.map(Number);
  return octets.every(o => o <= 255) ? octets : null;
}

function isLocalIPv4([a, b]: number[]): boolean {
  return a === 127
    || a === 10
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254)
    || (a === 100 && b >= 64 && b <= 127);
}

function ipv6Hextets(addr: string): number[] | null {
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const split = (s: string) => (s ? s.split(":") : []);
  const head = split(halves[0]);
  const tail = halves.length === 2 ? split(halves[1]) : [];
  const gap = 8 - head.length - tail.length;
  if (halves.length === 1 ? gap !== 0 : gap < 1) return null;
  const parts = [...head, ...new Array(halves.length === 2 ? gap : 0).fill("0"), ...tail];
  if (!parts.every(p => /^[0-9a-f]{1,4}$/.test(p))) return null;
  return parts.map(p => parseInt(p, 16));
}

function isLocalIPv6(addr: string): boolean {
  const h = ipv6Hextets(addr);
  if (!h) return false;
  const loopback = h.slice(0, 7).every(x => x === 0) && h[7] === 1;
  return loopback
    || (h[0] & 0xffc0) === 0xfe80
    || (h[0] & 0xfe00) === 0xfc00;
}

/**
 * True for a host on this machine or a private network: loopback, RFC 1918,
 * link-local, IPv6 ULA, CGNAT (Tailscale), a name with no dot (Docker), and
 * the local name suffixes. Takes `URL.hostname`, thus IPv6 has brackets.
 */
export function isLocalHost(hostname: string): boolean {
  const host = (hostname || "").trim().toLowerCase().replace(/\.$/, "");
  if (!host) return false;
  if (host.startsWith("[") && host.endsWith("]")) return isLocalIPv6(host.slice(1, -1));
  if (host.includes(":")) return isLocalIPv6(host);
  const octets = ipv4Octets(host);
  if (octets) return isLocalIPv4(octets);
  if (host === "localhost" || LOCAL_NAME_SUFFIXES.some(s => host.endsWith(s))) return true;
  return !host.includes(".");
}

/**
 * True when the relay URL is not secure and not plaintext to a local host. The
 * connection token must not go there, on the socket or on the HTTP calls made
 * from that URL.
 */
export function isPlaintextToPublicHost(relayUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(normalizeRelayUrl(relayUrl));
  } catch {
    return false;
  }
  // A browser opens https:// as wss:// and http:// as ws://.
  if (parsed.protocol === "wss:" || parsed.protocol === "https:") return false;
  const plaintext = parsed.protocol === "ws:" || parsed.protocol === "http:";
  return !plaintext || !isLocalHost(parsed.hostname);
}
