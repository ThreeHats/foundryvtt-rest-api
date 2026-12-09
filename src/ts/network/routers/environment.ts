import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { assertGM } from "../../utils/permissions";

export const router = new Router("environmentRouter");

/** Name parts that mark a credential at any position: `clientSecret`, `webhookUrl`. */
const SECRET_NAME_PARTS = /secret|password|passwd|credential|webhook|apikey|privatekey/;

/** Names that mark a credential only as a full word: `oauthClient` and `licenseKey`, not `author`. */
const SECRET_NAME_WORDS = new Set([
  "auth", "oauth", "authorization", "bearer", "license", "licence", "pwd", "cookie", "dsn",
]);

/** Short names that mark a credential only as the last word: `botToken`, not `tokenAutoRotate` or `keyBindings`. */
const SECRET_LAST_WORDS = new Set(["token", "key", "pin", "pass"]);

/** The credential forms of the short names at any position: `accessKeyId`. */
const SECRET_NAME_FORMS =
  /\b((api|access|private|client|encryption|signing) key|key id|(access|refresh|api|bot) token|pass (word|phrase|code)|pin code)\b/;

/** Foundry token data, which is not a credential. */
const TOKEN_DATA_NAMES = /\b(prototype|default) token\b/g;

/** A session id is a credential, a session length is not. */
const SESSION_NAME = /\bsession( id)?$/;

