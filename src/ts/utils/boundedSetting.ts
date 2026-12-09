import { moduleId } from "../constants";
import { ModuleLogger } from "./logger";

/** Ceiling for a single module world setting. */
export const MAX_SETTING_BYTES = 2 * 1024 * 1024;

/** Serialized size of a value in bytes (UTF-8). */
export function measureSettingBytes(value: unknown): number {
  const json = JSON.stringify(value) ?? "";
  if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(json).length;
  return json.length;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/**
 * Write a world setting, and refuse a payload above `maxBytes`. Foundry loads every
 * world setting at world init. An index that grows with the world thus costs every
 * client on every load. `hint` must say how to shrink the payload.
 */
export async function setBoundedSetting(
  key: string,
  value: unknown,
  options: { label: string; hint: string; maxBytes?: number }
): Promise<number> {
  const maxBytes = options.maxBytes ?? MAX_SETTING_BYTES;
  const bytes = measureSettingBytes(value);
  if (bytes > maxBytes) {
    throw new Error(
      `${options.label} is ${formatBytes(bytes)}, over the ${formatBytes(maxBytes)} limit for a stored setting. ` +
      `Foundry loads every world setting on every world load, thus this setting would slow the world for everyone. ${options.hint}`
    );
  }
  await (game.settings as any).set(moduleId, key, value);
  ModuleLogger.debug(`Stored ${options.label} (${formatBytes(bytes)})`);
  return bytes;
}
