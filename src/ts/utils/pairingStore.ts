import { moduleId, SETTINGS } from "../constants";

/** The token of this browser for one world, and the one relay it may reach. */
export interface StoredPairing {
  token: string;
  relayUrl: string;
}

const NOT_PAIRED: StoredPairing = { token: "", relayUrl: "" };

function readAll(): Record<string, StoredPairing> {
  const stored = game.settings.get(moduleId, SETTINGS.WORLD_PAIRINGS) as unknown;
  // A copy: Foundry can return the registered default itself.
  return stored && typeof stored === "object" ? { ...(stored as Record<string, StoredPairing>) } : {};
}

/**
 * The world id is part of the key, because the clientId is a world setting: an
 * Assistant GM can set it to the id of another world, and a copy of a world has
 * the id of the original. Neither one can then use the token of the other world.
 */
function keyOf(clientId: string): string {
  return `${clientId}/${game.world.id}`;
}

/**
 * The pairing of this browser for the open world. Client settings are shared by
 * every world at one Foundry address, and the relay binds a token to one world,
 * thus the store has one entry for each world.
 *
 * With no entry, the single token slot applies. Module 4.0.0 and earlier wrote
 * it, and a headless session of the relay still does. It does not say which
 * world owns it. An entry with an empty token stops this fallback.
 */
export function readPairing(clientId: string): StoredPairing {
  if (!clientId) return NOT_PAIRED;
  const entry = readAll()[keyOf(clientId)];
  if (entry) return { token: entry.token || "", relayUrl: entry.relayUrl || "" };
  return {
    token: (game.settings.get(moduleId, SETTINGS.CONNECTION_TOKEN) as string) || "",
    relayUrl: (game.settings.get(moduleId, SETTINGS.TOKEN_RELAY_URL) as string) || "",
  };
}

export async function writePairing(clientId: string, pairing: StoredPairing): Promise<void> {
  await game.settings.set(moduleId, SETTINGS.WORLD_PAIRINGS, { ...readAll(), [keyOf(clientId)]: pairing } as any);
}

/**
 * For a token that the relay refused for this world. The single slot stays: its
 * token can belong to another world at this address. A newer token of this world
 * also stays: another tab can pair again while this one still has the old token.
 */
export async function rejectPairing(clientId: string, refusedToken: string): Promise<void> {
  if (readPairing(clientId).token !== refusedToken) return;
  await writePairing(clientId, NOT_PAIRED);
}

/** For an unpair or a reset: also empties the single slot when this world used it. */
export async function removePairing(clientId: string): Promise<void> {
  const { token } = readPairing(clientId);
  if (clientId) await writePairing(clientId, NOT_PAIRED);
  if (token && token === game.settings.get(moduleId, SETTINGS.CONNECTION_TOKEN)) {
    await game.settings.set(moduleId, SETTINGS.CONNECTION_TOKEN, "");
    await game.settings.set(moduleId, SETTINGS.TOKEN_RELAY_URL, "");
  }
}