/** The words of a camelCase, kebab-case or snake_case name, in lower case. */
function keyWords(key: string): string[] {
  return key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/** A hit replaces the value only, so the caller still sees that the setting exists. */
function isSecretKey(key: string): boolean {
  const name = keyWords(key).join(" ").replace(TOKEN_DATA_NAMES, " ").trim();
  const words = name.split(/ +/);
  return SECRET_NAME_PARTS.test(name)
    || SESSION_NAME.test(name)
    || SECRET_NAME_FORMS.test(name)
    || SECRET_LAST_WORDS.has(words[words.length - 1])
    || words.some(word => SECRET_NAME_WORDS.has(word));
}

/** The path of each value that the export redacted, for the warnings. */
type RedactionLog = Set<string>;

/** Values that start as a credential does, whatever the name of the setting is. */
const SECRET_VALUE_PATTERN =
  /^(sk-|pk-|ghp_|gho_|github_pat_|AKIA[0-9A-Z]{16}|xox[baprs]-|Bearer\s|eyJ[A-Za-z0-9_-]{4,}\.)/;

/** A JWT at any position: "sid=eyJ...", "use eyJ... for the bot". */
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/;

/** A webhook URL is a credential: any holder can post with it. */
const WEBHOOK_URL_PATTERN =
  /https?:\/\/[^\s/]*(discord(app)?\.com\/api\/webhooks\/|hooks\.slack\.com\/|webhook\.office\.com\/|hooks\.zapier\.com\/)/i;

/** The `user:password@` part of a URL. */
const URL_USERINFO_PATTERN = /([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/gi;

const BASIC_AUTH_PATTERN = /^Basic\s+([A-Za-z0-9+/]{4,}={0,2})$/;

const REDACTED = "[redacted]";

/** Deeper than this is redacted, which also stops a cycle. */
const MAX_REDACT_DEPTH = 12;

/** "Basic <base64 of user:password>". The decode keeps plain text such as "Basic rules". */
function isBasicAuth(value: string): boolean {
  const match = BASIC_AUTH_PATTERN.exec(value);
  if (!match) return false;
  try {
    return atob(match[1]).includes(":");
  } catch {
    return false;
  }
}

function redactString(key: string, value: string, depth: number, path: string, log: RedactionLog): string {
  if (value.length === 0) return value;
  if (SECRET_VALUE_PATTERN.test(value) || JWT_PATTERN.test(value) || WEBHOOK_URL_PATTERN.test(value) || isBasicAuth(value)) {
    log.add(path);
    return REDACTED;
  }

  // A String setting can hold JSON text. Walk it, and keep the text when nothing changes.
  const first = value.trimStart()[0];
  if (first === "{" || first === "[") {
    try {
      const parsed = JSON.parse(value);
      if (parsed !== null && typeof parsed === "object") {
        const before = JSON.stringify(parsed);
        const after = JSON.stringify(redactSetting(key, parsed, depth + 1, path, log, true));
        if (after !== before) return after;
      }
    } catch {
      // Not JSON: the URL rule below still applies.
    }
  }

  const cleaned = value.replace(URL_USERINFO_PATTERN, `$1${REDACTED}@`);
  if (cleaned !== value) log.add(path);
  return cleaned;
}

/**
 * Redaction by key name applies to this endpoint only, because this endpoint
 * returns every world setting. A third-party module keeps its credentials in an
 * object under one plain key, thus the walk goes into objects and arrays.
 * The redaction is a best effort: it knows common names and shapes only.
 * `keyChecked` is true when the caller made the name test for this key.
 */
function redactSetting(
  key: string,
  value: unknown,
  depth: number,
  path: string,
  log: RedactionLog,
  keyChecked: boolean = false
): unknown {
  const redact = (): string => {
    log.add(path);
    return REDACTED;
  };
  // A boolean is a switch, not a credential: `showPin`.
  if (typeof value === "boolean") return value;
  if (!keyChecked && isSecretKey(key)) return redact();
  if (typeof value === "string") return redactString(key, value, depth, path, log);
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_REDACT_DEPTH) return redact();

  if (Array.isArray(value)) {
    return value.map(item => redactSetting(key, item, depth + 1, path, log, true));
  }
  // A world setting is always JSON, thus a plain object. A client setting can be
  // a class instance, whose fields this walk cannot read: redact it.
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return redact();

  const out: Record<string, unknown> = {};
  for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
    out[childKey] = redactSetting(childKey, childValue, depth + 1, `${path} > ${childKey}`, log);
  }
  return out;
}

/**
 * Redacts one setting. The name test uses the key with no namespace: a module id
 * such as `token-action-hud` says nothing about the value.
 */
function redactTopLevel(fullKey: string, value: unknown, log: RedactionLog): unknown {
  const dot = fullKey.indexOf(".");
  const key = dot >= 0 ? fullKey.slice(dot + 1) : fullKey;
  return redactSetting(key, value, 0, fullKey, log);
}

/** One warning with the name of each redacted value, so a restore knows what is lost. */
function warnRedacted(log: RedactionLog, scope: string, warnings: string[]): void {
  if (log.size === 0) return;
  warnings.push(`The export redacted ${log.size} ${scope} setting value(s): ${[...log].join(", ")}`);
}

/** Foundry stores world settings as JSON strings. */
function parseSettingValue(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function compatibilityOf(pkg: any): { minimum: string | null; verified: string | null; maximum: string | null } {
  const c = pkg?.compatibility ?? {};
  return {
    minimum: c.minimum ?? null,
    verified: c.verified ?? null,
    maximum: c.maximum ?? null,
  };
}

/** A version a consumer can pin. Some published modules carry a "v" prefix. */
const PINNABLE_VERSION = /^v?\d+(\.\d+)*$/;

/** Install URL, or null: an unreleased package carries a literal "#{MANIFEST}#". */
function manifestOf(pkg: any): string | null {
  const raw = pkg?.manifest ?? pkg?.manifestUrl ?? null;
  return typeof raw === "string" && /^https?:\/\//.test(raw) ? raw : null;
}

function versionOf(pkg: any): string | null {
  const raw = pkg?.version;
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

/**
 * Reads the storage collection rather than the registry, so keys of disabled
 * modules (core.moduleConfiguration among them) survive the export.
 */
function dumpWorldSettings(
  warnings: string[]
): { world: Record<string, unknown>; user: Record<string, Record<string, unknown>> } {
  const world: Record<string, unknown> = {};
  const user: Record<string, Record<string, unknown>> = {};
  const log: RedactionLog = new Set();
  try {
    const storage = (game.settings as any)?.storage?.get("world");
    if (!storage) {
      warnings.push("The world settings storage was not available. The world settings are missing from this export.");
      return { world, user };
    }
    for (const setting of storage as Iterable<any>) {
      const key = setting?.key;
      if (typeof key !== "string") continue;
      const value = redactTopLevel(key, parseSettingValue(setting.value), log);
      // From v13 a user-scope setting has one document for each user, with the same key.
      const userId = typeof setting.user === "string" ? setting.user : setting.user?.id;
      if (userId) (user[userId] ??= {})[key] = value;
      else world[key] = value;
    }
  } catch (error) {
    warnings.push(`The module could not read the world settings: ${(error as Error).message}`);
  }
  warnRedacted(log, "world", warnings);
  return { world, user };
}

/** Client settings live in localStorage, so this is the calling GM's own copy. */
function dumpClientSettings(warnings: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const log: RedactionLog = new Set();
  try {
    const registered = (game.settings as any)?.settings;
    if (!registered) {
      warnings.push("The registered settings were not available. The client settings are missing from this export.");
      return out;
    }
    for (const [key, config] of registered as Map<string, any>) {
      if (config?.scope !== "client") continue;
      try {
        const [namespace, ...rest] = key.split(".");
        out[key] = redactTopLevel(key, (game.settings as any).get(namespace, rest.join(".")), log);
      } catch {
        // One value that will not deserialize must not abort the export.
        warnings.push(`The module could not read the client setting ${key} and skipped it.`);
      }
    }
  } catch (error) {
    warnings.push(`The module could not read the client settings: ${(error as Error).message}`);
  }
  warnRedacted(log, "client", warnings);
  return out;
}

router.addHandledRoute({
  actionType: "environment-export",
  handler: async (_data, { user }) => {
    ModuleLogger.info(`Received environment-export request`);

    // Returns every world setting, thus a claimed request must come from a GM. An
    // unclaimed request is gated by the environment:export scope on the relay.
    if (user) {
      assertGM(user, "export the environment");
    }

    const warnings: string[] = [];

    const modules = (game.modules as any)?.map((m: any) => {
      const manifest = manifestOf(m);
      const version = versionOf(m);
      if (m?.active) {
        if (!manifest) {
          warnings.push(`Module ${m.id} has no resolvable manifest. It cannot be reinstalled from this export.`);
        }
        if (!version || !PINNABLE_VERSION.test(version)) {
          warnings.push(
            `Module ${m.id} reports version ${JSON.stringify(version)}, which cannot be pinned. ` +
            `This module is probably installed from source, not from a release.`
          );
        }
      }
      return {
        id: m.id,
        title: m.title ?? m.id,
        version,
        active: !!m.active,
        manifest,
        compatibility: compatibilityOf(m),
      };
    }) || [];

    const systemManifest = manifestOf(game.system);
    if (!systemManifest) {
      warnings.push(`System ${game.system?.id} has no resolvable manifest. It cannot be reinstalled from this export.`);
    }
    const systemVersion = versionOf(game.system);
    if (!systemVersion || !PINNABLE_VERSION.test(systemVersion)) {
      warnings.push(`System ${game.system?.id} reports version ${JSON.stringify(systemVersion)}, which cannot be pinned.`);
    }

    const users = game.users?.contents.map((u: any) => ({
      id: u.id,
      name: u.name,
      role: u.role,
      active: !!u.active,
      isGM: !!u.isGM,
    })) || [];

    const foundryVersion = game.version;
    const stored = dumpWorldSettings(warnings);

    return {
      data: {
        foundry: {
          version: foundryVersion,
          generation: Number.parseInt(String(foundryVersion).split(".")[0], 10),
        },
        system: {
          id: game.system.id,
          version: systemVersion,
          manifest: systemManifest,
          compatibility: compatibilityOf(game.system),
        },
        modules,
        world: {
          id: (game.world as any).id,
          title: (game.world as any).title,
          coreVersion: (game.world as any).coreVersion ?? null,
          systemVersion: (game.world as any).systemVersion ?? null,
        },
        settings: {
          world: stored.world,
          client: dumpClientSettings(warnings),
          ...(Object.keys(stored.user).length > 0 ? { user: stored.user } : {}),
        },
        users,
        warnings,
      },
    };
  }
});
