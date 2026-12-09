import {
  moduleId,
  SETTINGS,
  DEFAULT_RELAY_URL,
} from "../constants";
import type { FoundryRestApi } from "../types";
import { ModuleLogger } from "./logger";
import { DV2 } from "./dialog";
import { escapeHtml } from "./html";
import { normalizeRelayUrl, relayUrlChangedSincePairing } from "./relayUrl";
import { isPlaintextToPublicHost, PLAINTEXT_PUBLIC_HOST_MESSAGE } from "./localHost";

// ui.notifications renders its message as HTML: raw on v12, allowlist-cleaned on
// v13 and v14. Every relay-supplied string below goes through escapeHtml.

// Escaping alone does not stop a javascript: or data: href, so non-http(s)
// relay-supplied URLs collapse to "#".
function safeHttpUrl(u: unknown): string {
  return (typeof u === "string" && /^https?:\/\//i.test(u)) ? escapeHtml(u) : "#";
}

/**
 * Stable random id for this server+world, kept in a world setting so the relay
 * can still recognise the server when two Foundry instances share a worldId slug.
 * Write-once, hence the module-level cache.
 */
let cachedServerFingerprint: string | null = null;

async function getOrCreateServerFingerprint(): Promise<string> {
  if (cachedServerFingerprint) return cachedServerFingerprint;
  let fp = (game.settings.get(moduleId, SETTINGS.SERVER_FINGERPRINT) as string) || "";
  if (!fp) {
    fp = foundry.utils.randomID(32);
    await game.settings.set(moduleId, SETTINGS.SERVER_FINGERPRINT, fp);
  }
  cachedServerFingerprint = fp;
  return fp;
}

/** The module only picks up the new connection state on a reload. */
function showReloadPrompt(title: string, content: string): void {
  new (DV2())({
    window: { title },
    content,
    buttons: [
      { action: 'reload', label: 'Reload', default: true, callback: () => window.location.reload() },
      { action: 'later', label: 'Later' },
    ],
  }).render(true);
}

/** False, with an error toast, when the token must not go to this relay URL. */
function tokenMayGoTo(relayUrl: string): boolean {
  if (!isPlaintextToPublicHost(relayUrl)) return true;
  ui.notifications?.error(PLAINTEXT_PUBLIC_HOST_MESSAGE);
  return false;
}

/** Exchange a 6-character code at POST /auth/pair and store the credentials. */
async function exchangePairingCode(httpUrl: string, relayUrl: string, code: string): Promise<boolean> {
  if (!tokenMayGoTo(relayUrl)) return false;
  try {
    const res = await fetch(`${httpUrl}/auth/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code,
        worldId: game.world.id,
        worldTitle: (game.world as any).title ?? game.world.id,
        serverFingerprint: await getOrCreateServerFingerprint(),
        // Lets the relay reuse the id on a re-pair.
        existingClientId: (game.settings.get(moduleId, SETTINGS.CLIENT_ID) as string) || "",
        // Separates instances that share a worldId on different ports.
        serverOrigin: window.location.origin,
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Pairing failed' }));
      ui.notifications?.error(`Pairing failed: ${escapeHtml(err.error || res.statusText)}`);
      return false;
    }
    const data = await res.json();
    // Not `data.relayUrl`: the relay builds it from proxy headers, and it loses a
    // path prefix. The request URL is the one that reached the relay.
    const storedUrl = relayUrl;
    if (storedUrl !== (game.settings.get(moduleId, SETTINGS.WS_RELAY_URL) as string)) {
      await game.settings.set(moduleId, SETTINGS.WS_RELAY_URL, storedUrl);
    }
    await game.settings.set(moduleId, SETTINGS.CONNECTION_TOKEN, data.token);
    // Client scope, thus only this browser writes it: the pin that decides where
    // the token above may go.
    await game.settings.set(moduleId, SETTINGS.TOKEN_RELAY_URL, storedUrl);
    await game.settings.set(moduleId, SETTINGS.CLIENT_ID, data.clientId);
    await game.settings.set(moduleId, SETTINGS.PAIRED_RELAY_URL, storedUrl);
    ui.notifications?.info(`Paired. Client ID: ${escapeHtml(data.clientId)}`);
    showReloadPrompt('Paired', '<p>Pairing is complete. Reload now to connect?</p>');
    return true;
  } catch (err) {
    ModuleLogger.error('Pairing exchange error:', err);
    ui.notifications?.error(`Pairing failed: ${escapeHtml(err)}`);
    return false;
  }
}

/** Null when the stored URL is corrupt. The caller must then prompt for a new one. */
function httpBaseFromWsUrl(wsUrl: string): string | null {
  if (!wsUrl) return null;

  let parsed: URL;
  try {
    // Normalizing here keeps this in step with every other relay-URL comparison.
    parsed = new URL(normalizeRelayUrl(wsUrl));
  } catch {
    return null;
  }

  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    return null;
  }

  // A second scheme, e.g. "wss://http//localhost:3010", parses to this path.
  if (parsed.pathname.startsWith("//")) {
    return null;
  }

  const httpScheme = parsed.protocol === "wss:" ? "https:" : "http:";
  // No trailing slash, so callers can append `/auth/pair` directly.
  const result = `${httpScheme}//${parsed.host}${parsed.pathname}`;
  return result.replace(/\/+$/, '');
}

/** Recovery path for a corrupt URL: back to the default, then clear the pairing. */
async function resetRelayUrl(): Promise<void> {
  await game.settings.set(moduleId, SETTINGS.WS_RELAY_URL, DEFAULT_RELAY_URL);
  // A reset drops the whole pairing, world settings included. Unpair clears
  // only this browser's token.
  await game.settings.set(moduleId, SETTINGS.CONNECTION_TOKEN, "");
  await game.settings.set(moduleId, SETTINGS.TOKEN_RELAY_URL, "");
  await game.settings.set(moduleId, SETTINGS.CLIENT_ID, "");
  await game.settings.set(moduleId, SETTINGS.PAIRED_RELAY_URL, "");
  ui.notifications?.info(`The relay URL is now ${DEFAULT_RELAY_URL}. Re-pair to connect.`);
}

/** Returns the entered ws(s):// URL, or null on cancel. */
async function promptForRelayUrl(currentUrl: string): Promise<string | null> {
  const result = await DV2().wait({
    window: { title: "Relay URL" },
    content: `
      <div class="form-group">
        <input type="text" id="rest-api-relay-url-input" value="${escapeHtml(currentUrl)}" style="width:100%;" placeholder="wss://foundryrestapi.com" autofocus>
        <p class="hint">For example: <code>wss://foundryrestapi.com</code> or <code>ws://localhost:3010</code></p>
      </div>
    `,
    buttons: [
      {
        action: "save",
        label: "Save",
        default: true,
        // The third argument is the DialogV2 instance. Its DOM is at `.element`.
        callback: (_e: Event, _b: HTMLButtonElement, dialog: any) => {
          const input = dialog?.element?.querySelector('#rest-api-relay-url-input') as HTMLInputElement;
          return (input?.value || "").trim();
        },
      },
      { action: "cancel", label: "Cancel" },
    ],
    rejectClose: false,
  }).catch(() => null);

  // A blank entry is a cancel, not an invalid URL.
  if (result === null || result === "cancel" || result === "") return null;

  if (httpBaseFromWsUrl(result) === null) {
    ui.notifications?.error("The relay URL is not valid. It must start with ws:// or wss://.");
    return null;
  }
  return result;
}

/**
 * Shared by the browser pair and upgrade flows. It polls the pair-request status
 * every 3s and handles denied, expired, exchanged and 404 itself. onApproved owns
 * 'approved' and must call finish() to stop the poll. An incomplete payload leaves
 * finish() uncalled on purpose, so the poll continues.
 */
function runPairPollDialog(opts: {
  title: string;
  statusElId: string;
  httpUrl: string;
  code: string;
  pairUrl: string;
  /** "Pair request" / "Upgrade request", used in the end toasts. */
  requestNoun: string;
  onApproved: (statusData: any, finish: () => void) => void | Promise<void>;
}): void {
  let pollInterval: ReturnType<typeof setInterval> | null = null;
  let resolved = false;
  const stopPolling = () => {
    resolved = true;
    if (pollInterval) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
  };

  const dialog = new (DV2())({
    window: { title: opts.title },
    content: `
      <p>Approve the request in the browser tab that opened. If no tab opened, <a href="${safeHttpUrl(opts.pairUrl)}" target="_blank">open the approval page</a>.</p>
      <p id="${opts.statusElId}" class="notes">Status: <em>Waiting…</em></p>
    `,
    buttons: [
      { action: 'cancel', label: 'Cancel', callback: stopPolling },
    ],
  });
  // Without this, closing via the window X leaves the interval running until the
  // next 3s tick notices !dialog.rendered.
  dialog.addEventListener("close", stopPolling, { once: true });
  dialog.render(true);

  const finish = () => {
    stopPolling();
    dialog.close();
  };

  pollInterval = setInterval(async () => {
    if (resolved || !dialog.rendered) {
      stopPolling();
      return;
    }

    let statusData: { status: string; [key: string]: any };
    try {
      const res = await fetch(`${opts.httpUrl}/auth/pair-request/${opts.code}/status`);
      if (!res.ok) {
        // 404 = expired or unknown.
        finish();
        ui.notifications?.error(`${opts.requestNoun} was not found, or it expired.`);
        return;
      }
      statusData = await res.json();
    } catch {
      return; // A network fault. Continue the poll.
    }

    const statusEl = document.getElementById(opts.statusElId);
    if (statusEl) {
      statusEl.textContent = "Status: ";
      const em = document.createElement("em");
      em.textContent = statusData.status;
      statusEl.appendChild(em);
    }

    if (statusData.status === 'approved') {
      await opts.onApproved(statusData, finish);
    } else if (statusData.status === 'denied') {
      finish();
      ui.notifications?.warn(`${opts.requestNoun} was denied.`);
    } else if (statusData.status === 'expired' || statusData.status === 'exchanged') {
      finish();
      ui.notifications?.warn(`${opts.requestNoun} expired. Start a new one.`);
    }
  }, 3000);
}

/**
 * Cross-world permission upgrade. Issues no new connection token: the world stays
 * paired and only the relay's cross-world settings change.
 */
async function startBrowserUpgradeFlow(relayUrl: string): Promise<void> {
  const httpUrl = httpBaseFromWsUrl(relayUrl);
  if (httpUrl === null) {
    ui.notifications?.error(`Invalid relay URL: ${escapeHtml(relayUrl)}`);
    return;
  }
  if (!tokenMayGoTo(relayUrl)) return;

  let pairData: { code: string; pairUrl: string; expiresAt: string };
  try {
    const res = await fetch(`${httpUrl}/auth/pair-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        // Identifies this world exactly, so the approval UI can exclude it from
        // its own cross-world target list.
        clientId: (game.settings.get(moduleId, SETTINGS.CLIENT_ID) as string) || '',
        worldId: game.world.id,
        worldTitle: (game.world as any).title ?? game.world.id,
        systemId: game.system?.id ?? '',
        systemTitle: (game.system as any)?.title ?? '',
        systemVersion: (game.system as any)?.version ?? '',
        foundryVersion: game.version ?? '',
        upgradeOnly: true,
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Failed to create upgrade request' }));
      ui.notifications?.error(`Upgrade failed: ${escapeHtml(err.error || res.statusText)}`);
      return;
    }
    pairData = await res.json();
  } catch (err) {
    ModuleLogger.error('Failed to create upgrade request:', err);
    ui.notifications?.error(`Upgrade failed: ${escapeHtml(err)}`);
    return;
  }

  // pairUrl is relay-controlled: open plain http(s) only.
  if (/^https?:\/\//i.test(pairData.pairUrl)) window.open(pairData.pairUrl, '_blank');

  runPairPollDialog({
    title: 'Upgrading Permissions',
    statusElId: 'rest-api-upgrade-status',
    httpUrl,
    code: pairData.code,
    pairUrl: pairData.pairUrl,
    requestNoun: 'Upgrade request',
    onApproved: (statusData, finish) => {
      if (!statusData.upgraded) return; // continue the poll until the relay confirms
      finish();
      ui.notifications?.info('The relay updated the cross-world permissions.');
    },
  });
}

/** Browser pairing flow: approve in a tab, then exchange the returned code. */
async function startBrowserPairingFlow(relayUrl: string): Promise<void> {
  const httpUrl = httpBaseFromWsUrl(relayUrl);
  if (httpUrl === null) {
    ui.notifications?.error(`Invalid relay URL: ${escapeHtml(relayUrl)}`);
    return;
  }
  if (!tokenMayGoTo(relayUrl)) return;

  let pairData: { code: string; pairUrl: string; expiresAt: string };
  try {
    const res = await fetch(`${httpUrl}/auth/pair-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        worldId: game.world.id,
        worldTitle: (game.world as any).title ?? game.world.id,
        systemId: game.system?.id ?? '',
        systemTitle: (game.system as any)?.title ?? '',
        systemVersion: (game.system as any)?.version ?? '',
        foundryVersion: game.version ?? '',
        serverFingerprint: await getOrCreateServerFingerprint(),
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Failed to create pair request' }));
      ui.notifications?.error(`Pairing failed: ${escapeHtml(err.error || res.statusText)}`);
      return;
    }
    pairData = await res.json();
  } catch (err) {
    ModuleLogger.error('Failed to create pair request:', err);
    ui.notifications?.error(`Pairing failed: ${escapeHtml(err)}`);
    return;
  }

  // pairUrl is relay-controlled: open plain http(s) only. Fall back to a link if
  // the popup is blocked.
  if (/^https?:\/\//i.test(pairData.pairUrl)) window.open(pairData.pairUrl, '_blank');

  runPairPollDialog({
    title: 'Waiting for Approval',
    statusElId: 'rest-api-pair-status',
    httpUrl,
    code: pairData.code,
    pairUrl: pairData.pairUrl,
    requestNoun: 'Pair request',
    onApproved: async (statusData, finish) => {
      if (!statusData.pairingCode) return; // continue the poll until the code arrives
      finish();
      await exchangePairingCode(httpUrl, relayUrl, statusData.pairingCode);
    },
  });
}

/** Manual pairing: prompt for the code, then store the token and its pin in
 * client scope, and the clientId and the paired URL in world scope. */
async function startPairingFlow(relayUrl: string): Promise<void> {
  if (httpBaseFromWsUrl(relayUrl) === null) {
    ui.notifications?.warn(`The stored relay URL is not valid: ${escapeHtml(relayUrl)}. Enter a new URL.`);
    const newUrl = await promptForRelayUrl(DEFAULT_RELAY_URL);
    if (!newUrl) return;
    await game.settings.set(moduleId, SETTINGS.WS_RELAY_URL, newUrl);
    relayUrl = newUrl;
  }
  if (!tokenMayGoTo(relayUrl)) return;

  await DV2().wait({
    window: { title: "Enter Pairing Code" },
    content: `
      <p>Enter the 6-character code from your relay dashboard.</p>
      <div class="form-group">
        <input type="text" id="rest-api-pairing-code-input" maxlength="6"
               style="text-transform:uppercase;font-size:1.5em;text-align:center;letter-spacing:0.3em;width:200px;"
               placeholder="ABC123" autofocus>
      </div>
    `,
    buttons: [
      {
        action: 'connect',
        label: 'Connect',
        default: true,
        callback: async (_e: Event, _b: HTMLButtonElement, dialog: any) => {
          const input = dialog?.element?.querySelector('#rest-api-pairing-code-input') as HTMLInputElement;
          const code = (input?.value || '').toUpperCase().trim();
          if (!code || code.length !== 6) {
            ui.notifications?.error("Enter the 6-character pairing code.");
            return;
          }

          const httpUrl = httpBaseFromWsUrl(relayUrl);
          if (httpUrl === null) {
            ui.notifications?.error(`Invalid relay URL: ${escapeHtml(relayUrl)}`);
            return;
          }
          await exchangePairingCode(httpUrl, relayUrl, code);
        },
      },
      { action: 'cancel', label: 'Cancel' },
    ],
    rejectClose: false,
  }).catch(() => {});
}

/** Revoke this browser's token on the relay, then clear the local settings. */
async function unpair(): Promise<void> {
  const confirmed = await DV2().confirm({
    window: { title: "Unpair" },
    content: "<p>Remove this browser's connection to the relay?</p>",
    yes: { label: "Unpair" },
    no: { label: "Cancel" },
  });
  if (!confirmed) return;

  const currentToken = (game.settings.get(moduleId, SETTINGS.CONNECTION_TOKEN) as string) || "";
  // The token goes only to the pin of this browser, never to a world setting,
  // which an Assistant GM can write.
  const relayUrl = (game.settings.get(moduleId, SETTINGS.TOKEN_RELAY_URL) as string) || "";
  // The relay closes the live socket with 4002 at the unpair. Close it first, or
  // the manager reports a rejected token and opens this dialog again.
  if (currentToken) (game.modules?.get(moduleId) as FoundryRestApi | undefined)?.socketManager?.disconnect();
  if (currentToken && !relayUrl) {
    ui.notifications?.warn("The relay keeps the token of this browser. Revoke the token in the relay dashboard.");
  }

  // The relay drops the KnownClients entry too if this was the world's last token.
  if (currentToken && relayUrl) {
    const httpBase = httpBaseFromWsUrl(relayUrl);
    if (httpBase && !tokenMayGoTo(relayUrl)) {
      ui.notifications?.warn("The relay keeps the token of this browser. Revoke the token in the relay dashboard.");
    } else if (httpBase) {
      let revoked = false;
      try {
        const res = await fetch(`${httpBase}/api/self-unpair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: currentToken }),
          signal: AbortSignal.timeout(10_000),
        });
        // The relay answers 200 with `success: false` when its delete fails.
        const reply = res.ok ? await res.json().catch(() => ({})) : null;
        revoked = reply !== null && reply?.success !== false;
      } catch (err) {
        // Not fatal: clean up locally even if the relay never answers.
        ModuleLogger.warn("Self-unpair request failed (the relay is possibly offline):", err);
      }
      if (!revoked) {
        ui.notifications?.warn("The relay keeps the token of this browser. Revoke the token in the relay dashboard.");
      }
    }
  }

  // World settings (clientId, pairedRelayUrl) stay: other GMs still need them to
  // identify the world.
  await game.settings.set(moduleId, SETTINGS.CONNECTION_TOKEN, "");
  await game.settings.set(moduleId, SETTINGS.TOKEN_RELAY_URL, "");

  ui.notifications?.info("This browser is unpaired. Reload the page to close the connection.");

  showReloadPrompt('Unpaired', '<p>This browser is now unpaired. Reload now to disconnect?</p>');
}

/**
 * The dialog writes the relay identity of the world. Foundry `restricted: true`
 * on a settings menu means role 3 and up, and an Assistant GM must not repoint
 * the relay, thus the role check is here.
 */
function isFullGM(): boolean {
  if (game.user?.role === 4) return true;
  ui.notifications?.error("Only a Game Master can change the REST API connection.");
  return false;
}

/** The unified Connection dialog: status plus pair, unpair, edit URL, reset URL. */
export function openConnectionDialog(): void {
  if (!isFullGM()) return;

  const currentToken = (game.settings.get(moduleId, SETTINGS.CONNECTION_TOKEN) as string) || "";
  const currentClientId = (game.settings.get(moduleId, SETTINGS.CLIENT_ID) as string) || "";
  // The pin of this browser decides whether the module connects, thus the dialog
  // reports it. The world value covers a browser paired before the pin existed.
  const pairedUrl = (game.settings.get(moduleId, SETTINGS.TOKEN_RELAY_URL) as string)
    || (game.settings.get(moduleId, SETTINGS.PAIRED_RELAY_URL) as string)
    || "";
  const relayUrl = game.settings.get(moduleId, SETTINGS.WS_RELAY_URL) as string;

  const urlIsValid = httpBaseFromWsUrl(relayUrl) !== null;

  const statusHtml = currentToken
    ? `<span style="color:green;">Paired</span> (Client: <code>${escapeHtml(currentClientId || 'legacy')}</code>)`
    : `<span style="color:orange;">Not paired</span>`;

  const corruptedHtml = !urlIsValid
    ? `<p style="color:var(--color-text-hyperlink,#b33);"><b>⚠ The relay URL is not valid.</b> Use <b>Edit URL</b> to correct it, or <b>Reset URL</b> to restore the default.</p>`
    : "";

  // Normalizing keeps wss://host and wss://host/relay from showing a false mismatch.
  const urlMismatch = relayUrlChangedSincePairing(pairedUrl, relayUrl);

  const mismatchHtml = (urlIsValid && currentToken && urlMismatch)
    ? `<p style="color:var(--color-text-hyperlink,#b33);"><b>⚠ URL mismatch:</b> this browser is paired to <code>${escapeHtml(pairedUrl)}</code>, but the current relay is <code>${escapeHtml(relayUrl)}</code>. Re-pair to reconnect.</p>`
    : "";

  const content = `
    <div>
      <p><b>Status:</b> ${statusHtml}</p>
      <p><b>Relay:</b> <code>${escapeHtml(relayUrl) || '(none)'}</code></p>
      ${urlMismatch ? `<p><b>Paired to:</b> <code>${escapeHtml(pairedUrl)}</code></p>` : ""}
      ${corruptedHtml}
      ${mismatchHtml}
    </div>
  `;

  const buttons: any[] = [
    {
      action: 'browserPair',
      label: 'Pair',
      default: true,
      callback: () => { void startBrowserPairingFlow(relayUrl); },
    },
    {
      action: 'pair',
      label: 'Enter Code',
      callback: () => { void startPairingFlow(relayUrl); },
    },
  ];

  if (currentToken) {
    buttons.push({
      action: 'upgrade',
      label: 'Upgrade',
      callback: () => { void startBrowserUpgradeFlow(relayUrl); },
    });
  }

  buttons.push(
    {
      action: 'unpair',
      label: 'Unpair',
      callback: () => { void unpair(); },
    },
    {
      action: 'editUrl',
      label: 'Edit URL',
      callback: async () => {
        const newUrl = await promptForRelayUrl(urlIsValid ? relayUrl : DEFAULT_RELAY_URL);
        if (!newUrl) return;
        await game.settings.set(moduleId, SETTINGS.WS_RELAY_URL, newUrl);
        ui.notifications?.info(`The relay URL is now ${escapeHtml(newUrl)}.`);
        openConnectionDialog();
      },
    },
    {
      action: 'reset',
      label: 'Reset URL',
      callback: async () => {
        const confirmed = await DV2().confirm({
          window: { title: "Reset URL" },
          content: `<p>Reset to <code>${escapeHtml(DEFAULT_RELAY_URL)}</code> and clear all pairing data?</p>`,
        });
        if (!confirmed) return;
        await resetRelayUrl();
        openConnectionDialog();
      },
    },
    {
      action: 'close',
      label: 'Close',
    },
  );

  new (DV2())({
    window: { title: "REST API Connection" },
    position: { width: 560 },
    // This class keeps the footer buttons on one row and lets them shrink to
    // their labels (see style.scss).
    classes: ["rest-api-connection-dialog"],
    content,
    buttons,
  }).render(true);
}

/** ApplicationV2 stub so `game.settings.registerMenu` can open the dialog. */
export class ConnectionSettingsApp extends ((foundry as any).applications.api.ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "rest-api-connection-settings",
    window: { title: "REST API Connection" },
  };

  // Fully overrides render(), so the ApplicationV2 render pipeline never runs.
  render(_force?: boolean, _options?: any): any {
    openConnectionDialog();
    return this;
  }
}
