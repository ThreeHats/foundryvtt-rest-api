# Foundry REST API Module

**The Foundry VTT companion module** for the [Foundry REST API](https://github.com/ThreeHats/foundryvtt-rest-api-relay). It connects your Foundry world to a relay server, so external tools and automations can reach your game.

[![Discord](https://img.shields.io/badge/Discord-Join-5865F2?logo=discord&logoColor=white)](https://discord.gg/U634xNGRAC)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

---

## What Is This?

This module holds a WebSocket connection from your Foundry world to a relay server. The relay turns REST calls from your own applications into Foundry API calls, and sends the results back.

```
┌─────────────────┐      WebSocket       ┌─────────────────┐      REST API      ┌─────────────────┐
│   Foundry VTT   │ ◄──────────────────► │  Relay Server   │ ◄────────────────► │  Your App/Tool  │
│   + This Module │                      │                 │                    │                 │
└─────────────────┘                      └─────────────────┘                    └─────────────────┘
```

**Use cases:** custom dashboards, MIDI controller integration, Discord bots, Stream Deck triggers, and automated testing.

---

## Quick Start

### 1. Install the module

On the Foundry setup screen, open **Add-on Modules**, click **Install Module**, and paste this manifest URL:

```
https://github.com/ThreeHats/foundryvtt-rest-api/releases/latest/download/module.json
```

### 2. Choose a relay

- **Public relay:** create an account at [foundryrestapi.com](https://foundryrestapi.com).
- **Self-hosted:** see the [relay server documentation](https://github.com/ThreeHats/foundryvtt-rest-api-relay) to run your own.

### 3. Pair the world

Enable the module, then open the module settings and click **Manage Connection** in the **REST API Connection** row.

- **Pair** opens the relay dashboard in a new tab. Approve the request there, and the module stores a connection token.
- **Enter Code** takes a 6-character code from the dashboard instead.
- **Edit URL** points the module at a self-hosted relay before you pair.

Only a Game Master (role 4) can pair a world. The token is per-browser: each GM who wants to hold the connection pairs their own browser. One browser holds the connection at a time, and another GM takes over when that browser leaves.

### 4. Call the API

Create a scoped API key on the relay dashboard, then:

```bash
# List connected worlds
curl -X GET "https://foundryrestapi.com/clients" \
  -H "x-api-key: YOUR_API_KEY"
```

Each key carries a scope list, and the relay refuses any call outside it.

---

## Module Settings

| Setting | Default | Description |
|---------|---------|-------------|
| **Custom Client Name** | — | An optional label for this world in the relay client list |
| **Log Level** | `warn` | How much detail the module writes to the browser console |
| **Ping Interval (seconds)** | `30` seconds | How often the module pings the relay to keep the connection open |
| **Max Reconnect Attempts** | `20` | Retries after the connection closes, then one retry every 5 minutes |
| **Reconnect Base Delay (ms)** | `1000` ms | Wait before the first retry. Each later retry waits twice as long, up to 30 seconds |
| **Code Execution Permission Level** | `Game Master` | Lowest Foundry role that can run JavaScript through the API. Applies only to a request that names a Foundry user |
| **Allow Execute JavaScript** | off | Lets `POST /execute-js` run code with full GM rights |
| **Allow Macro Execution** | off | Lets `POST /macro/{uuid}/execute` run a macro with full GM rights |
| **Allow Macro Creation/Editing** | off | Lets the API create, update, or delete macros |
| **Notify on Execute JS** | on | Whispers the GMs each time the API runs `execute-js` |
| **Notify on Macro Execute** | on | Whispers the GMs each time the API runs a macro |

The three **Allow** settings are off by default. **Allow Execute JavaScript** and **Allow Macro Execution** let an API key run code with full GM rights, if the scope list of the key permits the call. **Allow Macro Creation/Editing** lets such a key store code in a macro. That code runs when the macro runs. Read the caution text in the setting before you turn one on.

The relay URL is not in this list. Use **Manage Connection** to set it.

---

## Security Notes

**Relay URL after an upgrade.** Each browser keeps its connection token and the relay URL that it paired with in client settings. A browser that has a token but no stored relay URL (a browser that paired before this module version) copies the world value of the paired relay URL one time, on its first load after the upgrade. An Assistant GM can change that world value. Thus, before that first load, an Assistant GM can set the relay that this browser sends its token to. After the first load, the browser uses only its own stored URL. The module whispers the GMs when the relay URL setting changes. If you do not trust your Assistant GMs, load the world one time as a full GM after the upgrade, or pair again.

**Compendium index.** The search index for compendium packs is in a world setting, thus every player client loads it. This adds no exposure. Foundry sends every world document and the index of every active compendium pack to every player client.

**Macros.** `POST /macro/{uuid}/execute` runs a macro on the client of the connected GM. Thus, when a request acts as a user who is not a GM, the module refuses script macros and chat macros. A chat macro would speak as the GM client.

---

## Project Ecosystem

| Component | Description |
|-----------|-------------|
| [**This Module**](https://github.com/ThreeHats/foundryvtt-rest-api) | Foundry VTT module (you are here) |
| [**Relay Server**](https://github.com/ThreeHats/foundryvtt-rest-api-relay) | Go server with the REST API and the WebSocket relay |

### Optional module integrations

Some endpoints get richer data when a companion module is present. Without it, the endpoint still answers from Foundry core.

| Module | Enables |
|--------|---------|
| Seasons & Stars / Simple Calendar / Calendaria | Calendar-aware `get-time`, `set-time-date`, and `advance-time` |

---

## Compatibility

- Foundry VTT v12 to v14
- Any game system. D&D 5e also gets system-specific endpoints.

---

## Links

- [API documentation](https://foundryrestapi.com/docs)
- [Discord community](https://discord.gg/U634xNGRAC)
- [Relay server repository](https://github.com/ThreeHats/foundryvtt-rest-api-relay)
- [Migration to 4.0.0](CHANGELOG.md#migration-to-400)

---

## License

MIT © [ThreeHats](https://github.com/ThreeHats)
