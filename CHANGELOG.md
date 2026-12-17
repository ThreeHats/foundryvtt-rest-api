# Changelog

All notable changes to the FoundryVTT REST API module are documented here.

## [4.0.1] 2026-12-17

### Fixed

- **More than one world in one browser**. The module now keeps one pairing for each world. Before, all worlds at one Foundry address shared one pairing in the browser. With relay 4.0.0 or later, each change of world then needed a new pairing. A copy of a world needs its own pairing. After the update, pair each world one more time if the module asks for it.
- **Connection menu on Foundry v12**. **Enter Code** and **Edit URL** now read the text that you enter. Before, **Enter Code** always asked for the code again, and **Edit URL** did not save.

## [4.0.0] 2026-12-09

### Migration to 4.0.0

- Module 4.0.0 needs relay 4.0.0. Update the relay first, then the module in each world.
  - Module 3.4.1 connects to relay 4.0.0 with no new pairing. The [relay migration guide](https://github.com/ThreeHats/foundryvtt-rest-api-relay/blob/main/docs/md/migration-v4.md) gives the limits of an older module and the relay changes.
  - Module 4.0.0 connects to a relay before 4.0.0, but two things do not work. That relay has no route for the new actions. It also sends no scope list with some requests, for example for a master key. The module then refuses the requests in the first line of [Breaking Changes](#breaking-changes).
- A key that writes a `User` or a `Setting` with the document actions needs `user:write` or `world:control`. Read [Breaking Changes](#breaking-changes).
- A key bound to an Assistant GM obeys the Foundry user rules. Read [Breaking Changes](#breaking-changes).
- The module API changed: `openConnectionDialog()`, `isRelayConnected()` and `getWebSocketManager()`. Read [Breaking Changes](#breaking-changes).
- A tool that writes a Region behavior that runs code needs a macro setting and a macro scope. A scene import tool and a scene sync tool are examples. Read [Security](#security).
- The module refuses `ws://` to a public host, also for pairing. Put TLS in front of the relay, set the `wss://` URL, then pair again. Read [Security](#security).
- `download-file` and `upload-file` refuse more paths, and `upload-file` refuses the source `public`. Read [Security](#security).
- A player-bound request is a request for a Foundry user who is not a GM. These requests have new rules for rolls, chat, document writes, scene reads, encounters, the dnd5e rolls, `give`, scene renders and sheets. Read [Changed](#changed) and [Security](#security).
- On dnd5e 5.x, the dnd5e roll actions make a chat card by default. Send `createChatMessage: false` to get no card. Read [Changed](#changed).
- The dnd5e `use-*` actions do not start the template placement. Send `placeTemplate` to make the template. The key then also needs the `canvas:write` scope. Read [Changed](#changed).

### Breaking Changes

- **An absent scope list no longer grants every scope**. The module refuses a request that needs a scope and has no scope list. This applies to a write of a Macro, a User, a Setting or a Region behavior that runs code. It also applies to `create-user`, `update-user`, `delete-user` and `placeTemplate`, and to `delete-folder` with `deleteAll` on a tree that holds a Macro. Relay 4.0.0 sends the list with each request. Before, the module made a scope check only for a Macro write, and only when the request had a list.
- **A write of a `User` needs the `user:write` scope, and a write of a `Setting` needs `world:control`**. This applies to `create`, `update`, `delete`, `apply-patch`, `increase` and `decrease`, with or without `userId`. Before, the module made no scope check for these classes.
- **A key bound to an Assistant GM obeys the Foundry user rules**. The user actions and the document actions refuse a role above its own and a change of `permissions`. They also refuse the password of a Gamemaster, and the create or delete of a Gamemaster. Before, an Assistant GM had the rights of a Gamemaster on these actions.
- **The Connection menu is for a full Game Master**. The same rule applies to `module.api.openConnectionDialog()`. Before, an Assistant GM could change the relay URL.
- **`module.api.getWebSocketManager()` changed**. Its `isConnected()` method and `module.api.isRelayConnected()` are true only after authentication. During the connect, `send()` keeps a message and returns `true`. It sends the message after authentication, or drops it when the connect fails. Before, `isConnected()` was true when the socket was open, and `send()` returned `false` until then. Now `onMessageType()` returns a boolean. It returns `false` for a type that an action of this module holds, and that handler stays. A new method, `offMessageType()`, removes a handler.

### Added

- **`fields` on the `entity` read**. Give a comma list or an array of dot paths, for example `name,system.attributes.hp,items.name`. The reply has only those paths, with `_id` and `uuid`. The limits are 50 paths and 200 characters for each path.
- **`hasPlayerOwner`, `ownerActive` and `assignedCharacter` on `search`**. They keep only the world documents that a player owns, that a connected player owns, or that are the character of a player. They apply before `limit`.
- **`path` on `create-folder`**. `Campaign/NPCs/Town` uses each folder that exists and makes the others. The reply has `path` and `created`. Give `name` or `path`.
- **Roll tables**. New actions: `tables`, `get-table`, `get-table-results`, `create-table`, `update-table`, `delete-table`, `reset-table` and `roll-table`.
- **World time**. New actions: `get-time`, `set-time`, `set-time-date`, `advance-time` and `advance-time-to`. The `pause-game` and `resume-game` actions pause and resume the game, and `world-info` gives `paused`.
- **Compendiums**. New actions: `list-compendiums`, `get-compendium-document`, `get-compendium-index` and `rebuild-compendium-index`.
- **`filter-documents`**. This action finds actors and items by their fields. It and `get-compendium-index` take `offset`, and return `total`, `offset`, `limit`, `returned` and `truncated`.
- **Journal pages**. New actions: `journal-pages-get`, `journal-page-get`, `journal-page-create`, `journal-page-update`, `journal-page-delete` and `journal-pages-reorder`.
- **Ownership**. New actions: `get-ownership`, `set-ownership` and `clear-ownership`.
- **Canvas and fog**. New actions: `set-door-state`, `trigger-ping`, `spawn-token`, `reset-fog`, `fog-reveal` and `fog-hide`.
- **Targets**. New actions: `get-targets`, `set-targets` and `clear-targets`.
- **Players**. New actions: `player-prompt-create`, `player-prompt-status`, `roll-request-create`, `roll-request-status` and `show-image`. The two status actions and the `prompt-response` hook event give `respondedById`, the ID of the user who answered. A GM can answer a player prompt for its one target, and the answer names that user. A GM cannot answer a prompt that has more than one target.
- **Actors**. New actions: `actor-summary`, `modify-hp`, `add-item` and `add-resource`.
- **`apply-patch`**. This action applies a JSON Patch (RFC 6902) to a document.
- **Exports**. New actions: `export-chat` and `environment-export`.
- **Encounters**. New actions: `update-initiative` and `reroll-initiative`. The `encounters` and `start-encounter` results give `currentCombatantId` and the `hp` of each combatant. A player-bound request gets `hp` only for an actor that the player can observe. The `start-encounter` result gives `failed`, a list of the `tokenUuids` entries that it did not add. The `add-to-encounter` result gives `rollError` when the initiative roll fails.
- **Combat events**. The events give the `hp`, `actorUuid`, `tokenUuid` and `playerOwned` of each combatant.
- **dnd5e `use-*` options**. The four `use-*` actions take `advantage`, `disadvantage`, `bonus` and `placeTemplate`. The `placeTemplate` option also needs the `canvas:write` scope.
- **dnd5e roll results**. The skill, ability check and saving throw results give `isCritical`, `isFumble` and the `dice`, for a caller that draws its own card.
- **Uploads in parts**. The module takes an upload from the relay in parts. Thus a file up to the relay `MAX_UPLOAD_SIZE_MB` (default 500) gets to a GM browser in Chrome. The relay sends `upload-file` with `transfer: "chunked"`, then `upload-file-chunk` messages, and `upload-file-abort` stops the upload. The module announces `features=upload-chunk-v1` when it connects to the relay.
- **Roll and chat visibility**. Roll events and the `roll`, `rolls` and `last-roll` results give `rollMode`, `whisper` and `blind`. Thus a consumer can skip private and blind rolls. Chat results and chat events give `blind` and `style`, and the chat delete event gives `whisper`, `blind` and `author`. When `roll` makes a chat message, the result `id` is the ID of that message.
- **`scene-screenshot` point of view**. The action takes `actorUuid` or `tokens`, to render the scene from the point of view of those tokens.
- **`scene-screenshot` of a scene that the GM client does not show**. This render has the background, the foreground and the visible tiles only. The result has `offscreen: true` and a `note`. A player cannot get it for a scene with token vision, because it has no fog.
- **GM notice flag**. The GM notice whispers have the flag `flags["foundry-rest-api"].notice`. These are the whispers for a setting change, `execute-js`, `macro-execute`, and relay connect and disconnect. A consumer that relays whispers can skip them.
- **`remove-effect`**. The result gives `removedEffectIds`, the IDs of all effects that it removed.

### Changed

- **`create` keeps the folder of `data`**. With no `folder` parameter, the `folder` of `data` applies when it is a folder of this world for that document class. Before, the document went to the root. A folder that is not valid gives the root and a `warning` in the reply. `folder` and `data.folder` accept `Folder.<id>`.
- **`create` with `override` no longer moves the document to the root**. A request that names no folder leaves the document in its folder.
- **Relay URL of a pairing**. The module keeps the relay URL of a pairing in this browser. It sends the connection token only to that URL. Before, it compared the relay URL with a world setting, which an Assistant GM can change. As before, a URL change keeps the token and stops the connection: put the old URL back, or pair again.
- **Relay hooks**. The `foundry-rest-api.relayDeferred` hook runs one time when the browser starts to wait for the connection. The `foundry-rest-api.relayDisconnected` hook also runs after a socket error and after `disconnect()`. Before, `relayDeferred` ran at each retry, and `relayDisconnected` did not run in those two cases.
- **"Reconnect Base Delay (ms)"**. The setting has a minimum of 250 ms. Before, the module used the value as set, and 0 gave reconnects with no wait.
- **Response and error texts**. "Encounter successfully ended" is now "Encounter ended", and "All chat messages have been deleted" is now "Deleted all chat messages". The text of many errors also changed. Do not compare the full text of an error.
- **`delete-folder` with `deleteAll`**. The action obeys the rule of each document class in the folder tree. Foundry lets a folder of one class hold a subfolder of another. Thus the module tests the full tree before it deletes.
- **`execute-js`**. The action no longer refuses a script that names `game.settings.set` and the module ID. That check was easy to avoid. The controls are the "Allow Execute JavaScript" setting (off by default), the role setting and the relay scope.
- **`give`**. With `itemName`, the action needs an exact name, as `add-item` does. It refuses a quantity that is not a positive whole number, or that is more than the source has. It adds the item to the target before it removes it from the source. Thus a failure does not lose the item.
- **`remove`**. The action refuses a quantity that is negative or not a whole number. Before, a negative quantity added to the stack. The `itemUuid` value can also be the ID of an item on the actor.
- **`move-token`**. An animated move refuses a path of more than 50 waypoints, which ran past the relay timeout.
- **`chat-send` speaker**. The `speaker` value can be an Actor ID, an Actor UUID or a Token UUID. A Token UUID speaks as that token. A `speaker` that is a different document gives an error. Before, such a message got a different speaker.
- **`roll` flags**. In the `roll` result, `isCritical` and `isFumble` read only the d20 dice that count. Before, a 1 on a d6 was a fumble, and an 8 in a `1d8` roll was critical.
- **Combatant order**. The `encounters` and `start-encounter` results give the combatants in initiative order, thus `combatants[turn]` is the active combatant. Before, the list was in creation order.
- **`start-encounter`**. The action rolls the initiative before it starts the combat. Thus the first turn is the top of the order, and the start event has the combatants. The action adds only Token UUIDs, and it deletes the new encounter when the start fails.
- **Combat events**. In the events, `defeated` is also true when the actor has the defeated status, as in the `encounters` result. Before, the events gave only the combatant flag.
- **Status effects**. Apply and remove of a status effect use `actor.toggleStatusEffect`. Remove clears each effect that has the status.
- **dnd5e chat cards**. The dnd5e roll actions make a chat card unless `createChatMessage` is `false`. Before, the dnd5e 5.x path made a card only for `true`. The relay docs always gave `true` as the default.
- **dnd5e actions that make no roll**. A dnd5e roll action that makes no roll gives an error. This applies to `skill-check`, `ability-check`, `ability-save`, `death-save` and `concentration-save`. A death save above 0 HP, or with 3 successes or failures, says that the actor makes no death save. Before, the result was a success with no `total`, and `concentration-save` then removed the concentration effect.
- **dnd5e `use-*` and templates**. The actions do not start the template placement on the GM canvas. Thus the request does not wait for a click. Send `placeTemplate` to make the template. Before, an item with an area showed the placement preview to the GM.
- **dnd5e `use-*` rolls**. With dnd5e 4.x on Foundry v12, the actions roll the attack with no dialog, and the result has `roll`. Before, only Foundry v13 and later did this. For a check activity, the actions also roll the check, and the result has `roll`. Before, the module made only the card with the roll button.
- **Capture scale**. The `sheet-screenshot` action and the interactive session use a `scale` of 4 at most.
- **Player scene images**. A player-bound `scene-screenshot` works for the active scene, the scene that the player views, and a scene with LIMITED or more. On a scene with token vision, a player-bound `scene-raw-image` needs OBSERVER.
- **Player `get-canvas-documents`**. A player-bound request also reads the active scene at scene permission NONE. Foundry shows that scene to every player.
- **Token detection**. On a scene with token vision, a player-bound `get-canvas-documents` for `tokens` gives only the tokens that the player can detect. The module tests each detection mode of each vision token of the player. A vision token is not hidden, and the player can observe its actor. The test applies the range, the vision angle, the walls, and the invisible, blind and burrow statuses. For light perception, the target must be in light. The test uses only the center of the target, and it ignores the rules of a game system. For a scene that the GM client does not show, the player gets only their vision tokens.

### Fixed

- **Disconnect notice**. After a WebSocket error, the GM got no disconnect notice and no whisper when the live connection then closed. The module now sends them.
- **Reconnect**. The module gave up reconnecting for the life of the page. A socket error during a close could open a second connection.
- **Second tab**. When a second tab of the same GM took the relay connection, the first tab never connected again. The first tab now waits and takes the connection when it is free.
- **GM takeover**. When a GM left, no other GM took the relay connection, because Foundry has no `userDisconnected` hook. The module now uses `userConnected`.
- **Auth timeout**. An auth timeout from the relay deleted the connection token. The module now keeps the token and connects again.
- **IP allowlist**. When the IP allowlist of a connection token refused the browser, the module deleted the token. It then asked for a new pair. A new pair gets the same allowlist. Now the module keeps the token and does not reconnect. It tells the GM to add the IP address to the allowlist in the relay dashboard.
- **Setting change notice**. Each client posted the notice, thus the GMs got more than one. Now only the client of the user who made the change posts it, and it names that user. The first write of a setting also gives a notice. The notice now also covers `pairedRelayUrl`, `clientId`, `serverFingerprint`, `allowMacroWrite`, `codeExecutionPermission`, `notifyOnExecuteJs` and `notifyOnMacroExecute`.
- **`scene-activate` event**. The event never came, because Foundry has no `activateScene` hook. The module now sends it from `updateScene` and `createScene`.
- **Encounters with no linked scene**. For each token, `remove-from-encounter` gave "No combatant found for this entity". With `selected`, `add-to-encounter` added a token again. The module now uses the scene of the combatant. If the combatant has no scene, it uses the encounter scene.
- **`last-round`**. An error had the wrong message type, thus the caller waited for the relay timeout. The caller now gets the error.
- **`roll` with `whisper`**. The action now makes a message for the given users only, on each Foundry version. An entry can be a user ID or a user name, and an unknown entry gives an error. Before, the default roll mode of the GM decided, and the module did not check the list.
- **`chat-send` with a number `chatType`**. The action wrote the number to `type`. It now writes it to `style`, and the `chatType` filter of `chat-messages` reads `style` for a number.
- **Interactive sessions**. A session that failed before its first frame left the sheet open on the GM screen. The failure now closes the sheet and removes the injected styles. A failed frame capture after an input left each queued input with no answer until the relay timeout. The module now answers each one with `interactive-session-error`, and the session stays open.
- **Uploads**. Large uploads no longer stop after 10 seconds in the GM browser. The GM browser also uses less memory to decode an upload. Some Foundry builds resolve a browsed file path to its parent directory. There each upload without `overwrite` failed with "File already exists". The module now looks for the exact file name in the parent directory. When Foundry refused a file, `upload-file` reported success with a path that did not exist. It now gives the error.
- **`measure-distance`**. The fallback reported a pixel distance with the grid units. It now converts pixels to grid units. For a scene that the GM client does not show, the action used the grid of the scene in view. It now uses the grid of the scene of the request.
- **`move-token`**. With `animate: false`, the token still animated on Foundry v13 and later. With a `sceneId`, the action could move a token of a different scene. It now gives an error for such a token.
- **`update-scene`**. The action reported success when Foundry refused the data. It now gives the error.
- **`scene-raw-image`**. When the image URL gave an HTTP error, the result had the error page as `imageData`. The action now gives an error. When the GM browser cannot fetch the image, the result has `src` and a `warning`.
- **`delete`**. The action accepted a uuid that does not resolve, and reported success. It now gives "Entity not found".
- **`select`**. The action failed on Foundry v14, which removed the bare `getProperty` global. It read the active scene, and reported tokens that the canvas did not have. It now reads the scene that the GM client shows, and reports only the tokens that it selected.
- **`search` with `ownedByUserId`**. A value that names no user now gives the error "User not found". Before, the action applied no owner filter and returned each match.
- **`give`, `remove` and `kill`**. The `give` action added a `system.quantity` field to an item that has no quantity. Now an item type that does not stack moves as one item. A second `kill` on the same token removed the dead effect. Now `kill` always sets it, and it tries the hit point path of the game system first.
- **Status effects in dnd5e**. On Foundry v13, one apply of a status effect made two effects.
- **`attune-item`**. With dnd5e 3.2 or later on Foundry v12, the action wrote a number to `system.attunement`. It now writes `system.attuned`.
- **Results that JSON cannot hold**. For such a result, `execute-js` and `macro-execute` sent no answer. They now give `result: null` and a `warning`.

### Security

- **`search` for a player-bound request counts only what the player can see**. Before, documents that the player cannot see took places in `limit`, thus the result could be shorter than `limit`. This applies also to compendium entries and to embedded documents.
- **Any player could drive the relay connection**. The module ignored the sender id on its Foundry socket channel. Thus a player could send any message on the relay socket of the GM. Now the module answers a delegated request only from a full Game Master. It sends the result only to that user. It refuses a `ws-send-and-wait` for a response type that an action of this module holds.
- **A document write could raise a player to Gamemaster**. The `create`, `update` and `delete` actions applied only an OWNER test, and a player owns their own `User`. The `increase` and `decrease` actions wrote any attribute path, `User.role` included. Now a player-bound request cannot write a `User` or a `Setting`. For each caller, `increase` and `decrease` refuse the path `ownership`, the `role`, `permissions` and password fields of a `User`, and the value of a `Setting`.
- **A Region behavior that runs code obeys the macro rules**. A write that stores or changes a behavior of type `executeScript` needs the "Allow Macro Creation/Editing" setting and the `macro:write` scope. A behavior of type `executeMacro` needs "Allow Macro Execution" and `macro:execute`. The same rules apply to a behavior that turns one of these on. The module refuses such a write for a user who is not a GM. This applies to `create`, `update`, `apply-patch`, `create-scene`, `update-scene`, `create-canvas-document` and `update-canvas-document`. A delete needs no rule. Before, these actions stored the behavior with no macro rule.
- **Several actions ignored the Foundry user they claimed**. The `roll`, `chat-send`, `modify-currency`, `prepare-spell`, `measure-distance` and scene-image actions ran no permission test. Now a player-bound `roll` or `chat-send` needs OWNER on the `speaker`, and the player is the author of the roll message. A player-bound `measure-distance` finds only the tokens that `get-canvas-documents` gives to that player. A player-bound `macro-execute` gets an error, because each macro runs on the GM client.
- **Player-bound writes obey the Foundry rule for that user**. This applies to `update`, `delete`, `apply-patch`, and `create` with `override`. For example, a player cannot delete an owned Actor on Foundry v13 and v14. The result of such a write gives the document as the `entity` read gives it to that player. Before, the rule was OWNER, and the result had the full document.
- **GM-only keys**. A player-bound request cannot change the top-level keys `ownership`, `_id` or `_stats`. It also cannot change the author of a chat message, a drawing or a template. This applies to `update`, `apply-patch`, `increase`, `decrease`, and `create` with `override`. An embedded document in the data can hold its own `_id`.
- **Scene reads**. For a player, `get-canvas-documents` leaves out walls, notes on hidden entries, GM-only regions and hidden documents. A player keeps the hidden drawing or template that the player made. The `get-scene` action gives the same view. The same is true for the `entity` read of a Scene or a scene document, and for `structure` with `includeEntityData`. Before, a player who could read the scene got each embedded document.
- **Token data**. For a player with no OBSERVER on its actor, a token in `get-canvas-documents` and `get-scene` has no `delta` and no `flags`. The `delta` holds the actor data of an unlinked token.
- **Journal pages and compendiums**. For a player, `entity` and `structure` give only the journal pages that the player can read. The `structure` and `contents` actions leave out a compendium that Foundry hides from that player.
- **Player scene renders**. A player-bound scene render always uses the tokens of that player. It no longer gives the full GM view when the player has no token that can see. It hides hidden tokens, tiles, drawings and templates, GM-only notes, and the names and bars that the player cannot see. With `hideOverlays`, the fog and the vision stay. The image has no explored fog: an area out of the current vision is black. With token vision, the render gives an error when the GM client cannot select the tokens of the player.
- **Sheets**. A player-bound `interactive-session-start` needs OWNER on the actor, because the input goes into the sheet with GM rights. Before, OBSERVER was sufficient. A player-bound `sheet-screenshot` still needs OBSERVER, and its image shows the sheet as the GM sees it. For a player, the two actions do not use `selected`, which is the GM selection.
- **dnd5e rolls and details**. A player-bound `skill-check`, `ability-check` or `ability-save` needs OWNER on the actor. Before, LIMITED was sufficient. With LIMITED, `get-actor-details` now gives `limited: true` with the name, the type and the image only.
- **dnd5e `use-*` items**. The four `use-*` actions refuse an `abilityUuid` of an item that is not on the named actor, for each caller. To use a world or compendium item, add it to the actor first.
- **`give`, `remove` and `search`**. The `give` action no longer copies items that a player-bound request cannot see, and its errors do not name hidden items. The `remove` action deleted an item of a different actor. A `search` for a player returned a hit that did not resolve, with no permission test.
- **Rolls and chat**. The `rolls` and `last-roll` actions no longer give private or blind rolls to a player-bound request. The `chat-messages` action no longer gives a player their own blind roll.
- **Encounters**. For a player-bound request, `turn` in `encounters` is the position in the list that the player gets. It is `null` while a hidden combatant has the turn. With `rollInitiative`, a player-bound `add-to-encounter` rolls only for the combatants that it added.
- **`ws://` to a public host**. The module refuses it, because the connection token would go in plaintext. This also applies to pairing. Local, LAN, Tailscale and Docker hosts still work. Before, the module gave a warning and connected.
- **`download-file`**. The action fetched any URL that the caller gave, inside the browser and network of the GM. It now fetches only from the Foundry server and its S3 endpoint. It refuses the files of other worlds, the world database folder and the database files of compendium packs. It also refuses a path with no file extension. On a Windows host, a colon in a name cannot avoid these checks. The same is true for a dot or a space at the end of a folder name.
- **`upload-file`**. The action refuses a path that leaves the source root, or a write into `modules` or `systems`. In `worlds`, it permits only a subfolder of the current world that is not `data` or `packs`. It compares a path segment without the dots and spaces at its end, as a Windows host does. It also refuses a colon in a path segment or in the file name. It refuses the source `public`, and a source that the Foundry server does not list.
- **HTML escapes**. Relay text reached HTML sinks unescaped, in the WebSocket close reason and in `transfer-result`. The macro whisper and the setting-change notice now escape the macro name, the UUID and the setting name. The `formattedMatch` field of `search` is HTML, and it now escapes the document name.

## [3.4.1] 2026-07-01

### Fixed
- **D&D 5e rolls on the dnd5e 5.x system (Foundry v14)**: skill checks, ability checks, ability saves, death saves, and concentration saves came back with no `total` — and death saves threw internally (`Cannot read properties of undefined (reading 'target')`) — because the calls used the dnd5e 4.x dialog shape (`dialog.options.advantageMode`), which dnd5e 5.x no longer honors (it returns an un-evaluated roll). Rolls now branch on the **dnd5e system version** rather than the Foundry version (dnd5e 5.x runs on both v13 and v14): the 5.x path puts advantage/disadvantage in the roll config, skips the dialog with `configure: false`, and sets `message.create` explicitly. The dnd5e 3.x (positional) and 4.x paths are unchanged, so v11–v13 behavior is untouched. Verified end-to-end against Foundry v12, v13, and v14, with and without midi-qol.


## [3.4.0] 2026-07-01

### Added
- **Attack & damage roll results from `use-ability`** (D&D 5e, Foundry v13): using a weapon/ability that has an attack now captures and returns the attack roll (`roll`: `total`, `formula`, `isCritical`, `isFumble`, and per-die `dice`) and the damage rolls (`damageRolls[]`: `total`, `formula`, `type`, `isCritical`, `dice`). Works both with **midi-qol** active (driven through its fast-forward roll pipeline, with pre-roll failure reasons such as out-of-range surfaced as errors) and on the native dnd5e roll pipeline. Features/spells/items with no attack still resolve as before.
- **Target by name in `use-ability`**: a `targetName` is matched (case-insensitive) against token or actor names on the active scene when no `targetUuid` is given.
- **Combatant names in combat events**: combat SSE events now include each combatant's `name` and the combat's `started` flag; `combatant-add`/`combatant-remove` events include `name`; the combat `end` event includes the final `round`. Combatant lists are built from `combat.turns` (initiative-sorted) instead of `combat.combatants` (creation order).
- **`scene-activate` event**: the scene channel now emits `scene-activate` (with the scene `name`) when a scene is activated.
- **Per-player screenshot perspective** (`scene-screenshot`): an optional `userId` renders the screenshot from that player's vantage — fog-of-war/vision — by temporarily controlling that user's owned tokens, restoring the prior token selection afterward (including on error).

### Changed
- **Combat turn/round tracking now uses the `updateCombat` hook** (filtered to turn/round changes) instead of the separate `combatTurn`/`combatRound` hooks. On Foundry v13 those only fired at round boundaries, so within-round turn advances were missed; the "Begin Combat" transition is still handled by `combatStart`.

## [3.2.0] — 2026-06-03

### Added
- **Server fingerprint**: a stable random ID is generated per world on first pairing, stored as a world-scoped setting, and sent to the relay so the same server is re-identified on re-pair — even when world ID slugs collide across different servers.
- **`server-url` action** (`world:info` scope, GM only): returns `{ publicUrl: window.location.origin }` as a fallback for relays that have no stored `publicUrl` for the client.
- **Full sync** (`create` action): a `fullSync` flag threads into Foundry's document options so receiving servers can skip re-syncing (enabling bidirectional sync without loops) and triggers embedded-document reconciliation (see Fixed).
- **Folder UUID preservation** (`create-folder`): optional `folderId` creates the folder with that exact `_id` (idempotent when it already exists), so folders synced between servers share UUIDs instead of duplicating.
- **`create-user` `character` field**: optionally links a player character at creation; accepts a bare actor `_id` or `Actor.<id>` UUID.
- D&D 5e: `spells` now includes per-level `spellSlots` (incl. Warlock Pact Magic); `stats` adds `initBonus`, `deathSaves`, `encumbrance`, and `currency`; `biography` adds `trait`, `ideal`, `bond`, `flaw`, `notes`, `journal`, and `goals`; `features` includes `subclass` items.

### Changed
- All `Dialog`/`FormApplication` usage replaced with `DialogV2`/`ApplicationV2` (available since Foundry v12 — no compatibility break).
- Pairing and connection dialogs simplified: shorter titles, one-line descriptions, trimmed button labels, and a compact status summary instead of verbose per-button text.

### Security
- **Connection dialog XSS**: relay-controlled values (clientId, relay and pairing URLs) are HTML-escaped before rendering, and link/`window.open` targets are restricted to plain `http(s)` — a malicious or compromised relay could previously inject script that ran whenever the GM opened the dialog.
- `server-url` enforces a local GM check rather than relying solely on relay-side scope enforcement.
- The `create` handler's update-in-place path now requires modify/ownership rights on the target document, not just the `*_CREATE` right.

### Fixed
- **Update-in-place** (`create` with `override: true`): an existing document is now updated in place instead of attempting `create()` with `keepId` (which threw) — and the path triggers whenever the incoming `_id` exists, so overrides no longer silently create duplicates with fresh ids.
- **Embedded documents now removed during full sync**: with `fullSync`, embedded docs absent from the incoming data are deleted after the update (fixing effects/items/journal pages lingering on the target server). Embedded collections are derived per-document from Foundry's `metadata.embedded` (so Scenes resolve correctly), and the reconcile skips failed updates, arrays without resolvable ids, and system-derived docs to prevent data loss.
- DialogV2 fixes across the connection UI: button icons render correctly on v12; the Connection dialog footer fits on one row; "Edit URL" / "Enter Code" inputs are read from `dialog.element` (manual relay-URL editing and code entry were silently broken); the dialog gets its intended width and Enter activates "Pair"; saving an empty relay URL shows the validation message instead of closing silently.
- **Unpaired-browser probe**: when the relay is unreachable or returns a transient error, the module stays silent instead of falsely reporting "connected via another GM's browser" or popping the pair dialog.
- `serverFingerprint` persistence is awaited, so a racing save can no longer mint a second fingerprint.

---

## [3.1.0] — 2025

### Added
- Foundry v14 compatibility
- Region support (Foundry v13+ scene regions)
- Improved D&D 5e endpoint coverage
- Improved search index integration

---

## [3.0.3] — 2025

### Fixed
- Spammy disconnection notifications reduced
- WebSocket disconnection handling improvements
- File upload handling improvements

---

## [3.0.0] — 2025

### Added
- Scoped API key permission system
- World pairing flow (replaces direct API key sharing)
- Notification system
- Playlist endpoints
- User management endpoints
- Scene image endpoints
- Experimental interactive sessions
- Foundry-level permission filtering
- Canvas, chat, scene, and roll subscription endpoints
- Hardened security model
