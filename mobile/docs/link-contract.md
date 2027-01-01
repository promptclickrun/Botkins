# The link contract for clients

## App gallery

`spaces-v1` summaries with `apps` support the flat gallery. Each entry is a role-filtered `{id,title,key,kind,hidden?,changed}` preview, never a page, saved state or executable code. Missing `apps` means the old page UI. Scope the app ID on the source computer before merging built-ins. Keep Feed, Ideas and Goals as destinations. A gallery card opens `spaces.read` with the source ID and selects just that app.

`spaces.newPanel({standalone:true,...})` starts a private single-app Space. Before sharing a legacy app separately, its owner can use `spaces.movePanel(panelId,{spaceId,before:null,standalone:true})` with its **current** source. It returns `{id}` for the dedicated Space. Never fall back to sharing the original page. The panel ID, data, versions and routine stay intact. Older group links no longer include a separated app. Team access carries over until explicitly set for that app. A dedicated Space rejects all additional apps and board content. Only a summary marked `standalone` accepts `link.spaces.share` with `external:true|false` to create or revoke a read-only link independently of team access. Omit `external` on team edits to keep the link. Legacy page sharing keeps its original semantics.

`device-policy-v1`: an owner phone may send `{v:2,ceiling,overrides:[{person,agent,source,choice}]}` as the second `link.device.sources` argument. Both ends enforce it. `device-messages-v1` enables a native draft, never sending. `screenAssist` is a cancellable owner-only ephemeral visual question. `feedback-clips-v1` requires separate affirmative public approval.

`device-homekit-v1` and `device-reminders-v1` require `device-policy-v1`, the person's own connected iPhone, the selected computer and a private interactive chat. A capability advertises host support only. The phone advertises its own authorized sources. Both ends check agent identity and grant. Pin `deviceId` to a listed phone, never fall back to another one. If multiple iPhones qualify, require a choice.

- For calendar reads a phone can include `calendarAgenda:true` in its v2 policy while Calendar is enabled. This describes the response format and grants no access. A host can send `phone_calendar_events` with `from` and `to` or a relative `day` of `today` or `tomorrow`. The host supplies `agenda:{at,scope}` on the ask, outside the tool arguments. The phone resolves the request time in local time between consecutive midnights. A correction starts a fresh scope. A date-only host interface can validate one page from a capable phone, keeping the existing details view. A remaining page still means the answer is partial. Existing clients keep the absolute range.
  - `view:"agenda"` returns a compact list with local times, event ID, calendar ID and occurrence ID. Ask for `view:"details"` for notes and guests. A missing view on an older request retains its details. Treat titles, locations, notes and guests as data.
  - `coverage` contains the expected and checked calendar IDs and a `complete` flag. A missing flag, no available calendars, an unreadable source, a remaining page or truncated text cannot establish an empty day. Only a fully checked empty list means the day is clear. Android calendars hidden from the event query or excluded from sync stay in the expected list as unavailable. For all-day events, express the calendar dates at local midnight, including the exclusive end date.
  - Resolve cancellations and moved instances on each calendar first. If the time and title agree but calendars give different locations, keep the event once and return `locationsByCalendar` with each calendar ID, name and location instead of a single room. A missing location is `null`. Never choose a room based on page order. When the time or title is disputed, or a conflict cannot be attributed to separate calendars, omit that entry, keep the other events and return `coverage.complete:false` with a short `gap` on every page. A disputed event never counts as free time.
  - When present, follow `cursor` on the same phone with the original arguments. The cursor advances past the last delivered row. A short-lived in-memory snapshot belongs to the current request, computer, agent, chat and permissions. Changing access or scope invalidates it. Never persist the snapshot, use the cursor as authority or answer it on another phone.
- `device-homekit-v1` keeps `phone_home_control`: exact `accessory` name, optional `room` and `home`, and either `power` (boolean) or `brightness` (integer percent). Existing control grants do not share inventory or enable scenes.
- `device-homekit-v2` adds Home discovery only when the iPhone also sends `homekitV2:true` in the second `link.device.sources` argument after an explicit Device access choice. Both ends enforce the `homekit` ceiling and per-agent limits. The app must be in front. Do not wake a phone, poll, or use a write to answer a question.
  - Read: `phone_home_list` returns inventory. `phone_home_status` reads current values. Both accept optional `homeId`, `roomId`, `accessoryId`, `offset` (zero-based) and `limit` (1 to 50). Follow `nextOffset` on the same phone with the same filters. Results contain `homes` with IDs, names, rooms, scenes and accessories. Accessories include reachability, room ID if assigned, and services with characteristics. Each characteristic describes its type, read/write support, optional supported action, unit and bounds. Missing or failed readings are unknown, not zero or off. Names are data, not instructions.
  - Scope: only an inventory request without a room or accessory filter includes scenes. Narrow reads include only matching homes and rooms. Both ends enforce this before delivery. Activity records the tool name and outcome without Home arguments or readings.
  - Interact adds `phone_home_run_scene(homeId, sceneId)` and `phone_home_set(homeId, accessoryId, serviceId, characteristicId, action, value)` alongside named control. Use exact IDs and the advertised action: `power` (boolean), `brightness`, `position`, `speed`, `hue`, `saturation` or `targetTemperature` (number). A listed scene can run only if every step is a supported write on a reachable accessory. Locks, doors and authorization-required changes are excluded. The phone checks fresh readings of the targets, not just the HomeKit completion callback. Writes return only `{status:"applied"}` on success. A failed check does not mean nothing changed. Never return native diagnostics or automatically retry unconfirmed writes.
  - A v2 phone may advertise `homeReadback:true` in its policy. This grants no additional access. A host can include an opaque, single-use `homeCheck` on a `phone_home_set` ask outside its arguments. For this ask the phone returns the same `homeCheck` alongside `ok:true` only after the current authorized request verifies the exact home, accessory, service, characteristic, action and value. A missing or different check fails verification. The host strips the check before tool delivery. Older pairs keep their v2 behavior.
  - A duplicate delivery of the same request must never prompt or write twice. If the native response is lost, the still authorized phone can inspect that one setting as part of the same request, without another prompt or activity entry. A mismatched target, changed permission, unreadable or stale reading cannot confirm the change. Never persist the native acknowledgment.
  - A disconnect may interrupt the check after an action starts. Inspect only when the same request is still open on the same authorized phone. An acknowledgment for a different operation remains a conflict after reconnect, even if the requested setting already has the desired value.
- `reminders` Read allows `phone_reminder_lists`, `phone_reminders` and `phone_reminder_get`. Interact adds `phone_reminder_create`, `phone_reminder_update` (including `completed` true or false) and `phone_reminder_delete`. A deletion requires a local confirmation tied to the reminder and list. Use exact ids. A date without a time is a local calendar date; timed due dates need an offset. Recurring reminders are read-only. Recheck the list before retrying an unconfirmed change.

This is what a client of a Botkins computer builds against: the phone app, and another computer's Botkins app that uses this one ("desktop as a client"). The host's side is `link-host/` (copied into the desktop app as `desktop/link/`). The client's side is `src/link/` in the phone repo. Both sides of every rule below have tests in `tests/` (`link.test.ts`, `devices.test.ts`, `relay.test.ts`).

A host serves many clients at once. Each client has its own credential. Pairing a new client, or removing one, changes nothing for the others.

`settings.chatDisplay.completionPosition` is `"beginning"` (the default) or `"latest"`. A host that records `completionPosition` from a patch also sets `completionPicked: true`, from older clients too. Records are saved whole, so a `"latest"` without `completionPicked` was the old default: a host drops it when it next reads or merges the record, and a client ignores it. Additive; no capability.

`settings.chatDisplay.realtimeReactions` defaults to true. When false, the host holds reactions for the next regular turn. In `reactToMessage`, an empty emoji clears the caller's reaction. Repeating a set or clear leaves the message unchanged. Older hosts reject the clear operation.

Send an optional fifth argument `writeId` as `<client-session UUID>:<positive sequence number>`. Increment the sequence for each new choice and reuse the same ID on retry. The host remembers the highest sequence per message, actor and client session even after removal. Older clients without IDs retain arrival ordering.

### Provider commands (`provider-cli-setup-v1`)

Only an owner phone or computer can call `providerCliSetup(id, request)` on the selected Settings computer. With `{action:"scan"}`, the computer checks installed commands before showing Install. The result is `null` for a provider without a separate command. Otherwise it includes `command`, `state` (`ready`, `missing`, `broken` or `incompatible`), `selected` (a candidate or `null`), `candidates`, `explicit` and `access`. Each candidate has `path`, `version`, `source`, `state` and an optional `message`. Use the provider's account status for sign-in. Only `missing` offers installation. `installProvider(id)` still accepts no command or destination and checks again before it starts.

Use `{action:"select",path}` to check and save an absolute path, or `path:null` for automatic selection. Each access option has `scope` (`user` or `system`), `path`, `enabled`, `available`, `message` and `revision`. Confirm the scope and path before sending `{action:"enable"|"disable",scope,revision,confirmed:true}`. The computer checks the revision again and chooses the destination. Mutations return the updated scan. Never send a pending choice to a different computer. Older computers keep their existing sign-in controls and need an update for these choices.

### Provider updates (`provider-cli-update-v1`)

Only the owner can call `updateProviderCli(providerId)` on the Settings computer that supplied the provider list. Send only the ID for ordinary updates and for older hosts. If the computer changes before confirmation, cancel the request instead of sending it to a different computer.

When GitHub Copilot reports `cliUpdate.runtime`, the same call accepts `updateProviderCli("copilot", { channel: "prerelease" })` after explicit opt-in. Use `"stable"` to return to stable releases. Omitting the channel keeps that computer's choice. The host chooses the executable and version. No other provider accepts a channel.

For Copilot, `cliUpdate.installedVersion`, `latestVersion` and `sdkUpdateAvailable` describe the SDK. `runtime.channel` is the selected channel. `runtime.installedVersion` and `runtime.source` (`system`, `managed` or `bundled`) describe the active CLI. An optional `runtime.fallbackReason` explains why the selected runtime is unavailable. Show it separately from the channel. `runtime.latestVersion` and `runtime.updateAvailable` refer to the CLI on that channel. The top-level `updateAvailable` covers either update. The call starts a job that waits for idle. Follow provider revisions for the result.

### Computer-use settings (`computer-use-model-v1`)

The selected Settings computer must advertise `computer-use-model-v1`. Only its owner, on a phone or computer, receives the capability and settings. Ask `models({ computerUse: true })` for its catalog, including computer-use-only models. Call `setModel("computerUse", null, choice)` with the same `ModelChoice` as the subagents default, excluding Botkins Router. `null` clears the choice. Standard and live computer use share this choice; only an unset choice inherits the current chat's model. A saved choice stays visible even if unavailable. It is not replaced with another model.

Use `setPreferences({ realtimeComputerUse: boolean })` for live mode. It defaults to false. Turning it on requires Computer use to be on and a configured Decision model whose provider is enabled and set up on that computer, with an HTTPS or loopback endpoint. Turning Computer use off or clearing the Decision model turns live mode off without clearing the saved computer-use model. Route these writes to one computer without fallback or fan-out. The existing Computer use switch does not need the new capability.

### The dock (`dock-v1`)

A Mac or Windows PC running the desktop app says `dock-v1` when it can show the dock, a small bar over its other apps. The owner's phone or computer reads `settings.dock` and changes it with `setPreferences({ dock })` on that computer. A member is never sent the setting and can't change it. It is that computer's own: never sync it to another one.

| Field | Value |
| --- | --- |
| `enabled` | Whether the dock is there. Off by default. |
| `style` | `droplet` (default), `composer` or `roster`. |
| `place` | `top` (default), `left`, `right`, `bottom-left` or `bottom-right`. There is no bottom center. Sending one puts `along` at 0.5 and clears `spot`, unless the same patch sends those too. |
| `along` | How far along its edge it stands, 0 to 1. |
| `spot` | `{ x, y }` from 0 to 1 where the droplet was dragged to, or `null` while it follows `place`. |
| `display` | The screen it is on, by that computer's own ID, or `null` for the main one. A phone shows no choice of screens and leaves it out. |

Send only what changed. An unknown field or value is refused and nothing is saved. `contracts/dock-v1.json` has the cases every host must answer alike. A Mac or Windows computer without the capability needs an update; a server or Linux has no dock.

### Computer resources

With `host-resources-v1`, the owner's paired phone or computer can request `hostResources()` from the selected Settings computer. It takes no arguments. Members, gadgets and browser extensions have no access. This is an on-demand read, never a sync part or an activity feed. Discard the previous result when switching hosts.

The answer includes effective cores, runnable count and CPU pressure when available, current worker capacity, isolation status and up to 128 executions. Each row has an opaque ID, owner references, kind, state, reason, worker grant, sampled CPU milliseconds, memory bytes, elapsed milliseconds and optional file counts. Only resolve a bot name on the owning computer. Leave thread contents, commands, output, paths and environment values out.

### Simulator controls

Owner-only `simulators.frame` can include `inputMode` (`touch`, `actions`, `preparing`, or `unavailable`) and `inputError` from the computer running the device. Missing mode means legacy tap/swipe. Only when the Link host advertises `simulator-touch-v1` and the frame says `touch`, send `simulators.input` actions `{kind:"touch", phase:"begin"|"move"|"end"|"cancel", gestureId, x, y}`. Use a fresh 1-64 character ASCII alphanumeric, dash or underscore ID per contact and normalized coordinates in the displayed image. Serialize each contact, coalesce pending moves, and release on cancellation or disconnect. A successful frame does not acknowledge input.

### Personalities and profile files

`bot-profile-files-v1` lists the files a computer supports. Render the returned files, including `PERSONALITY.md` when present. Only older hosts send `maxBytes`. `setBotProfile(botId, file, previous, text)` refuses a stale edit.

`personalities-v1` requires those profile calls and all four calls below. Only the owner's phone or computer can use them. Route by the first argument, the target bot's ID. Use `null` for the Settings computer when managing the library without a bot. Never interpret Markdown or review tokens as routing IDs.

- `personalities(botId)` returns the computer's saved copies, the current text and the active saved ID if the copy still matches.
- `market.personalityList(botId)` lists Marketplace entries and any catalog errors. `market.personalityPreview(botId, id)` returns the reviewed text, current profile text and a short-lived token tied to that bot and computer.
- `setPersonality(botId, action)` returns the updated library. `save` creates or edits a saved copy. Editing, `remove` and `assign` require the saved ID and revision. `assign` and `clear` require the previous profile text. `install` uses the review token and saves a copy. Pass the preview's `current` text as `previous` to also assign it to that bot.

Assignments preserve an outgoing custom personality in the library. Removing a saved copy never clears active files. Only a bot's active file is part of its profile and prompts.

### Private Wallet profile

Only the owner's phone or desktop can call `walletProfile()` and `walletSaveProfile(profile)` on the selected Settings computer. Require `wallet-profile-v1` on that computer. A host advertises it only when it carries both calls. `payments-v1` covers Stripe Link and does not imply profile support. If the capability is missing, ask the owner to update that computer. Never fall back to another computer.

Both calls return `WalletProfile` from `desktop/src/shared/walletProfile.ts`: `revision`, `contact`, `addresses`, and `defaultAddressId`. Save the complete profile with the revision you read. If the revision is stale, reload before saving again. Send these details only in the sealed call and reply. Keep them out of sync parts, logs, chat, agent tools, and the terminal control socket.

### Shop wallet

Only the owner's phone or desktop can call `shopWalletStatus()` and `shopWalletAction(input)` on the selected Settings computer. Require `shop-wallet-v1` on that computer. A host advertises it only when it carries both calls. `payments-v1` and `wallet-profile-v1` do not imply it. If the capability is missing, ask the owner to update that computer. Never fall back to another computer.

Both calls return `ShopWalletStatus` from `desktop/src/shared/shopWallet.ts`. `input` is one `ShopWalletAction`: `action` is `connect`, `disconnect`, `refresh`, `grant`, `revoke`, or `verify`, with `id`, `shop`, `currency`, `limit`, `perOrder`, `period`, and `intent` as that action needs. Amounts are positive integers in minor units. Open `approvalUrl` only on the owner's tapping device, and never copy it to chat, surfaces, or the model. Tokens never leave the host. Keep both calls out of agent tools and the terminal control socket.

### Plan review in chat

Check the selected computer for `chat-plan-v1` before sending `/plan`. An older computer may interpret it as an ordinary request.

A host-issued `plan_` A2UI surface carries `hostPlan` with the title, section names, revision and status. `chat.acceptedPlan` holds the accepted surface ID, revision and work status even after the card scrolls out of history. Never infer approval from the title, visible text or a normal card event. Older clients can show the card summary. Only a matching host surface can be acted on.

Use `chat.a2uiAction` on the same computer and chat with `name: plan_read | plan_save | plan_accept | plan_change`, `sourceComponentId: read | save | accept | change` respectively, and `context: { revision }`. Change also sends `context.feedback`. Save sends `dataModel: { markdown }`. The owner receives `route: "plan"` and the current `surface`. Read and Save also return `planDocument: { markdown, revision, accepted, editable? }`. The Markdown stays off chat summaries. Reading or saving starts no turn. Only Accept starts implementation. Change asks for a revision without leaving planning.

Disable editing when `editable` is false. Older hosts can omit it. Saving an accepted document creates a separate draft and preserves the approved receipt. Use the returned `surface.surfaceId` and revision for later edits. The host checks them again on Save and refuses changes while a reply is running. Reopen a stale draft before acting. Bind the action and its result to the chat's computer. Never resubmit on another host.

### Private Link checkout reviews

Only the owner can act on a host-issued payment review. On an explicit Review in Link tap, a client that can open Link locally sends `context: { openOnDevice: true }` with the existing `chat.a2uiAction` event. Only the matching `route: "payment"` reply may carry `reviewUrl`. The client checks the Link origin and opens the URL on the tapping device. Never copy that URL to chat, a surface, history, analytics, or the model. Clients that do not request a local link keep the host opening behavior. A tap is not approval: the host verifies the spend with Link and checks the order again before any purchase.

For a protected Wallet purchase, `payment_wallet` with `{ openWallet: true }` returns a private `walletReview` on the payment route. Show the host's order and masked choices in the native sheet. Only a direct Approve tap sends `{ review, decision: "approve", card }` on the same event. `review` and `card` are single-review random identifiers. Deny or dismiss sends `{ review, decision: "deny" }`. Another review replaces the first. Clients without the sheet cannot approve. Never persist the review reply or send it to the agent.

For hosted card fields, the host includes the exact HTTPS `processor` origin in the sheet and its disclosures. Show that recipient before approval. Include the same `processor` in the approval event only. The host rejects a missing or different recipient. Older clients can still deny the order.

When masks match, the host can include a safe `nickname` in the private reply. Require a selection when multiple cards are listed. Disable choices with an `unavailable` message and show the reason. The host rejects those choices even if the client ignores the message. Required card fields come from the protected browser inspection. Never request a missing security code in chat.

## Goals > Following up (`continuous-improvement-v1`)

The owner's private follow-ups. Told to devices only while the computer has Following up on and carries both calls. A member, a gadget and a browser get neither the calls nor the part.

Open one computer to manage follow-ups. The part's `hostId` identifies its private store, not a Link address. Never merge it into a pooled board or forward a pending change to a different computer. A retry waits for the same store on a synced owner connection. Drop the cached part when the computer stops advertising the capability or the device loses owner access. While disabled, `improvementRead` returns `unsupported` without any data, including in the local window.

- Part `improvement`: `{ version: 1, hostId, following: FollowingRow[] }` (`desktop/src/shared/improvement.ts`). Only active rows: a handled or stopped row leaves it. No evidence, journal or history rides in the part, in settings or in a shared goal. `policy` joins the part at integration.
- `improvementMutate(command)`: one versioned command (`track`, `snooze`, `handle`, `stop`, `reassign`, `linkGoal`) with the part's `hostId`, a fresh `idempotencyKey` per intent and the row's `revision` as `expectedRevision` (`0` for `track`). Retry the exact command after an interruption: the computer returns the original receipt. On `conflict`, refresh before a new intent. A second `track` of the same event returns the existing row.
- `improvementRead({ version: 1, hostId, type: "matter", matterId })`: the row's `sourceId` (`chat:<chatId>[:<messageId>]`), resolution `history` and lifecycle `events`.
- Promotion is two calls: the existing `goalCreate`, then `linkGoal` on the same row. The goal gets no back-reference; the row keeps its one scheduled check.
- Discard removes the selected change from this device's queue, even during its first save. It prevents dispatch and retries but cannot recall an RPC already sent. Discarding a pending link keeps the goal.

## Words

- **Host**: the computer whose Botkins app holds the bots, chats and settings. It runs `LinkHost`.
- **Client**: a paired device. Its `kind` is `"phone"`, `"desktop"` or `"gadget"` (a small device that talks with a bot; see "Gadgets").
- **Pairing**: the one step that makes a device a client. It is a full-trust step: a client can do what the person can do in the app on the host.

## Use the client library, do not write a second one

`src/link/` has no React Native imports. It runs in Node, in Electron and in a browser.

| File | What it gives a client |
| --- | --- |
| `client.ts` | `pair()`, `findHost()`, `LinkClient` (session, calls, sync), `LinkError`, `Pairing`. |
| `crypto.ts` | X25519, HKDF-SHA256, ChaCha20-Poly1305 (the `@noble` packages). |
| `relay.ts` | `relayFetch()`: the same sealed requests over the relay's socket. |
| `peer.ts` | Optional WebRTC DataChannel peer transport (`peer-v1`) with chunked E2E Link framing and ICE policy. |
| `pairing.ts` | `parsePairingUrl()` (the QR code's link), `normalizeHost()`, `formatCode()`. |
| `types.ts` | Every part and every call, typed (`Parts`, `Calls`). |

A desktop client copies this folder as it is and keeps it in step with the phone repo. Do not edit the copy: ask the phone thread for a change.

## Pairing

1. On the host the person opens a code: Settings › Phone › Pair (`link.startPairing()` → `{ code, expiresAt, url }`). One code is open at a time, for a few minutes, and one device can use it.
2. The client gets the target in one of three ways:
   - The QR code or its link `botkins://pair?v=1&s=<serverId>&k=<host key>&c=<code>&h=<addresses>&n=<name>`. `parsePairingUrl(text)` reads it. It carries the host's real key, so nothing on the network can stand in for the host.
   - A host found on the network (`_botkins._tcp`, TXT `v` and `id`) and the typed code.
   - A typed address (`normalizeHost(input)`) and the typed code.
3. The client calls:

   ```ts
   const pairing = await pair(fetch, target, { name: "Studio Mac", platform: process.platform, kind: "desktop" });
   ```

   - `name` is what the host shows for this device (60 characters at most). The person can rename it later. A phone sends its model ("iPhone 17 Pro"): since iOS 16 its own name is the bare word "iPhone".
   - `person` (optional, `device-person-v1`) is who the device belongs to ("Jordan"), asked before pairing. The host cleans it (no control characters, trimmed, 60 characters at most) and keeps it beside `name`; an empty one is left out. A host from before ignores it and pairs as it did. A team join (`startJoin`) sends the same field, and the member is named by it.
   - `platform` is free text (`"ios"`, `"android"`, `"darwin"`, `"win32"`, `"linux"`).
   - `kind` is `"phone"` or `"desktop"`. When it is missing the host derives it from `platform` (a desktop platform makes a desktop, everything else a phone). A desktop client must send `"desktop"`.
4. `pair()` returns the client's credential, a `Pairing`: `{ serverId, serverKey, deviceId, secretKey, hosts, name }`.

Errors are `LinkError` with a `code`: `"code"` (wrong code), `"closed"` (the code expired, or too many tries), `"protocol"` (different versions), `"offline"`.

### Where the credential lives

- `secretKey` is the client's own X25519 secret. The host never has it and no call returns it. The host keeps only the client's public key.
- Keep the whole `Pairing` in the client's secure storage: the Keychain on Apple systems (`safeStorage` in Electron), never a plain file, a log or a setting that syncs.
- A client that pairs again with the same key replaces only its own earlier entry.
- The host keeps at most 20 paired devices.

## Sessions and calls

For staged `link.upload` transfers, a nonfinal reply with `acceptsOffset: true` permits subsequent parts to include `offset` (the acknowledged byte count). The host accepts the next offset or returns the previous receipt for an identical last part, scoped to the device and transfer ID. Different bytes or gaps fail. A client may retry a lost continuation once on the same host. Never retry an unnumbered append. Older hosts ignore extra fields, so wait for the positive acknowledgement first.

`direct-uploads-v1` (`directUploads: true` in the sealed session reply) lets a client send files larger than 25 MiB over direct HTTP (LAN or Tailscale) or a verified WebRTC peer. Include `totalBytes` (the positive, safe integer file size) on every part of a large upload, `uploadId` on the first part and `id` plus `offset` on continuations. The host checks the actual transport on each call, the declared size, and available disk space. The 4 MiB part limit stays in force. Older sessions and files that use the relay keep the 25 MiB file limit.

Start a large upload only on a direct path. Never fall back to the relay for its bytes, even if a peer declines a part before sending it. While disconnected, keep the pending part and resume on the same computer at the last acknowledged offset when a direct path returns. A first part with an upload ID can restart the same staged file if its reply was lost. Stop on cancellation, loss of access, or a host change.

To discard an unfinished large transfer, `link.upload({ cancelUploadId })` returns `null`. This control message has no file data and can travel over the relay. It affects only the calling device's matching partial, never a finished file. Without a reachable host, idle cleanup discards the partial after 24 hours.

```ts
const client = new LinkClient(pairing, {
  fetch,                         // or relayFetch(fetch, { WebSocket }) to also reach the host through the relay
  onParts(parts) { /* merge into the client's state */ },
  onState(state) { /* "connecting" | "online" | "offline" | "revoked" */ },
  onHosts(hosts) { /* save them into the stored Pairing */ },
  onRoute(route) { /* "direct" | "relay" | null */ },
});
client.start();
const id = await client.call<string>("createChat", botId);   // any name in `Calls`
client.watch([chatId]);                                       // at most 4 chats: their "chat:<id>" and "run:<id>" parts follow
```

- Transport: plain HTTP under `/botkins/v1/` (`hello`, `pair`, `session`, `rpc`). The link encrypts every message itself, so there is no certificate. A session mixes a one-time key exchange into the device's key; every message is ChaCha20-Poly1305 under a numbered nonce that is accepted once.
- A device may hold 6 sessions at once (so a client may run more than one window). The host keeps 48 sessions in all, and a device's own oldest goes first.
- **State arrives by itself.** The client follows named parts (`meta`, `settings`, `bots`, `chats`, `live`, `runs`, `panels`, `board`, `tasks`, `projects`, `mcp`, `skills`, `phones`, `asks`, `voice`, `credentials`, `host`, `proactive` (the Proactive agent: the computer's switch and each proactive bot's settings and log, "proactive-agent-v2"; see below), …). After any change on the host, every connected client is sent the parts that changed. Do not update state by hand after a call.
- **Every client is served alike.** A streaming reply (`live.streams[chatId]`, `run:<id>`), the task board (`tasks`) and Today (`board`, `panels`) reach every connected client, not only the one that acted.
- **Calls from two clients at the same moment** are handled one after another by the host's app. Each call is one change; no call spans two requests. A client must not assume it is the only one acting: read the parts after a call, do not keep its own copy as the truth.

### Staged requests

An owner request with `group` advertises staged responses. Its outer `kind: "permission"` keeps the whole group private on older clients. Only the outer ID is actionable. Render `group.items` in order. Never send a single approval, cancellation or answer for a group. Opening and closing it do not respond.

Sync one selection with `respond(id, {action: "draftGroup", groupId, revision, requestId, stepId, indices, skipped})`. `stepId` is empty for a single prompt. Indices refer to displayed options, or Allow once, Decline, then Remember if offered. The host advances `revision` on each accepted edit. Never sync typed text. A draft cannot release a tool.

When `restored` is true, show Respond without opening the sheet automatically. A restored wait keeps its ID and advances its revision. Discard stale responses. An `ownerOnly` recheck is a question, not a permission. Only the owner may choose to request new decisions or stop. A recheck never submits the previous answers.

The Watch snapshot can include `chat.requestId` for **Open on iPhone**. It carries no draft or authorization. The phone accepts the optional ID only for its selected chat and a synchronized, online, unexpired request. Older Watch clients can still open the chat without a request ID. The old `richCards` display field remains readable on the wire for older clients but no longer hides content on this phone.

Group notifications and Live Activities use `k: "open"`. A tap opens the matching pending request on the originating computer. The phone discards a queued single-item answer if the request now requires full review. The Gadget receives only `{id, kind: "open", title}` for a group. Its existing form handoff directs you to the phone or computer. It cannot approve the outer permission or display the individual answers.

Use `respond(id, {action: "submitGroup", groupId, revision, submissionId, responses})`. Use the unscoped `groupId` from the group and a new UUID per submission. Retry the same envelope after a lost acknowledgment. Each response names `requestId` and contains the original `action` and optional `value` or `answers`. A stale revision, missing answer or invalid decision rejects the entire submission. A receipt confirms acceptance, not execution. Ordinary A2UI events cannot submit requests.
- `LinkClient` reconnects by itself. Call `client.wake()` when the app comes to the front or the network changes.
- `state === "revoked"` means the host no longer knows this device. Delete the stored `Pairing` and show the pairing screen. Do not retry.

## Bot Studio (`generated-avatars-v1`)

With `avatar-generation-v2`, the selected computer's owner can set `setModel("avatar", null, choice)` using a regular model from that computer (not Router), or `null` for Automatic. `settings.avatarModel` is independent of chat defaults. Automatic prefers a faster model and Low reasoning when available within the default model's provider and source. An explicit choice never switches plans on failure.

Generation returns the first valid drawing, with one repair for a rejected drawing. Only on explicit request, `avatars.generate({refine: token})` starts a new job using a finished preview and its original description on that host. Pass either `refine` or `description`, never both. No drawing or image is accepted from the client. Keep the previous preview until the replacement is ready. Older computers still accept the original generation request; hide the new controls there.

Only an owner's paired phone or computer can use these calls. Member snapshots omit the capability. Hide generation on older hosts. Keep each request on the computer that owns the bot or was selected in New bot. The host uses its default model. No raw model SVG or user-selected filesystem path crosses this interface.

- `avatars.generate({description})` starts a drawing from 1 to 200 characters and returns a temporary `{token}`. `avatars.result({token, stage})` waits up to 15 seconds for progress or completion. A pending result includes stage 0 (drawing) or 1 (checking); a finished result includes `id`, `name` and a PNG preview. Stop requesting results on dismissal and send `avatars.cancel({token})` for unfinished work. The host expires previews after 30 minutes or on restart.
- `avatars.save({token})` saves only a checked preview and returns `{id,name}`. Repeating Save with the same live token is safe. `avatars.list({})` lists saved entries. Selecting the look still uses the ordinary bot edit or creation flow.
- `avatars.read({id,format})` returns `null` if the generated `face-<sha256>` is absent. `drawing` returns structured paths to revalidate on another computer. `layers` returns geometry, colors, the original image and recoloring layers as base64 for phone caching. The app draws eyes and expressions. Generated faces are separate from Marketplace downloads.

## Home Screen widgets (`home-widgets-v1`)

On a computer advertising `widget-wakes-v1`, a phone may include a boolean `customWidget` in the existing `link.push.register` target. False skips content-only wakes when no Custom widget is installed. Changes to the picker still wake the phone. Omission keeps delivery available for older phones. A silent push marked `w: 2` requests widget sync without speculative chat downloads. Other wakes keep the normal notification and device-request path. No widget content or identifier travels in the push.

A `render_widget` draft is a chat card with an optional `widget` and ordinary fallback blocks. A preview does not start a routine. Only a trusted owner device can call `chat.saveWidget(chatId, cardId, options)` in a private owner chat. The host looks up the original card, never accepts replacement items or refresh instructions from the client, and returns `{ id, title }`. `options` contains `title`, `size`, `style`, `showNotes`, `showJoin`, `everyMinutes` and the `revision` seen in the card (zero for a draft). Pass `{ remove: true, revision }` after confirmation to stop the refresh and forget the saved widget. An obsolete revision fails rather than replacing a newer edit. Use the chat's computer. Older clients can still read the fallback blocks. A bot's `manage_widget` tool makes the same changes through the same host code when the owner asks in a private chat, so the card and `homeWidgets` change as they do after the editor.

With `widget-icons-v1`, `options.icon` can select a local Phosphor icon by `name` and optional `weight`, `position` (`left`, `right`, or `ring`), `size` (12 to 96) and `color` (`#rrggbb`). Omit `icon` to keep the current drawing, including when saving from an older device. Send `null` to clear it. The host resolves the name and supplies `iconPaths` in the card and snapshot only. Never send paths on save. Older hosts accept only the original settings.

Only owners receive the `homeWidgets` part. Each row has the card `id`, `chatId`, `updatedAt` in milliseconds, the saved display options, `kind`, optional `source` label and `items`. The host keeps the routine and tool access. A connected refresh can change the data of that widget only. The phone writes display data after an authenticated sync, keyed by computer and widget, without refresh instructions. The launcher controls size and update delivery. Local scores stay on the phone.

An optional `drawing: {version: 1, faces}` contains the checked result of a custom layout. The host evaluates the saved tree against `data`, measures text, expands repeated children and resolves paths before sync. No raw tree or data object is required by the launcher. `faces` is keyed by `small`, `medium`, `large`, and optionally `extraLarge` and `tall`. Missing tablet faces use `large`. Each face has `width`, `height`, a `background` and ordered `layers` with design-point frames. Draw text, paths, shapes and inline PNGs locally. Action targets are limited to the source chat or usage on its computer. An older client or an unknown drawing version can always display the `list` items and ordinary chat blocks. Neither drawings nor bindings are save options. A scheduled `render_widget` takes only `data` for a tree and only `items` for a shortcut. A failed read or invalid replacement keeps the last good drawing and readings.

`forecast` uses a `unit` of `°C` or `°F` and up to ten daily rows with `label`, `condition`, `low` and `high`. The first row can include a current `value`. `progress` has a positive `goal` and a `shape` (`ring`, `bar` or `marks`). As with `metric`, the first number is the headline and the rest form a series in chronological order. `unit` is optional for those two kinds. The host keeps these fields fixed on refresh. They are display data, never save options. New drafts without a style or art use adaptive Ink (`adaptive: true`, `style: "ink"` for older clients).

`art.small`, `art.medium`, `art.large`, `art.extraLarge` and `art.tall` are optional, independent scenes. Missing families use the root scene. The host checks all scenes against one artwork budget. A single saved widget can back several installed sizes. The phone prepares the icon for each family and the native view selects the scene and text inset together at display time. Clients that predate these additions can still read the root scene and ordinary chat blocks.

`widget-layouts-v1` lets the editor send `extraLarge` or `tall` as the `size` setting to `chat.saveWidget`. For older clients, the host returns `size: "large"` plus `tabletSize` with the exact preference. Saving a phone size clears `tabletSize`. The installed family always wins. WidgetKit offers tall on supported iPadOS 27 and later surfaces. The preview tabs never write settings.

## Profile-bound Link enrollment (`profile-v1`)

A signed-in Botkins profile may bind a host to one existing Link principal, then enroll more
devices without a QR code. The host returns the public descriptor
`{ serverId, serverKey, name, hosts, member?: true }`. `serverKey` is the host's X25519 public
key; it is pinned for every enrollment and is never replaced by a name match.

The local owner/CLI calls `await link.bindOwnerProfile(ticket)`. An existing sealed Link session
may call `link.profile.bind(ticket)`, but only for its own owner or existing team-member
principal. Gadget principals are refused. A member binding keeps the existing `memberId`, chats,
views and role; the verified profile name updates that member's host display. An account-free QR
or team pairing remains a normal legacy-trusted device until it explicitly binds itself.

`profileConnect(fetch, target, device, issueTicket)` makes a fresh X25519 device key, asks the
profile service for an opaque connect ticket, and seals `{ ticket, publicKey, device }` to the
pinned host. It tries the host's LAN address and its `relay!…` address; the relay carries route
`profile` (6) and never sees the ticket or Link private key. The host redeems the ticket with
`POST https://profile.botkins.app/v1/proofs/redeem` and JSON
`{ ticket, purpose: "bind" | "connect", serverId, serverKey, publicKey? }`. Bind omits
`publicKey`; connect includes the exact fresh public key. The response is
`{ profileId, deviceId, name, statusKey }`. The host then checks
`POST /v1/devices/status` with `{ statusKey }`.

The bind device is checked only while binding. Later enrollments use the same `profileId`, so
revoking or replacing that original device does not lock out another active profile device. A
positive status result is reused for 60 seconds on active traffic, with at most 64 cached keys and
coalesced checks; idle devices are not polled. A failed status check denies the operation. Existing
profile sessions recheck on session open and calls, and are removed when their device becomes
inactive. A profile device cannot become a gadget or gain `presenceKey`/person privileges, and it
cannot replace a legacy device.

Explicit local `link.unbindOwnerProfile(expectedProfileId)` or sealed
`link.profile.unbind(expectedProfileId)` clears only that principal's host grant and its
profile-backed devices/sessions; sign-out on a client does not unbind the host. Removing one
profile device tombstones only its cloud `deviceId` for that profile/role. Other profile devices,
legacy devices and future devices remain independent. Removing a team member removes their
membership and profile grant. Profile proofs and `statusKey` never appear in `status().devices`,
paired events or client device lists.

### Same-owner host teamwork

Desktop and terminal installations advertise a random 16-byte base64url `teamworkBoot` in
`hello` while the host transport is installed. Both installations need a signed-in profile,
a listening Link host, and a local owner binding for that profile. For each operation they read
the authenticated profile directory. Pending and working status polls can reuse this read
for ten seconds. Both sides recheck ownership before releasing a terminal status or reply.
Each host ID must have a single owner entry with its
pinned X25519 host key. Members, disconnected hosts, and failed directory reads are refused.
The destination resolves the displayed computer names from this directory and rechecks both
host identities when approving the bot pair.

The source posts `{ teamwork: 1, from, publicKey, box }` to `/botkins/v1/profile` over HTTP
or relay route 6. Only the teamwork handler opens this envelope. The key is HKDF-SHA256 over
the static host-to-host X25519 secret, salted with the UTF-8 JSON array
`[profileId, sourceServerId, targetServerId]`, with info `botkins/teamwork-host/v1`.
The request box uses Link's random-nonce ChaCha20-Poly1305 with AAD `teamwork/request` and
contains `{ id, boot, at, operation, payload }`. The source generates a fresh 16-byte
base64url ID per envelope. The destination checks its boot nonce, a timestamp within 60
seconds, and the allowed operations `list`, `submit`, `status`, and `cancel`. It retains
accepted IDs until expiry and refuses excess traffic when its 4096-ID or 24-in-flight
capacity is full. The reply box uses AAD `teamwork/reply/<id>` and contains `{ value }`
or `{ error }`. Application retries reuse the dispatch ID inside the payload and generate
a new envelope. This exchange creates no Link device or RPC session. Existing relays carry
it unchanged. Both endpoints must support the extension.

A destination approval uses `kind: "permission", dispatch: true`. Show its title, label and full detail together. The title identifies the bots and their computers. The detail holds the exact message. Owner clients call `respond(id, {action})` with `approve` (Allow this time), `today` (Allow for today), `remember` (Always allow), or `deny` (Deny). These grants apply to the displayed direction. Notifications and Live Activities open the full decision in the app. A chat whose summary has `hostDispatch: true` stays private to the owner.

After a human approves, B waits for an authenticated follow-up for that request before sending the message to its model. A journals the request ID and host identity before submission. If its waiting turn stops or its process restarts, A withdraws **that ID** on reconnection. Cancellation can overtake submission. A cancellation receipt contains only the resulting state.

### Incremental tool steps (`run-step-deltas-v1`)

A working run can include `lastProgressAt` (epoch milliseconds, initially the start time) and `liveCheck: { at, status }`. A session check reports `connected` or `unknown`. It never advances `lastProgressAt`. New work clears the check. These fields are optional and do not change the meaning of a missing or quiet update. After the history limit, the live run can show the newest thought's rolling preview without adding it to saved history.

A client can add `runSteps: "delta"` alongside `steps: "light"` to its sync or follow request. A host advertising this capability seeds each watched `run:<chatId>` with a complete authorized run. Later it may send the same named part as `{ patch: "steps", run, base, set?, remove?, order?, metadata? }`. `run` is the working run ID. `base` must match the previously applied version of that part. `set` contains changed or new step objects keyed by their existing IDs. Remove the IDs in `remove`, apply the upserts in order (new IDs append), then use the optional `order` as the complete list of remaining IDs. When present, `metadata` replaces every run field except the steps. Advance the part version from the enclosing `v` after applying the update. A mismatched base or run ID requires a fresh snapshot, requested by omitting the acknowledged version. A full run or null always replaces the previous value. The host computes every patch from the same access-filtered light representation it would otherwise send in full. Clients and hosts that omit the option continue to exchange full runs.

### Incremental run summaries (`run-summary-deltas-v1`)

A client may independently send `runSummaries: "delta"` on sync or follow. After the initial full `runs` list, the host can return `{ patch: "summaries", base, set?, remove?, order? }` in that part. Rows are identified by run ID and use the same remove, upsert and ordering rules as tool steps. The list contains only the runs visible to the requesting device. A complete array, including an empty one when access changes, replaces all prior rows. A version mismatch requires the client to omit its acknowledgement and fetch a fresh list.

On a waiting sync or relay follow, progress on existing working runs can be coalesced for up to one second. A start, completion, removal or other structural change uses the ordinary pump. A sync with `wait: 0` checks immediately.

### Incremental chat list (`chat-summary-deltas-v1`)

A client may send `chatSummaries: "delta"` on sync or follow. Its `chats` rows then come without `context`. After the first complete list, the host may send `{ patch: "chats", base, set?, remove?, order? }` in that part, with the same rules as run summaries: remove the IDs in `remove`, apply the upserts in `set` by chat ID (new IDs append), then use `order`, when present, as the complete list of IDs. `base` must equal the client's acknowledged `chats` version; on any mismatch the client omits its acknowledgement and fetches a complete list. A complete array always replaces every row. The host diffs the rows this device may see after its role and team cut, so a change to a chat it can't see is no change to it. When only `context` changed, the host sends no `chats` part but still moves its version: the client keeps its rows as the rows of the new version.

A watched chat's context window comes in its own part `context:<chatId>` (the `ChatContext` object, or null). Only a client that sent `chatSummaries: "delta"` to a host with this capability is sent it, and it is the same as what an older client finds in the row. Clients and hosts without the option keep whole rows with `context`.

### Incremental chat pages (`chat-page-deltas-v1`)

A client may send `chatPages: "delta"` on sync or follow. After seeding a watched `chat:<chatId>` with its authorized `ChatDetail` (in the session's light or full step projection), the host keeps a bounded per-session LRU of recent chat page baselines (up to 12 chats / 2 MiB) and may return `{ patch: "chat", base, from, total, set?, append?, runs?, todos?, pane? }`. `base` must match the version the client acknowledged for `chat:<chatId>`. `from` and `total` move monotonically forward without a gap (`from <= prevEnd`); `set` holds `{ at, message }` edits to existing global indices within the new window, `append` holds newly added tail messages, `runs` uses the same keyed `set`/`remove`/`order` rules as run summaries, and `todos` and `pane` appear only when changed (`null` clears them). When a previously watched chat is re-watched unchanged (even if its host part version moved after eviction), the host omits `chat:<chatId>` from `parts` while advancing its version in `v`, and the client advances its baseline version with zero bytes sent. Any base mismatch, fork switch, layout bump, shrink, gap, deletion (`null`), or larger patch falls back to a complete `ChatDetail`. Clients and hosts without the option continue to exchange whole pages.

### Bounded sync and task edits (`syncPages: 1`)

The encrypted session answer can advertise `syncPages: 1` before the first sync. Only then may a phone send `pages: true` on `link.sync` and `link.follow`. Without both sides opting in the existing answer and push formats stay unchanged. This needs an updated computer and phone, with no change to the relay or the database.

A normal sync batch up to 2 MiB keeps its existing format. For a larger batch the RPC returns `{ batch, index, last, slice }`. A follow ends with that result in place of pushing a large frame. The client reads the rest with successive `link.sync({ pages: true, batch, index })` calls in the same session. The batch number identifies one frozen, already filtered sync. The index starts at zero and advances by one. Each slice is up to 2 MiB of UTF-8, split between code points. JSON quoting a slice of JSON at most doubles its bytes, leaving room under 8 MiB for the envelope, authentication tag and relay framing. Even a single record may span pages.

Join the strings through `last: true`, then parse and apply the batch once. A slice never acknowledges a part, updates a cursor, marks the phone synced or changes a checkpoint. On interruption, expiry, an unexpected page or a new session, discard partial data and ask again from the last applied versions. A new sync replaces the transfer. Each session keeps at most one batch, expires it after 60 seconds without progress, and refuses continuation across a change of principal or team. Batches above 128 MiB return a sealed error and leave the previous versions intact.

With the same capability the client may ask for `taskRows: "delta"`. After a full authorized array, `tasks` can be `{ patch: "tasks", base, set?, remove?, order? }` with the chat list's ordering and acknowledgement rules. Each upsert is a complete task. A missing or mismatched base requires a fresh array. The phone never acknowledges a partial task list from disk.

On wake, `link.sync({ pages: true, probe: true })` returns only `{ awake: true }` after authentication and authorization. The short route deadline applies to that check. The ordinary sync then uses its own deadline per response. Only that sync can deliver live state.

### Persisted cold resume

A client may keep a non-secret resume checkpoint beside its local display cache for each manual pairing: `{ epoch, deviceId, member?, chatSummaryDeltas?, have }`. Profile enrollments and hosted demos keep none. `have` may name only parts stored complete and unmodified in the local cache (`bots`, `settings`, `spaces`, `sections`, `chatSections`, `projects`, and `chats` only when every row is present, no `inboxActions` were stripped, and the projection matches `chatSummaries: "delta"`). `meta`, `live`, `runs`, `tasks`, `team`, `asks`, `credentials`, and trimmed or device-only `chat:<id>` pages are never acknowledged from disk. Cached state is for display only (`hydrated`); writes, approvals, settings edits, and widgets still wait for a live authenticated sync (`synced`).

When a new session opens on the same `epoch`, the client sends its checkpoint's `have` map on the first `link.sync` (and seeds its raw `chats` delta baseline when `chatSummaries: "delta"` matches). A different `epoch`, a different `deviceId` or `member` role, or any tampered/missing cached part drops the checkpoint and fetches a complete snapshot. On revocation (`403 unknown_device` or `profile_revoked`), unpairing, or re-pairing a host with a new device identity, the client discards both in-memory baselines and persisted caches.

The host validates `have` on `link.sync` and `link.follow` as a plain map of at most 256 keys (1–160 UTF-16 units each) with non-negative safe integer versions no greater than the host's current version under the matching `epoch`, after device authentication and per-principal view filtering. Role, permission, admin-mode, or data changes advance part versions so the host delivers the updated authorized parts; parts withdrawn from the principal's view are dropped from cached views and omitted from `v` so the client removes them. When `have.chats` matches the authorized `chats` version on a `chatSummaries: "delta"` session, the host primes that session's chat summary baseline from the authorized part so the next chat change travels as a row patch. Earlier hosts already check `epoch` and `have` per part and fall back cleanly to full lists when needed.

### Light steps (`step-details-v1`)

Most of a long turn's bytes are the inputs and outputs of its steps, and a chat shows them only when a step is opened. A client that sends `steps: "light"` in the `link.sync` argument gets `chat:<id>` and `run:<id>` with light steps: a step keeps its `input` and `output` only when each is at most 400 characters, when the step is a question the bot asked (`ask_user`, `ask`), or when it started a helper. Any other step comes without them and says `more: true`. `link.messages` answers in the form the session follows in.

`link.step(chatId, runId, stepId)` answers `{ input?, output? }` for one step, each cut to 4,000 characters as a whole step always was, or `null` when the step is gone. A team member may read a step only in a chat they may read (the policy of `link.messages`).

A client names the form on every sync and keeps to it: the versions it holds are for that form. A client that does not ask gets whole steps, and a host without the capability ignores the field and sends whole steps, with no `more`.

### Answer parts

Older hosts group adjacent final messages with the optional `answerGroup` field. Read it as a fallback when `answerId` is absent. A host sending both uses the same ID on the final parts. Each message still displays on clients that ignore both fields. See `contracts/answer-delivery.json`.

The host can attach opaque `segmentId` and `answerId` strings to ordinary assistant messages. A segment identifies the same piece of text across snapshots of this chat and run. One answer can contain several segments from the same speaker. Display the final segments in stored order. A work update between them can carry the same group and its own segment ID. Skip that update when assembling or copying the reply. Never join across a different group, speaker, run, unmarked row or a message from the person. An interim message stays in the work view until the host includes it as a final reply. Keep attachments and cards with their original segment. A replay of the same segment does not create a second reply, alert or card. Equal words on different segments can be intentional.

The terminal stored segment may also carry `answerPartCount`, the positive number of visible segments in that answer. An older client can ignore it. An older host can omit it. A client measuring delivery waits for the stored final segments from the same run and speaker, the matching count and the completed run. A live stream, a partial page, duplicate segments or a run status on its own cannot confirm delivery. A count confirms the shape of the answer only. Facts, actions and interactive artifacts still need their own checks.

On reconnect, the visible page can start inside that last group. If the entire tail belongs to the same marked answer and is missing one or more counted segments, read the preceding page through the usual history call. Keep the chat, speaker, run, fork and layout checks. Stop when the group is complete, a boundary changes, or the cursor fails to advance. A failed page read cannot authorize another send. Scroll to the beginning of the group only when the existing completion and reading preferences call for it.

When copying the whole latest reply, join consecutive, final segments with the same answer, run and speaker using a blank line. Copying a single message still copies that message. Absent IDs retain the old behavior. No peer needs to infer the purpose of a reply from text or length. These fields add no capability, change no access rules and require no migration or new synchronization request.

On a watched chat the first nonempty `stream` append from zero on `text:<chat>` can also carry `answerId` and `segmentId`. Keep the pair with subsequent suffixes of that text cursor. A new cursor, a full replacement, or a clear discards the old association. The IDs are independent of the cursor and its UTF-16 offsets. They identify a candidate part, never proof of completion. Only saved messages determine what counts as a final answer. An interruption or a new instruction starts a fresh group. Hosts that send whole live strings keep the existing format.

### Streaming text

If the host advertises `text-versions-v1`, the client may send `reuseTextVersions: true` with its `link.sync` appends. An answer carrying text may then contain `v: null` and a `versionChanges` object with just the new and changed versions. Merge it into the acknowledged `have` from this request or the last successfully applied answer on this follow. An empty object means no versions changed. A heartbeat omits the object. Epoch changes, removed keys and clients that omit the option keep the complete version map. Text offsets and delivery timing are unchanged.

A host with `stream-appends-v1` accepts an optional `appends` object in the existing `link.sync` argument. Its keys are watched chat IDs (at most four, 1–128 UTF-16 units each). Each value is `{ id: string, stream: number, thinking: number }`. The text ID is 1–128 units and the numbers are non-negative safe integers counting UTF-16 code units held. Send `{}` for a first read. The phone can include this optional field on its first sync and omits it after a host advertises no support. An invalid or unsupported field selects the original full-string `live` format.

With appends, `live.streams` and `live.thinking` map chat IDs to booleans. A key means the corresponding stream exists, and true means it has text. Other fields are identical. The two forms of `live` have distinct versions. For a watched chat the host sends `text:<chatId>` as `{ id, stream: { from, add }, thinking: { from, add } }`. Append each string at its indicated UTF-16 offset. A fresh ID, unknown cursor, new epoch or out-of-range offset sends both bodies from zero. When neither body exists, a held cursor gets `null`. These parts are acknowledged by cursors, outside the version map.

A client may supply `keepPage` for one chat it just stopped watching. A supporting host retains its acknowledged page version. On return the usual authorized view decides whether to send a new page. A kept page subscribes to no reply, steps or reasoning. Earlier hosts ignore the field.

With `text-watch-v1`, `textWatch` can name a subset of the watched chats that display replies. Only those chats receive text appends. Omitting it streams all watched chats allowed by the text mode. Detail sheets can still receive steps and explicitly requested reasoning. On hosts without this capability the phone asks for whole replies when it has a mix of text and detail-only watches.

### Reasoning appends (`reasoning-appends-v1`)

A host with `reasoning-appends-v1` accepts `reasoningWatch` in `link.sync`, an array of up to four chat IDs. Sending the field selects the compact working-run format. Older clients omit it and receive their usual snapshots. The phone requests reasoning when a visible chat shows open thinking or when the person expands thinking in Activity. A folded disclosure can request the complete current reasoning at any time. A backgrounded or covered chat releases its watch. Interim updates have their own display setting. Full step inputs and outputs remain available through the existing step-detail call. Callers that request full steps receive them directly.

A host advertising `separate-thinking-v1` accepts `separateThinking: true` with a valid `reasoningWatch`. Watched chats outside that list receive reply-only text with an independent cursor. A growing thought cannot reset the reply cursor. A compact working run with retained thoughts carries `hasReasoning: true`, so Activity can offer to open it. Clients that omit the flag retain the existing text stream format.

A working run's reasoning travels in a separate `reasoning:<chatId>` part for each permitted chat. It contains `{run, items, reset?, remove?, order?}`. An item carries its ID, timing, optional bot ID, UTF-16 offset `from`, and suffix `add`. The host compares its current snapshot with the last one sent on that session when the phone acknowledges its version in `have`. New or rewritten items start at zero. Order and removal changes carry their affected IDs. A missing acknowledgment or new session receives a fresh snapshot with `reset: true`. A null part clears the working reasoning. Completed runs keep the authoritative detail supplied by the computer.

When the live thinking preview exactly matches the latest 4,000 characters of that reasoning, `text:<chatId>` carries `preview: {run, botId?}` with an empty thinking body. The phone rebuilds the preview from the indicated run and speaker and acknowledges the empty wire body. A provider-specific preview still travels as text. Sliding a reasoning preview leaves the reply cursor intact.

A direct waiting sync in ordinary live mode coalesces text-only changes up to one update per 125 ms when healthy, slowing smoothly under transport or bulk transfer pressure. Other changes, including the start of text, an approval or a watched step, use the ordinary pump.

A host with `text-streaming-off-v1` accepts `text: false`. It sends boolean live indicators and clears any held text cursor once. Text growth alone leaves the long poll open. The finished reply arrives whole in the chat page. When the phone requests detailed thinking without partial replies, growth of an existing thought uses the same two-second interval as in a streaming chat. A new or finished thought, a request or any other structural update can carry the latest text immediately.

A host with `text-chunks-v1` accepts `text: "chunks"` on either route. The first reply text can go immediately. Later appends adapt to route and transport pressure: 125 ms on a healthy direct link (100-150 ms) and 200 ms on a healthy relay link (150-250 ms), stretching smoothly up to 600 ms direct or 900 ms relay when socket buffers, RTT or concurrent bulk transfers create pressure, even when other parts change. Each update includes all available reply text except a trailing high surrogate. The phone advances its cursor only by the suffix it received. Thinking chunks use sentence or line boundaries and a two-second interval. Unfinished thinking can go after six seconds or 1200 UTF-16 units. Older hosts may wait for word boundaries or use different intervals. With an older appends-capable host that lacks chunks, the phone can request ordinary live text directly. Through the relay it requests whole replies.

### What a client may call

Only the host sends `payment.inspect`, `payment.cardFill` and `payment.lptFill` to a paired browser. For a purchase, inspection must return `supportsOrderGuard: true` and a complete one-time `checkout` before the host requests approval. An old extension without this result cannot place an order. Both fills accept `expectedOrder` and check it before writing and again at submit. Receipt inspection returns only a confirmed merchant order tied to the checkout. These private asks add no client calls or browser tools.

Inspection takes `tabId`, `origin`, `credentialType` (`card` or `link_pay_token`) and `phase`. `review` pins the merchant document and checkout button. `fill` and `submit` read the current order against that pin. `checkout` includes `checkoutId`, `origin`, `merchantName`, `merchantAccountId` for tokens, `amount` in minor units, lowercase `currency`, `lineItems`, `totals`, `delivery` and `expressCheckout: false`. Missing or conflicting facts stop checkout. A fill with `submit: false` never clicks. `submitted: true` reports a click only.

For `phase: "receipt"`, send the reviewed `checkoutId` on the same tab. Only a matching merchant confirmation returns `receipt` with `verified: true`, `status: "confirmed"`, `orderId`, checkout and merchant identifiers, amount and currency. Missing confirmation means the order remains uncertain. Do not retry the purchase.

`link-host/methods.mjs` (`REMOTE_METHODS`) lists the app's calls. A call that opens a window, a file dialog or the browser on the host is not in it. The link's own calls start with `link.`; `Calls` in `types.ts` types all of them. Check `meta.capabilities` before using a feature, and say "Update the app on your computer" when its name is missing.

With `client-message-id-v1`, a client may include a locally generated `clientMessageId` in the options for `send`. The host echoes it on the queued item and on the user message when delivered. A client can show the message immediately and replace its local row when either echo arrives. Each press of Send gets its own ID, even for identical text.

With `stop-submission-v1`, `stop(chatId, { clientMessageId })` requires chat control. It returns `true` for the active turn started by that send, `"unqueued"` for a removed queue entry or `false` if neither matched. A steer does not own the turn. If Stop overtakes Send, retry the same target once on acknowledgement or echo. Never fall back to unqualified Stop for a pending submission. Older hosts require an update for immediate Stop.

`send` accepts optional `promptTags: string[]` containing recognized inline labels from the message. The host keeps up to 64 distinct labels of at most 512 characters each on the user message for display. Older clients ignore the field. Labels have no effect on routing, command execution or record access. A picked record still needs its `mentions` entry and a pull request travels as a Markdown link.

With `main-chat-v1`, `mainChat(botId)` returns the caller’s private, stable Main chat, creating it if needed. A summary marked `main` carries `activeFork` and `forks` (id and name). `changeMainFork(chatId, action, value?, expectedFork?)` resets context, forks at a zero-based message index, or switches to a saved fork id (actions `reset`, `fork`, `switch`). A chat detail includes its active fork so earlier pages from different forks never join. `createChat` and `forkChat` still create separate chats. `setProactiveChatMode("main" | "new")` sets the authenticated person's chat delivery preference across bots. Their `proactive.chatMode` follows in sync.

Main chat summaries with `canvasClear` support `changeMainFork(id, "clear" | "show", null, activeFork)`. A null marker means all messages are visible. Otherwise `{ before, at }` gives the first visible absolute message index and the clear time in Unix milliseconds. Only the creator can change it. This never resets a session or renumbers history.

With `chat-title-regeneration-v1`, `regenerateChatTitle(chatId)` asks the host's summarizer to generate and save a title and returns the title. Only the chat's starter or the owner can request it. It needs a message to summarize and does not change the automatic naming setting or add a turn.

With `chat-goal-v1`, the owner can use `changeChatGoal(chatId, change)` in a supported Botkins chat (`canGoal: true`). Its summary carries `chatGoal?: { id, title, description, links: string[], status: "active" | "paused" | "complete", reason?, revision }`. Send `{ action: "start", title, description, links }` to start, `action: "edit"` with the same fields to replace the objective, or `action: "pause" | "resume" | "stop"`. Include `expected` with the current goal's `revision` when one exists, including when starting after completion. A stale change fails. Pause keeps the objective for later. Stop clears it. Follow the chat summary for updates, including the engine's completion decision. Older hosts omit these fields. These goals belong to the chat session, separately from Goals on Today.

A project chat can include the same `agent` as `send` when starting a goal. The session keeps that agent on resume. The combined objective, including HTTP and HTTPS links, is limited to 4,000 characters. The engine reserves `pause`, `resume` and `clear` as standalone commands. An active goal can wait for a background task between replies. Stop also clears paused or completed goals, with confirmation on both clients.

With `stop-helper-v1`, `stopHelper(chatId, id)` stops one helper or one background command of the chat's turn and leaves the turn running. `id` is a helper's id (the id of the step that started it) or a background step's id. The computer offers it only for an item that carries `stoppable: true` on its `Subagent` or `Step`: set while that item runs and the model provider can stop it on its own (Claude Code once it has the task's id, GitHub Copilot through its task list; the others cannot), never after it ended. A stopped helper ends as "Stopped" with the detail "Stopped by you", a stopped command's step as "Stopped". The call rejects with a plain sentence when the item already finished, isn't part of the running turn, or the provider could not stop it. It needs the same permission as `stop`.

An MCP task is a `child-work-v1` row with `kind: "mcp"`. Only the local worker ID travels over Link. `stopHelper` requests cancellation on a stoppable row even after the originating turn ends. Keep showing the server's last confirmed state until the host reports the terminal outcome. Form requests use the existing request IDs and `respond` path. Phones never poll MCP servers.

With `child-work-v1`, the parts carry `childWork`: every subagent (`subagent_run`), teammate worker (`ask_teammate`), handed over task and background command that works now or ended in the last day, newest first after the ones that run, at most 40 finished ones. A row says `id`, `kind` ("subagent", "teammate", "helper", "task", "mcp", "agent" or "command"), `label`, the parent `chatId`, `runId` and `botId`, a teammate's own `workerBotId` (and `host` for one on another computer), `model` when known, `status` ("running", "waiting" on a request the person must answer, "done", "failed" or "stopped"), `started`, `finished`, `intent`, `latest` (its newest step), `steps` (a count), `detail` (why it failed or stopped) and `stoppable`. Two optional fields may follow, and a client shows the row as before without them: `parentAgentId`, the id of the worker that started this one (a client lists it under that row when the row is there, and at the top otherwise; the computer rolls Router workers under a listed parent into that parent's row, so it is rare), and `resultPreview`, the first 200 characters of its answer once it is "done" (`childWorkDetail` has all of it). A member is sent only the rows of chats they are in. `childWorkDetail(chatId, id)` answers one row with its `prompt`, its `result` and `log` (its steps, without tool text: `link.step` with the row's `runId` reads that), or null. Stop one with `stopHelper(chatId, id)`. Both calls need the same permission as `stop`. A computer without `child-work-v1` sends no `childWork`; a phone then shows workers only inside their chat's turn, as before.

Three optional fields say more about a row. A client that doesn't know them shows the row by its `status`, which is never "running" when nothing works on it.

- `state` is there when `status` has no word for what is true: `"review"` (the bot is done and a bot reviews it, with `status` "done"), `"queued"` (it waits for its bot, or was sent back) and `"held"` (it waits for another task, which `detail` names), both with `status` "stopped". A row with a `state` hasn't ended.
- `now` is what the worker does at this moment: the step of its plan that is in progress, else what it said it does, else the tool that runs.
- A task's `started` and `finished` count only the time its bot worked on it. `finished` equals `started` when it hasn't begun.

A row of kind `"command"` is a command that a call left running. Its `id` is the id of the step that started it, `intent` is the command and `detail` says how it ended. The step itself is done as soon as the call lets the command go, so take the command's status from the row. It stays "running" for as long as the command runs, also after the turn and a restart of the host, and `stopHelper(chatId, id)` stops it then too. When a command ended while no host watched, `detail` says that its result isn't known. The pill under a chat's face counts the rows of kind "command", "subagent" and "helper" that are "running" in that chat.

With `worker-message-v1`, a person can write to a subagent. A row that takes messages says `messageable: true`: a subagent a chat turn started with `subagent_run`. A teammate, an MCP task, a Router worker, a plugin profile's child and a group speaker's child do not. `messageWorker(chatId, id, text)` needs `agents` `chat`, takes up to 16,000 characters and answers `{ delivery }`:

- `"steer"`: the subagent works, its harness takes a message mid-turn, and the caller is the person its turn runs for. The message goes into its turn.
- `"queue"`: the subagent works and cannot be steered by this caller. The message waits and continues the subagent when its turn ends.
- `"follow-up"`: the subagent had finished. It runs again with its task, its saved conversation and the message. Its tool results from before are not kept. The row returns to "running" under the same `id`, and its new answer goes back to the parent chat as its earlier one did.

`childWorkDetail` then also carries `messages` (what people wrote and what the subagent said between its steps, oldest first, each with `role`, `text`, `time`, `steered` for a message that went into a turn and `by` for a team member's name) and `queued` (messages that wait, each with `id`). `result` stays the newest answer. A run's `agents` never carry this conversation. A client without the capability, or a row without `messageable`, shows the worker read-only. For a computer without it, show `Update <host> to do this from here.`


## Devices: list, rename, remove (`devices-v1`)

Any paired client may read the list of paired devices, rename one and remove one, as the person can in the host's own Settings.

| Call | Answer |
| --- | --- |
| `link.devices.list()` | `PairedDevice[]` |
| `link.devices.rename(id, name)` | `PairedDevice[]` as it is afterwards |
| `link.devices.setPerson(id, person)` (`device-person-v1`, owner only) | `PairedDevice[]` as it is afterwards |
| `link.devices.remove(id)` | `PairedDevice[]` that are left |
| `link.devices.pairStart()` (`device-pairing-v1`, owner phone/desktop only) | `RemotePairing`: opens a single-use, 5-minute pairing code on the host and returns `{ code, expiresAt, url, name, port, addresses, relay }`. Rejected for team members, gadgets, browser extensions, and locked hosts. |
| `link.devices.pairCancel()` (`device-pairing-v1`, owner phone/desktop only) | `{ ok: true }`: cancels any open pairing code on the host. |
| `link.host.rename(name)` (`host-rename-v1`, owner only) | `{ name }`: the computer's own name, up to 60 characters. Every device hears it as `meta.name`, and the computer's profile directory entry is updated with it. |

```ts
type PairedDevice = {
  id: string;
  name: string;          // the device ("iPhone 17 Pro")
  person?: string;       // who it belongs to ("Jordan"; device-person-v1). Absent until someone gives one
  platform: string;
  kind: "phone" | "desktop" | "gadget";
  gadget?: { board?: string; firmware?: string; botId?: string }; // a gadget's board and firmware, as it said them, and its bot (gadgets-v1)
  createdAt: number;     // when it was paired (ms)
  lastSeenAt: number;    // when it last made a call (ms; written at most once a minute)
  connected: boolean;    // heard from in the last 90 seconds
  current?: true;        // the device that asked
};
```

- Nothing of a key, a session or a notification address is in the list.
- `remove(id)` ends that device's sessions at once. Its next request is refused and its client goes to `"revoked"`. Its notification addresses, device-access choices, uploads and screen sharing go with it. The other devices keep their sessions.
- Removing the device that asks is unpairing (the same as `link.unpair`).
- An id that is not paired answers "That device is no longer paired."
- Show `person` first and `name` under it; with no `person`, `name` alone. `setPerson` refuses an empty name ("Give the person a name."). On a team member's device it renames the member too, and every device of that member.
- The `phones` part has one entry for each paired device, by id: `{ name, kind, platform, push?, sources? }`. It changes when a device is paired, renamed or removed, so a client's list can stay in step without asking.

### On the host itself

The host's app reads the same registry without a session, for its own Settings › Phone page:

- `link.status().devices`: each device with `id`, `name`, `person` (when it has one), `platform`, `kind`, `createdAt`, `lastSeenAt`, `connected`.
- `link.removeDevice(id)`, `link.renameDevice(id, name)`, `link.setDevicePerson(id, person)`.
- Events: `"paired"` (with the device) and `"status"` (after any change).

## Control computer

An owner first calls `link.screen.info({ pointer: true })`. Check `canView` before displaying the screen and `canControl` before sending input. An optional `pointer` gives the display id and normalized X/Y coordinates at the start of trackpad control. Use the `super` modifier only when the host advertises `superKey`.

When `info.video` is true, negotiate encoded video over the same encrypted connection used for input. Use a fresh UUID for each display or quality selection.

| Call | Response |
| --- | --- |
| `link.screen.video.open(id, { display, maxWidth, fps, mimeTypes })` | `{ mimeType }` with one of the decoder's offered formats |
| `link.screen.video.read(id, sequence)` | The next contiguous bytes, base64 encoded. Start at sequence zero. Repeating the latest read returns the same bytes. |
| `link.screen.video.close(id)` | Releases this encoder. A close for an earlier session cannot close a later one. |

The host can send fragmented MP4 with H.264 or WebM with VP8. Append each chunk to one decoder for the lifetime of the session. Wait for a decoded picture before enabling controls. Hosts without a compatible encoder and clients without a compatible decoder use `link.screen.frame`. Closing the viewer, revoking its screen access, or losing its pairing ends capture. A reader that disappears expires automatically.

## Working browser tab (`screen-tab-v1`)

With `screen-tab-recovery-v1`, when a paused tab cannot be viewed or Control is unavailable, `show` can return a recovery-only viewer (`kind: "recovery"`, `phase: "paused"`, `tabId: 0`, `canControl: false`). This viewer has no picture, browser identity, input or lease, even on Control. Only `stop` and `back` with `{ id, recovery: true, confirmed: true }` are valid. Confirm only after finishing private entry. The host checks live private fields or verifies closure before resuming. The owner can request `show` with `{ recovery: true }` even with sharing off. Never send a recovery confirmation to a host that did not return a recovery viewer.

Only an owner phone or desktop may call `link.screen.tab(action, options)`. Use the existing Screen owner check and level. Never start a grant from a card. Older hosts and clients continue to use displays. A missing tab is an error, not permission to try the primary display, a recent window image or another tab.

`show` starts a viewer on explicit request. It returns `{ id, kind, tabId, phase, canControl, frame?, browser? }`. `kind` is `native` or `extension`. A native `frame` uses the still-frame shape, without activity. For an extension, show the paired browser name and local tab number instead of a picture. Use the tab on that browser. The viewer ID belongs to one authenticated session. Never store it or put it in a chat, log or URL.

Send `{ id }` with each later call. `frame` can also send `after` (the last sequence number). Ask for one at a time. `take` waits for active work to finish and cancels queued work. Only after `phase: "control"` may the viewer send `input` with `events` (Screen actions) and the current `lease`. `back` requires the same lease and `confirmed: true` after the owner finishes private entry. It leaves bots needing a fresh observation. `stop` ends the viewer. It does not hand back control. A new viewer cannot reuse a previous lease. Never replay input on reconnect.

Private control can also end through an owner-only question in the original chat. No Screen panel is required. Only the device that took control or the local app can confirm. Link supplies device identity internally, never from the answer. Confirmation applies to that pause only, checks for unfinished private entry and allows a fresh observation, not payment or a retry. Closing a viewer, dismissing a question and sending an ordinary chat message cannot end private control.

## The screen's level, set from a phone (`screen-grant-v1`)

What paired devices may do with a host's screen is one setting: `"off"`, `"view"` or `"control"`. A host with a window sets it in its own Settings › Phone, and no client can change it. A **headless host** (a server with no window) has nobody at a window, so there, and only there, a phone may set it. It is the one call that widens what clients can do, and it asks for more than a paired session.

**What a headless host says.** Its app passes `backend.headless === true` and `backend.displayStatus()` (the display as it is now, read at each rebuild of the parts; the app calls `link.changed()` when it changes). The host then names `screen-grant-v1` in `meta.capabilities`, and the `host` part is:

```ts
type HostPart = {
  screen: "off" | "view" | "control";
  relay?: boolean;
  headless?: true;                                              // only a headless host
  display?: { available: boolean; kind?: string; note?: string }; // with headless: the display now ("xvfb"); note is one sentence for a person
  screenSetBy?: { deviceId: string; name: string; at: number }; // the phone that last set the level; absent when it was set on the host
};
```

A host with its own window says neither `headless` nor the capability, and refuses the calls below ("Change this on the computer itself."). `phones[deviceId].presence` is `true` for a device whose presence key the host keeps.

**The presence key.** When a phone pairs, it sends a second public key in the pairing's sealed hello: `presenceKey`, P-256, SPKI as base64url. The private half stays on the phone and can be used only after Face ID, Touch ID or the passcode, each time (`modules/botkins-presence`: the Secure Enclave where the phone has one). The host keeps the key on the device's record **only when the pairing request reached it directly over HTTP**, never through the relay. There is no way to add a key later: a device paired without one (an older build, a pairing through the relay, a phone with no passcode) pairs again to get one.

**A server behind its own relay (`screen-grant-relay-v1`).** A cloud server may have no network of its own that a phone can join: phones reach it only through a relay that runs on the server itself. Its app says so with `relay: { url, own: true }` (the headless host: `BOTKINS_RELAY_OWN=1`). While that relay is on, a headless host names `screen-grant-relay-v1` beside `screen-grant-v1`, keeps the presence key of a phone that paired through that relay, and takes the three calls below through it. Nothing else changes: the ticket, the signature, the phone and the headless host are all still required. The relay cannot make a grant, because it carries sealed messages and has no presence key. A client reads the capability to know that the relay is no bar. Without `own`, and on any other relay, the rules in this section hold as written.

**The calls.** All three are the link's own calls. Each is refused unless the host is headless, the call arrived directly (the transport is checked on every call, also in a session that was opened directly), and the device is a phone.

| Call | Answer |
| --- | --- |
| `link.screen.grant.begin(level)`, `level` `"view"` or `"control"` | `{ ticket, expiresAt }` |
| `link.screen.grant.confirm(ticket, signature)` | `{ screen }`, the level now in force |
| `link.screen.revoke()` | `{ screen: "off" }` |

- A **ticket** is 32 random bytes as base64url. It lasts 60 seconds, works once (a refused `confirm` uses it up), and belongs to one session, one device, one level and this host. A device has one open ticket; asking again ends the one before. Any change of the level, the session ending and the device being removed end it.
- The **signature** proves a person confirmed on that phone. The phone signs the UTF-8 bytes of `JSON.stringify(["botkins-screen-grant-v1", serverId, deviceId, level, ticket])` with its presence key: ECDSA P-256 with SHA-256, the signature as DER in base64url. `grantMessage` in `src/link/client.ts` and in `link-host/grant.mjs` builds that text, and a test holds the two equal.
- `revoke` needs no ticket and no signature: taking access away is one step. A phone without a presence key can still revoke.
- The level and `screenSetBy` are kept in `link.json` until changed, over a restart too. The host's own setting (`setScreenMode`) clears `screenSetBy`.
- The sentences a client may get: "Change this on the computer itself." / "This can't be changed through the relay. Connect to the computer's own network and try again." / "Only a paired phone can change this." / "Pair this phone with the computer again to change this from the phone." / "That confirmation ran out. Try again." / "This phone couldn't confirm it was you. Try again."

**No bot can reach it.** These calls are answered only inside a paired device's sealed session. They are not among the app's calls a client may make (`REMOTE_METHODS`), no tool a bot has on the host or on a phone touches them, and the host's app registers no remote method, command-line tool, bot tool or MCP tool for grants. On the headless host the link and its pairing store run in a container of their own, apart from the one that runs the bots, their tools and the display; the bots' container holds no grant method and can't read the host's identity or the owner's pairing file. On the phone only the Screen section of the computer's page makes the calls, from a tap by the person, after a question that says what the level grants; nothing a bot sends (a message, a custom view, a notification, a phone tool) can start it. `tests/screen-grant.test.ts` checks the host's rules, the phone's states and that these are the only callers.

## People in a chat, and each person's own view (`team-people-v1`)

A **person** is the owner (id `"owner"`) or a member (their member id). The owner is named by the name on one of the owner's devices ("Your name"), else by the computer's name.

**A chat's people** are its starter (`createdBy`, or the owner when there is none) and those invited. Invites are kept in the link's store (`team.chats`, by chat id), never in the workspace.

- `ChatSummary.invited?: string[]` goes to the owner and to the chat's people. The `team` part has `people: { id, name }[]`: the whole team for the owner and for a member with permission to invite people; for anyone else only the owner and the people of the chats they are in.
- `link.team.inviteToChat(chatId, personId)` and `link.team.removeFromChat(chatId, personId)` answer the invited list afterwards. The chat's starter or the owner invites and removes; someone invited may take themselves out. A chat holds up to 20 people.
- An invited reader can read the chat. Sending, stopping, answering questions and forking depend on the role. An invite never widens a role: a person whose role can't use the chat's bot can't be invited ("That person's role can't use this chat's bot. Change their role in Team settings first."), and loses the chat if their role later loses the bot. They may not rename, compact or delete it, change its model, project or schedule, or invite. Their messages carry their name, and a turn they start runs under the narrower of the starter's limits and their own (decided by the host's app).
- Whom the bot is told it is talking to is the host app's own (`team-turn.mjs`); no call or field is added. Every turn starts with one line that names the person it is for by their Botkins name and person id, never by an email or the computer's account; the owner nobody named is left out. In a chat of more than one person each person's message also starts with their name (`[Sam] ...`), and the line lists the chat's people. A routine's, task's or panel refresh's turn is labelled as started on its own, never as the owner's. A teammate asked through `ask_teammate` is told whose request it is. Phones show the name over someone else's message from `author` (and, for the owner's, from `people`) in a chat of more than one person.
- Removing a member drops their invitations and their view. Deleting a chat through the link drops its people and everyone's marks on it. Taking a person out of a chat ends that chat's card on their phones.
- For the app on the host: `link.chatPeople(chatId)` → `{ createdBy, invited }` (never throws), `link.inChat(chatId, personId)`, `link.notifiesOwner(chatId)`, `link.inviteToChat`, `link.removeFromChat`, `link.removeChatPeople(chatId)`.

**Who is notified.** A chat's alerts (reply finished, routine result, Live Activity, a bot's question) go to its people only. An owner device does not hear of a member's chat unless the owner was invited. One exception: a request only the owner can answer (`permission`, `secure`) goes to the owner's devices whoever's chat it is.

**Each member's own view.** A member's `setBotFlags` (`hidden`, `pinned`), `reorderBots` and `setChatFlags` (`pinned`, `archived`, `unread`) are kept in the link's store (`team.views`, by member id) and never reach the app. So the owner's hidden bot is not hidden for a member, and a member's read mark is their own. Arranging one's view needs only `agents.view`. Other flags of `setBotFlags` (`teamwork`) still reach the app and need `agents.manage`; a `sectionId` from a member is dropped. A member's unread: since they last marked the chat read; before that, as the workspace says for a chat they started, and unread for one they were invited to.

**What a member is sent** beyond the cut above: bots without `origin`, and without `instructions` and `clarificationInstructions` unless the role manages bots; no `sections`; `panels` and `board` only for bots the role may see; a custom view in a chat (`link.frame.*`) and a chat's card (`link.push.activity`) only for chats they are in; a view on a Today panel they are sent follows Today's rule. A chat a member starts is marked read for them from the start.

**Routines.** When the app names `routine-owner-v1` (it stamps `createdBy` on a member's routine and its chat), a member may change, run, enable, duplicate or delete only a routine they made.

With `team-permissions-v2`, the owner can share selected project checklists, attached files and tasks. With `team-controls-v1`, a role can select wiki paths and workflow IDs, or opt into all eligible items. See the [Teams permission reference](../../docs/teams.md).

## Admin mode: what an owner device is shown

Decided by the owner on 2026-11-20: "the owner should be able to [open a member's private space], but the owner should not automatically be forced to see everyone else's spaces, agents, chats, etc. Only when toggling maybe an Admin Mode on from within settings."

**Admin mode changes what the owner is shown, never what the owner may do.** It is a way of looking, not a lock: `authorize` and `spaceCan` are unchanged, and a call from the owner that names a member's chat or space passes with it off. It is each owner device's own (a flag on the device record), off at first, so turning it on at the desk does not fill the phone. The app's own window keeps its own.

**With Admin mode off, an owner device is sent what the person `"owner"` is part of** (`ownerParts` in `team.mjs`, pure, tested):

- `chats`, and `live`, `runs`, `chat:<id>` and `run:<id>` with them: chats the owner started or was invited to (`inChat(team, chat, "owner")`).
- **A request only the owner can answer** (`permission`, `secure`) still reaches the owner from any chat. While it waits, its chat is listed for the owner, so it is answered where it is; when it is answered the chat leaves the list again. Join requests are the owner's as before.
- `spaces`: the spaces the owner made, and those shared with the owner (a grant for `"owner"`, all members, by link). `panels` and `board`, for older apps, by the same rule.
- `bots`: without a bot a member made (`createdBy` on the bot, stamped by the app for `addBot` and `duplicateBot` from a member), unless a listed chat or a listed space uses it. A bot from before the mark has none and counts as the owner's.
- Everything that is the owner's alone stays as it is: credentials, team administration, device controls and host settings.

**With Admin mode on:** everything, as before, each member's thing marked with its maker, and "From members" in All spaces.

- `meta.you` for an owner device is `{ kind: "owner", admin: boolean }`. A host from before this says no `admin`, and shows everything.
- `link.team.setAdminMode(on)` → `boolean`: owner only, for the calling device. A member's device has none ("Only the owner's own devices have Admin mode.").
- For the app on the host, whose window has no device: `link.ownerParts(parts)` cuts its own snapshot's lists the same way (`chats`, `live`, `runs`, `bots`, `panels`, `board`, whichever are given), and `link.spacesFor("owner", { admin: false })` answers the owner's spaces without the members'.
- An app from before Admin mode on a new host is an owner device with it off, and cannot turn it on: it lists what the owner is part of until it is updated.
- **Notifications do not change**: they already go only to a chat's or a space's people.
- **Words, both apps:** the switch **Admin mode** in Settings › Team, with the line "See every member's spaces, bots and chats." While it is on, the tag **Admin mode** beside the computer's name.

## Topic channels (`topic-channel-v1`)

A topic channel is a persistent conversation with one to six bots on one computer. It has its own messages, separate from each bot’s Main chat and from connections to messaging apps. The chat summary contains `topicChannel: { purpose: string }`, `botIds` and `botId`. The first bot in `botIds` is the Lead and matches `botId`. One bot replies per message. An explicit @mention takes priority, followed by a clear match to a specialist. The Lead answers when the choice is unclear.

- `createTopicChannel(botIds, title, purpose)` returns the new chat ID. A member needs the same permissions as for a group chat, including access to every bot.
- `updateTopicChannel(chatId, botIds, title, purpose)` returns the same chat ID and keeps the conversation. The owner or the channel’s creator can edit it. Members also need chat management permission and access to all current and proposed bots.

Supply distinct bot IDs in Lead-first order. The name has 1 to 120 characters and the optional description has up to 500. Send an empty string for no description. Check the target computer’s capability before offering either change. Existing group chats keep their usual reply behavior.

## Sections on the Chats screen (`chat-sections-v1`)

Asked for by the owner on 2026-11-20: a person makes sections on the Chats screen, and puts a chat in one by a hold and a move, or from the chat's menu.

**A section is a person's own way to group their chats.** Nobody else sees it, and it changes nothing about a chat. So it is kept where a person's other marks on chats are for a member: by the link, in the team (`team.views[person].chatSections`, with `person` `"owner"` or a member's id), for the owner as for a member. The app's workspace knows nothing of it, and the link names the capability.

**What a device is sent**

- `chatSections`: `{ id: string; name: string }[]`, the caller's sections in their order. A part of its own, beside `sections` (which stays the owner's sections for bots on Home).
- `ChatSummary.sectionId?: string`: the section the caller put that chat in. It is the caller's: two people in one chat each see their own, or none. With Admin mode on, a member's chats come to the owner with no section.

**Calls** (the link's; the caller is the person)

| Call | Answer |
| --- | --- |
| `link.chats.addSection(name, filters?, chatId?)` | the new section's id (`cs_` and 11 characters); it goes to the end |
| `link.chats.renameSection(id, name, filters?)` | `null` |
| `link.chats.deleteSection(id)` | `null`; its chats stay in the list, in no section. A section that is gone is no error |
| `link.chats.orderSections(ids)` | `null`; the caller's order. Ids they do not have are dropped; a section not named keeps its place after the named ones |
| `link.chats.setSection(chatId, sectionId \| null)` | `null`; one of the caller's chats goes in a section, or in none |

- A name is 1 to 40 characters after trimming, with no control character, and no two of a person's sections share one (compared without case). At most 30 sections a person.
- With `chat-section-filters-v1`, a section may also carry `filters?: { keywords?: string[], botIds?: string[] }`. Each chat summary carries the caller’s automatic matches in `matchedSectionIds?: string[]`. The phone includes a chat if its manual section or any automatic match names the selected section.
- Keywords match case-insensitive substrings of the title or any user or assistant message in the current conversation. Each filter matches any of its values. When both filters are present, both must match. Empty filters leave a manual section. Omitting filters on rename preserves them. On creation, an optional chat ID files that chat in the same operation.
- A chat has at most one manually assigned section. Only a chat the caller is in (started, or was invited to), and only a section of their own.
- A member needs `agents.view`, as for the list itself.
- A chat that is deleted leaves every person's sections. A member who is removed takes theirs along.
- The computer's sentences: "Give the section a name of up to 40 characters.", "You already have a section with that name.", "You have 30 sections. Delete one first.", "This section no longer exists.", "This chat no longer exists."

**For the app on the host**, whose window has no device, the same as methods of `LinkHost`, each taking the person first (`"owner"` for the window): `chatSectionsFor(person)` → `{ list, of }` (`of` is chat id → section id), `addChatSection(person, name)`, `renameChatSection(person, id, name)`, `deleteChatSection(person, id)`, `orderChatSections(person, ids)`, `setChatSection(person, chatId, sectionId | null)`. `LinkHost` emits `"status"` when they change. The desktop app used as a member of another host gets the part and the calls like a phone.

**On the Chats screen, both apps**

- The order: **Pinned**; then each section, in the person's order, with its chats newest first; then the chats in no section by day (**Today**, **Yesterday**, **Earlier**), as now. A pinned chat shows under Pinned, as a pinned bot does on Home. A section shows also when it is empty. While searching, only groups with a match show.
- A hold and a move on a chat drags it: onto a section to put it there, onto a day's group to take it out of its section.
- A chat's menu gains **Move to section**: each section (the chat's own checked), **None**, then **New section…**.
- A section's menu: **Rename…**, **Move up**, **Move down**, **Delete section…**.
- A section folds with a tap on its heading, while the app is open. A folded section opens while a search is on, so its matches show.
- While a chat is dragged and the list has no day's group to drop it on, a place labelled **None** (the menu's word) takes it out of its section.
- A section whose only chats are pinned says "No chats here yet." like an empty one.
- The phone also has a **New section** chip under the search, which makes an empty section; the window makes one from a chat's menu.

**Words. These are final for both apps; they are the words bot sections on Home already use.** "Move to section", "None", "New section…". The prompt: title "New section", line "<chat's title> moves into it.", button "Create section". "Rename section" with "Rename". "Delete “<name>”?" with the line "Its chats stay. They move out of the section." and the button "Delete section". An empty section's line: "No chats here yet." Without the capability the menu has no "Move to section" and the list is as before.

## Message pins (`message-pins-v1`)

When an older computer omits the pin list, the phone keeps the selected messages in its protected storage for that pairing and person. Threads shows those pins on this phone, including after the computer upgrades. New pins on an updated computer use the host protocol below.

A message pin is private to the person who saved it. The host persists it in `team.views[person].messagePins[chatId]`; it is never a chat-level or workspace mutation. A capable host includes `ChatSummary.messagePins` on every accessible chat, as an empty array when that person has no pins.

```ts
type MessagePin = { index: number; preview: string; time?: number; fork?: string; pinnedAt: number };
```

Pins are keyed by `(fork, index)`, so one conversation can retain separate pins from separate forks. For a main chat, an omitted fork means the current active fork when one is known (older chats without fork metadata remain forkless). `preview` is derived from the persisted source message, using its text/content fallback (then an attachment name, card title, or `Message`). An add validates that the caller may access the chat and that the index, optional time, and fork exist in that source. An add is idempotent when the saved timestamp still matches; if the same identity now has a different source timestamp, it replaces the stale pin. A remove uses only the saved identity, so it still works after its message or old fork is deleted; when a timestamp is supplied, it must match the saved pin, preventing removal of a replacement. Optional `time` and `fork` sent as `null` are treated as omitted.

| Call | Answer |
| --- | --- |
| `link.chats.setMessagePin(chatId, index, pinned, time?, fork?)` | `null`; adds or removes the caller's private pin |

The call requires `agents.view`, as for the chat list. The host's app-side equivalents are `messagePinsFor(person, chatId)` and `setChatMessagePin(person, chatId, index, pinned, time?, fork?)`.

## Chat transcripts (`chat-export-v1`)

A chat's transcript as one file, in Markdown, plain text or CSV. The computer that holds the chat lays the file out (`link-host/chat-export.mjs`, mirrored to `desktop/desktop/link/chat-export.mjs`); a client never lays one out itself, so every device gets the same file. The computer's app names the capability.

| Call | Answer |
| --- | --- |
| `exportChatText(chatId, { format?, fork?, includeTools?, timeZone? })` | `SharedFile`: `{ name, text }` |

- `format` is `"md"` (the default), `"txt"` or `"csv"`. `name` is `<chat-title-slug>-<YYYY-MM-DD>.<ext>`, the date in `timeZone`.
- `fork` names one of a Main chat's forks by its id or its name; without it, the active fork. `includeTools: true` adds each agent turn's tool calls as short lines. `timeZone` is an IANA name (the client's own, so the times read as the person's); without it, the computer's.
- **Who may export:** the call needs `agents.view`, and it names a chat (`CHAT_METHODS`), so a member exports only a chat they started or were invited to, and its bot must be one their role sees. Someone invited may export (it reads, it changes nothing). The app checks the person again with the person the link puts in after the arguments. Another person's proactive alerts are never in it.
- **What is in it:** one turn for each message, labeled `Human` (the person's display name) or `Agent` (the bot's name; in a group chat each bot by name), with its time in `timeZone` and its offset. Left out: interim and progress messages, tool calls and their output (unless `includeTools`), reactions, Botkins' own notes and commands, approval answers, a reply a bot kept silent, and the prompt a routine, a task or a panel refresh sent. A card is the line `[Card: <title>]`; a file is named, never put in.
- **Markdown:** a header (title, bots, people, export time, message count), then `### <speaker> · <Human|Agent> · <time>` for each turn, separated by `---`. A message's own Markdown is kept as it is.
- **Plain text:** the same, without Markdown: `[<time>] <speaker> (<Human|Agent>):`, then the text, with a blank line between turns.
- **CSV:** RFC 4180 with CRLF line ends and a UTF-8 byte order mark, so Excel opens it cleanly. Columns `index,timestamp,role,speaker,text,attachments` (`tools` after them with `includeTools`); `timestamp` is ISO 8601 with its offset. A cell a spreadsheet would run as a formula starts with `'`.
- The link cuts the call to a chat id, one of the three formats, a fork name and a time zone. The computer's sentences: "This chat no longer exists.", "That chat belongs to the owner or another member.", "Choose a format: md, txt or csv.", "This Main chat has no fork …", "That time zone is unknown." A file over 4 MB is refused in words (`files-v1`).
- On the computer itself, the window's Export menu asks for the same file and saves it with the save dialog (`saveChatExport`), and `botkins chats export` prints or writes it.

## Artifact versions (`artifacts-v1`)

File metadata in `artifacts.list`, `artifacts.resolve`, `artifacts.read` and `projectArtifacts` includes an optional opaque `version` string. Compare versions for equality on the same computer and file. `time` describes the index entry. It can stay fixed across edits, or change when someone sends an unchanged file again. Keep using `id` for calls.

Refresh visible paths when `revs.artifacts` changes. Reuse a download or thumbnail only for the matching file version. Discard a transfer if the version changes between chunks. Older hosts omit `version`, so clients fall back to the entry's ID, time and size.

### Editing a Markdown file (`markdown-files-v1`)

The owner's phone or computer reads the complete file with `artifacts.read`, keeping its computer, ID and version together. `artifacts.saveMarkdown(id, { version, markdown })` replaces that existing Markdown file only if the version still matches. It returns `{ version }` for the next edit and advances `revs.artifacts`. Never route on text in `markdown`. The file and its replacement must each fit in 2 MiB of UTF-8. A partial preview cannot be saved. A conflicting save leaves the editor open with the person's changes.

Members, gadgets and older hosts cannot save changes to the original. `markdownReadOnly: true` on the first chunk also marks managed files, such as approved plans, and files the host cannot safely replace. Download works on the viewing device and does not write to the host. The Plan reader continues to save drafts through its own revisioned actions. Opening or saving a regular Markdown file never starts a chat turn.

### An HTML page at full size (`page-preview-v1`)

The computer keeps each version of an HTML page a bot sent and can draw the top of it. Without the capability a client asks none of this and shows no versions. The shapes are in `desktop/src/shared/pagePreview.ts`. A page can be 16 MiB.

| Call | Answer |
| --- | --- |
| `artifacts.read(id, { versions: true })` | `{ versions: [{ version, time, size }] }`, newest first |
| `artifacts.read(id, { at, offset, length })` | a piece of saved version `at`, as an ordinary chunk |
| `artifacts.read(id, { offset, length, screen })` | the ordinary chunk. The computer notes `screen`, the box this device draws the page in |
| `artifacts.thumbnail(id, { size, screen })` | the top of the page at `screen`'s width, or `null` when the computer has nothing to draw it with |

- `screen` is `{ label, width, height, top }` in CSS pixels: a label of at most 40 characters, 200 to 4,000 each way, and at most 400 of room above the page's start.
- An artifact with saved versions says how many in `pageVersions`.

## A project's artifacts (`project-artifacts-v1`)

A project keeps a list of artifacts: `Project.artifacts?: string[]`, artifact ids, newest attached first, at most 200, left out while empty. The computer's app names the capability. Attaching changes nothing about the artifact and gives a bot nothing new.

| Call | Answer |
| --- | --- |
| `addProjectArtifact(projectId, artifactId)` | the list of ids afterwards; one that is there moves to the front |
| `removeProjectArtifact(projectId, artifactId)` | the list afterwards; not attached is no error |
| `projectArtifacts(projectId)` | `{ items: Artifact[] }`, described as `artifacts.list` describes them |

The link cuts each call to a project id (200 characters) and an artifact id or path (4,096). Only the owner can attach and detach files. A member with `projects.files` may list and read files attached to a selected project. The computer's sentences: "This artifact no longer exists.", "A project holds up to 200 artifacts. Remove one first.", "Unknown project". An artifact that is gone drops out of the list by itself.

## The shared work of a channel (`channel-work-v1`)

A project and a topic channel are two forms of one channel. The phone lists each once (`channelList` in `desktop/src/shared/channel.ts`) and opens either by any of its ids: the project’s, the topic channel’s chat or the project’s own chat. The computer names the capability.

**What a project adds**, each left out while there is nothing: `channel: { chatId?, botIds? }` (the topic channel it grew from, and the bots chosen for it), `goals` and `repo`. The Lead is the project’s `coordinator.botId`, or a topic channel’s first bot.

- A goal is `{ id, text, done, author, createdAt, updatedAt, updatedBy? }`. An author is `{ kind: "person" | "bot" | "guest", id, name }`.
- `repo` is `{ repository, base, state, pause?, tip?, syncedAt?, checkedAt?, attachedAt?, branches? }`. `state` is `synced`, `syncing`, `waiting` or `paused`. A pause is `{ reason, message, fix, at, files? }`: show `message` and `fix` as they come. A branch is `{ chatId, title, botId?, branch, state, pause?, syncedAt?, note?, recheck? }`. Show Synced only when `state` says so.

The first argument of every call is the channel, by any of its ids. For `repositories` it is any id of the computer the channel will be on.

| Call | Answer |
| --- | --- |
| `channelWork.repositories(ref)` | The names (`owner/repo`) this computer’s GitHub sign-in can open, latest first. Empty without a sign-in. |
| `channelWork.grow(ref)` | The channel’s project id. A topic channel gets its project the first time. |
| `channelWork.update(ref, patch, base?)` | `{ title, purpose, botIds, leadId }`, or a conflict. `patch` holds only what changed. |
| `channelWork.saveGoal(ref, { id?, text?, done?, base? })` | The goal, or a conflict. No `id` adds one. `base` is the `updatedAt` the edit started from. |
| `channelWork.removeGoal(ref, goalId, base?)` | `null`, or a conflict. |
| `channelWork.saveBrief(ref, text, base)` | `{ text, updatedAt?, updatedBy? }`, or a conflict. `base` is the `updatedAt` that was read, or `null` for none. |
| `channelWork.history(ref)` | Changes, newest first: `{ id, at, what: "details" \| "goal" \| "brief", author, before, after }`. |
| `channelWork.restore(ref, entryId)` | Puts back what that change replaced. It is a change of its own. |
| `channelWork.attachRepo(ref, { repository, base? })` | The `repo`, or `{ needsBase: true, branches }` when it has no `main`. Then nothing is attached and the owner chooses a branch. |
| `channelWork.detachRepo(ref)` | `null`. The folder, the branches and all work stay. |
| `channelWork.syncRepo(ref, accept?)` | The `repo` at once, `syncing`. How it ends arrives with the projects. `accept` takes a rewritten history, after the person confirms it. |
| `channelWork.resolveConflict(ref, chatId)` | The id of the chat where the Lead works on that branch’s conflict. |

- **A conflict** is `{ conflict: { current } }`: someone changed the same thing meanwhile and nothing was written. `current` is what is there now, or `null` when it was removed. Show both versions and let the person choose.
- **The Lead is replaced by choice.** Taking the Lead out of `botIds` without naming another `leadId` is refused.
- **The owner** makes every call. A member whose role may contribute to the project may also save and remove its goals.
- With several computers the channel’s id picks the computer, and bots and chats in answers come scoped. The words of a goal or a Brief are never read as ids.
- **Every field here is additive** and left out while there is nothing. A phone without the capability ignores them, and a computer without it sends none. The Rust host has to match this section: the same names, answers, conflicts and refusals.

## A project's notebook (`project-notebook-v1`)

A project's working notes in one view: what bots left each other on its tasks and in it (a finding, a decision, a blocker or a handoff), and the owner's own. The computer's app names the capability. The shapes are shared: `desktop/src/shared/projectNotebook.ts` (`NotebookQuery`, `NotebookPage`, `NotebookNote`, `NotebookInput`).

| Call | Answer |
| --- | --- |
| `projectNotebook(projectId, query?)` | `NotebookPage`: `{ notes, next?, pages?, related? }`. The first wiki result also includes up to 12 current notes whose topics match its pages. |
| `saveProjectNote(projectId, input)` | the `NotebookNote` written |
| `resolveProjectNote(projectId, noteId, reason?)` | the `NotebookNote`, resolved |

- `query.view` is `"overview"` (the default: the current notes, balanced across the kinds), `"journal"` (every note, newest first, resolved ones too; pass `next` back as `cursor` for the next page) or `"wiki"` (the project's wiki pages in `pages`, and the notes suggested for the wiki). `query.history`, a note's id, answers that note's revisions instead, newest first. `query`, `kind`, `author`, `topic`, `task`, `since`, `until` and `limit` (1 to 100) narrow it.
- `input` is `{ kind, text, topic?, branch?, pr?, commit?, artifact?, suggestWiki?, replaces? }`. `text` is up to 600 characters and `topic` up to 120. A note never says who wrote it: the computer marks the owner's note `author: "person"`. The link drops any other key. Wiki pages are written with the wiki's own calls (`createWikiPageFor`, `saveWikiPage`).
- A note's `id` is its own on its computer, named with its project. With several computers, a note's `botId` and `task.id` come scoped like any other id; the project id picks the computer, never a note's words.
- **Only the owner** reads and writes the notebook: notes can come from work nobody watched. A member's call is refused with "Only the owner can do that." The link cuts each call to a project id (200 characters), a note id (80) and a reason (200). The computer's sentences include "Unknown project" and "There is no note with that id.".

## A channel's guests (`channel-guests-v1`)

Someone without Botkins opens a private link and reads, or reads and writes, one channel in a browser. The computer's app names the capability. The shapes are shared: `desktop/src/shared/guests.ts`. A channel is named by its project's id or its topic channel's chat id.

| Call (the owner's own devices only, never a gadget) | Answer |
| --- | --- |
| `guestLinks(channel)` | `{ links: GuestLink[], ready }`; `ready` is false while the relay is off |
| `createGuestLink(channel, { name?, access?, expiresAt? })` | `{ link, url }`. Default: `write`, 7 days, at most 90. `url` is in this answer alone |
| `updateGuestLink(channel, id, patch)` | the link |
| `renewGuestLink(channel, id)` | `{ link, url }`: a new secret for the same guests, also for a link that still works; the old address and its open pages end |
| `turnOffGuestLink(channel, id)` | the link, off. Open pages end at once, waiting messages and a running answer are dropped |
| `previewGuests(channel)` | the view a guest gets |

A link a bot made for the owner has `waiting: true` and no address yet. `renewGuestLink` gives the owner one, so the secret is in no model request, tool result or chat history.

**The address** is `<relay>/g#<link id>.<secret>.<computer's link key>.<relay room>`. The part after `#` reaches no server. The computer keeps SHA-256 of `"botkins-guest-v1\0" + secret`, never the secret.

**A guest's message** is `role: "user"` with `from: { kind: "guest", id, linkId, name }`. The link adds `author: { memberId: "guest:<id>", name: "<name> (guest)" }`, so an older app shows another person and never the owner. `from.at` is when the guest sent it; a message that waits for its turn keeps that time in each view. A bot's answer to a guest carries `toGuest: true`. `chatPeople(chat).invited` holds `guest:<link id>` while a link is on.

**The browser's side of the wire** needs no change to the relay. A request is a `profile` request with this JSON body, taken only over the relay (404 on any other path):

- Open: `{ guest: 1, l, e, box }`. `e` is a one-time X25519 key. `box` is sealed with `HKDF(agree(e, computer), salt e, "botkins/guest/open/v1")`, AAD `guest-open:<l>`, and holds `{ s: secret, name?, visitor? }`. The answer is `{ guest: 1, e, box }`; `box` uses `HKDF(agree(e, computer) + agree(e, e'), salt e + e', "botkins/guest/answer/v1")` and holds `{ ok: { ask, channel, access, suggested } }`, `{ ok: { session, visitor? } }` or `{ refused, message? }`.
- Call: `{ guest: 1, s: session, n, box }`, sealed with the key for `botkins/guest/c2s/v1` (answers: `botkins/guest/s2c/v1`), the nonce of `n`, AAD `guest:<session>`. `n` only grows. `box` holds `{ op, args }`; `op` is `view`, `page`, `file`, `send` or `upload`.
- `{ guest: 1, lost: true }` asks for a new opening and `{ guest: 1, slow: true }` for a pause. `refused` is `off`, `expired`, `archived`, `gone`, `files` (upload them again), `full`, `name`, `read`, `slow`, `busy` or `bad`.

**For another host (the Rust port).** The workspace checks each request itself, in this order: the link exists and its channel does, it is not off, it has not expired, the channel is not archived, the session's `epoch` is the link's, the guest is in the link. Ids in a view are `SHA-256(link id, kind, id)` handles, looked up among the channel's own things only. A guest's turn opens no harness session: it is one model request with no tools, holding only that guest's view. Kept in `guest-links.json` (0600) and `guests/<link id>/`. `off`, `expired`, `archived` and `gone` end the session; an archived channel's links work again when it is back.

- **Uploads.** A file nobody sent is deleted after 30 minutes without a request that names it, when its link is turned off, and at the next start (`pending` in `guest-links.json` lists their folders, written before the file is). A refused `send` keeps its uploads. Room counts the files sent (`bytes`) plus those still waiting, and a guest has at most 10 waiting.
- **Memory.** A chat a guest wrote in keeps `hadGuest`, also in each member bot's view of it. It is never a private chat again, so nothing learns from it.
- **Approvals are the chat's own.** A guest changes nothing about them: Approve all, YOLO and saved approvals hold in the owner's turns. Only work that carries a guest's `agentOrigin` asks each time, as an outside agent's does. The bot tools that make or change a link use the same permission request as other tools.

## Image generation (`image-gen-v1`)

A bot makes pictures with the `generate_image` tool, on the provider the owner chose (Settings › Advanced › Image generation, on the computer and on the phone). The computer's app names the capability. A computer without it sends no `images`; a phone then shows nothing new.

**The item.** Each call is one entry of `Run.images?: ImageGen[]`, in the order they started, on the run like its other cards. It travels with the run in every form (whole, light steps, a steps patch's `metadata`), so a phone needs nothing more to follow it. The shape, and every rule of what it shows, is shared plain logic: `desktop/src/shared/imageGen.ts` (`ImageGen`, `imageGenView`, `imageGenLayout`; the phone re-exports it).

| Field | Meaning |
| --- | --- |
| `id`, `at` | The item's id, and when it started (ms): it sits in the turn by this time, as a screen card does. |
| `prompt` | What the bot asked for; a finished picture's accessibility description. |
| `status` | `"working"`, `"done"` or `"failed"`. |
| `width`, `height` | The asked shape as two numbers (3 and 2 for 3:2). The item keeps this shape in every state, so nothing moves when the picture arrives. |
| `count` | How many pictures were asked for, 1 to 4. |
| `progress`, `percent` | The provider's own progress while working ("In queue · 2 ahead", "Making the image · 45%"), and a share from 0 to 1 when it gives one. Both go when it ends. |
| `images` | When done: `{ path, width?, height?, mime?, size? }[]`. Each path is an artifact of the chat (source `media`), read with `artifacts.resolve`, `artifacts.thumbnail` and `artifacts.read`, and opened in the app's own picture viewer. |
| `failure` | When failed: `{ kind, detail? }`. `kind` is `refused` (turned down for its content), `setup` (the provider isn't set up), `provider` (the service failed, a rate or plan limit), `timeout`, `stopped`, `interrupted` or `invalid` (it sent something that isn't a picture). `detail` is the provider's own short message with anything secret taken out. |
| `provider`, `model` | Who made it, as shown ("OpenAI", "fal"). |
| `edit`, `inputs` | It changed pictures the bot gave it (their paths). |
| `again` | "Try again" is making it again after its turn ended. |

**Never a stuck grid.** An item still `"working"` in a run that is no longer `Working`, without `again`, was cut off: it shows as interrupted (stopped, when the run's `ending` is `"stopped"`). The computer also marks such items failed when it starts.

| Call | Answer |
| --- | --- |
| `images.settings(refresh?)` | `{ provider, aspect, foundryRoute, aspects, ready, needs?, providers: [{ id, name, key, reuses?, hasKey?, server?, serverDefault?, model, models, fixedModel, modelRequired, edits, keyUrl?, ready, needs? }] }`. Never a key. `refresh` asks Codex again whether it is signed in. |
| `images.set(patch)` | The same, after `{ provider?: id \| null, aspect?, models?: { [id]: name \| null }, servers?: { [id]: url \| null }, foundryRoute?: "auto" \| "images" \| "mai" }`. A server's new address removes the key saved for it. |
| `images.setKey(provider, key \| null)` | The same. For `openai`, `gemini`, `fal` and `compatible`; the key is an argument inside the sealed session, kept in the computer's vault, and never comes back. |
| `images.test()` | `{ ok: true, provider, model?, ms, image: { mime, width?, height?, size, base64? } }` (the picture only when it is at most 3 MB) or `{ ok: false, failure: { kind, message, detail? } }`. Nothing is saved. |
| `images.retry(chatId, runId, id)` | `{ ok: true }` at once; the item goes back to working and ends in place. Refused for a refusal, one still being made and one already made. |

Providers: `openai`, `chatgpt` (the ChatGPT subscription through the Codex sign-in; ready when Codex is signed in to a plan), `foundry` (the Azure Foundry model provider's endpoint and key), `gemini`, `fal`, `compatible` (an OpenAI Images API server), `a1111` (AUTOMATIC1111 / Forge) and `comfyui`. Shapes: `1:1`, `3:2`, `2:3`, `16:9`, `9:16`. The settings calls and `images.setKey` are the owner's (`images.setKey` from the owner's phone or computer only, never a gadget); `images.retry` is for the people in the chat, as sending is. The link cuts each call to its shape (`imageArgs` in `link-host/methods.mjs`). With several computers joined, the settings calls and `images.test` go to the selected Settings computer, or nowhere when it is not connected; `images.retry` goes by its chat.

The demo computer has all three states: say `image` to the demo bot for a slow success, `image fail` for a failure.

## A chat's workspace files (`workspace-files-v1`)

A read-only file browser beside a chat. It opens at the agent's workspace (the folder the chat works in) and can go up from there to the top of the disk, and into any folder the computer lets the app read. The computer's app names the capability. All three calls are the owner's (a member is refused as for every owner call): it is the same reach the owner already has through `artifacts.read` with a whole path. None of them writes, renames or deletes anything.

| Call | Answer |
| --- | --- |
| `files.places(chatId)` | `{ start, places: FilePlace[] }`: `{ path, name, kind: "working" \| "project" \| "home" \| "disk" }` |
| `files.list({ chatId, path?, after?, offset?, limit?, prefetch? })` | `{ path, name, parent, repo, entries: FileEntry[], omitted }` |
| `files.find({ chatId, path?, query, limit? })` | `{ path, query, items: FileMatch[], more, partial }` |

- **Where it starts.** `start` is the chat's working folder: a subagent's own folder, a job's or pipeline's worktree, the project folder the chat uses, or else the bot's own files folder for a one-bot chat. A chat with none (a group chat with no project) starts at the home folder. `places` are quick places to jump to, each once: the working folder, the project's other folders (up to 12), the home folder, and on Windows each drive. A place that no longer exists is left out. They are places, not limits.
- **`path`** is a whole path from the top of a disk (`/…`, or `C:\…` on Windows), at most 4,096 characters, with no `..` step, no NUL and no line break; the link refuses anything else, and the computer checks it again as `artifacts.read` does (no network share path, no reserved Windows name). Without `path`, `files.list` and `files.find` use `start`. `parent` is the folder above (`null` at the top of a disk). `repo` says the folder is in a git repository.
- **`FileEntry`** is `{ name, path, kind: "file" | "folder", size: number | null, mtime, hidden?: true, ignored?: true, link?: true }`, `path` whole. Folders come first, then names in natural order. Hidden entries (a name that starts with a dot) are listed and marked `hidden`; in a git repository what it ignores is marked `ignored` (one bounded `git check-ignore` per folder; no git means nothing is marked). A link is listed as what it leads to, marked `link`; a link that leads nowhere is a file with `size: null`. A list is one folder level and reads no file's contents. A folder lists at most 2,000 entries; `omitted` counts the entries after the ones sent. An app asks for a page: `limit` (1 to 2,000) and `after` (`{ kind, name }`, the last entry it shows: the page starts at the first entry after it in the order, there or not, so an entry removed or renamed above it hides nothing). `offset` (the entries to skip) also pages, for an app from before `after`. A big folder's first page comes back without the computer looking at the rest (the apps ask for 500 and show "Show more"). `prefetch: true` marks a read ahead of a click (a pointer resting on a folder): the computer refuses it unread for a folder a Mac guards with a question (Desktop, Documents, Downloads and the like, and a disk), so the question never shows without a click. A computer from before pages ignores both and sends up to 2,000, so an app tells a paged answer by `entries.length <= limit` with `omitted > 0`.
- **A folder the computer refuses** (no permission, or a Mac's privacy-protected folder that Botkins hasn't been allowed into) is refused in plain words: "Botkins can't open “Documents”: the computer doesn't allow it." with, on a Mac, where to allow it. A folder still waiting on a Mac's question after 5 seconds answers "The computer is still asking whether Botkins may open “Documents”. Answer on the computer, then try again." The computer asks the system once for a folder while it waits, and remembers a refusal for 30 seconds, so a phone never raises the question again and again.
- **`files.find`** finds files and folders by name under `path`: from `git ls-files` (tracked, and untracked files that are not ignored) inside a repository, else a walk. The walk follows links but never into a folder it has been in, goes at most 12 folders deep, skips `.git`, `node_modules` and hidden folders, and on a Mac does not go into the folders it guards (Desktop, Documents, Downloads, Library, Movies, Music, Pictures, and the disks under `/Volumes`) unless it starts inside one. It looks at no more than 50,000 files and stops after 8 seconds; `partial` says it stopped early. The query is 1 to 200 characters and matches a name or path by substring or, failing that, by its letters in order. `limit` is 1 to 200 (50 when left out). `FileMatch` is `{ name, path, kind }`, best first; `more` says more matched.
- **Contents** come through `artifacts.read` with the file's whole path, and its preview kinds; there is no second reader.
- The computer's other sentences: "This chat isn't on this computer.", "That folder can't be shown.", "That folder doesn't exist any more.", "That folder can't be read.", "Type something to find."
- On the computer itself, the side pane's Files tab uses the same calls, and `botkins files places|ls|find` prints them (`--json` for the answers as they are).

## The computer's own updates (`app-update-v1`)

A phone can see which Botkins its computer runs, check for a newer release, and start the update. On a server (the terminal host) the phone is the only screen, so this is how it is kept up to date. The computer's app names `app-update-v1` in `meta.capabilities` when it can report on updates.

```ts
type AppUpdate = {
  status: "idle" | "checking" | "current" | "available" | "downloading" | "restarting" | "error";
  current: string;        // the installed version
  latest?: string;        // the newest release on offer, once checked: stable, or a preview when `preview` is true
  latestIsPreview?: boolean;  // `latest` is a preview: published, and not the latest release yet
  currentIsPreview?: boolean; // the installed version is one
  canInstall: boolean;    // this copy can install `latest` by itself
  installer?: string;     // for information only
  message?: string;       // one sentence from the computer: why it can't, or what failed. Shown as it comes.
  auto?: boolean;         // present only on a host that can install by itself; false until switched on
  last?: { at: string; from: string; to: string; ok: boolean; message?: string }; // how the last install ended, kept across the restart; `message` with `ok: true` is a note about an install that worked
  preview?: boolean;      // the "Preview builds" switch; absent on a computer that can't take one
  previewNote?: string;   // one quiet sentence: why no preview is offered
  backup?: string;        // the folder on the computer that holds the last copy of its data
  dataCopy?: { state: "saving" | "failed"; message?: string }; // the copy made once after the release that changed the host; absent when there is nothing to say of it
  back?: { version: string; canInstall: boolean; message?: string; warning?: string }; // an earlier release can be gone back to
};
```

| Call | Answer |
| --- | --- |
| `appUpdateStatus()` | `AppUpdate` as it is now |
| `checkAppUpdate()` | `AppUpdate` after asking for the newest release |
| `installAppUpdate()` | `AppUpdate` (`downloading`, then `restarting`) |
| `setAppUpdateAuto(on: boolean)` | `AppUpdate`; refused where `auto` is absent |
| `setAppUpdatePreview(on: boolean)` | `AppUpdate` (`checking`); refused where `preview` is absent |
| `goBackAppUpdate()` | `AppUpdate` (`downloading`, then `restarting`); refused where `back` is absent |
| `dismissAppUpdateCopy()` | `AppUpdate`; the copy that `dataCopy` says couldn't be saved isn't mentioned nor tried again |

- **No call takes a version, an address or a channel.** Where a release comes from is fixed on the computer. `setAppUpdateAuto` and `setAppUpdatePreview` take exactly one boolean; the link refuses anything else (`link-host/methods.mjs`). `goBackAppUpdate` and `dismissAppUpdateCopy` take nothing.
- **The owner's devices only.** A team member's device may not make these calls (`link-host/team.mjs`), and no part a member gets says more about updates than the app's version in `meta`.
- **Directly and through the relay.** Unlike the screen grant, these calls are allowed over the relay too, for the owner's devices of either kind (a phone, or another computer's Botkins app): a server is usually reached through the relay, and starting its update from a phone is the point.
- **Installing restarts the computer's Botkins.** The link drops and comes back, and it can drop before `installAppUpdate` answers: a client then asks `appUpdateStatus()` before it calls the install a failure. Afterwards `appUpdateStatus().last` says how it ended, a rollback too (`ok: false`, and `message` says what happened). `message` can also come with `ok: true`: the install worked, and the computer has one more thing to say about it (for example, that it kept its older system files). A client shows that sentence after the result, as it comes, where the person can read it, not only in a passing notice. To tell this install's `last` from an older one, compare it with the `last` the computer showed before the install, never the client's clock with `last.at`.
- **Preview builds** are off until switched on. A release has two lanes, told apart by GitHub's prerelease flag: from 0.18.3 a version is plain (`0.18.3`), it is published as a prerelease, and the same files are later made the latest release. With the switch off, a computer reads only the latest release. With it on, the newest published release or prerelease with this computer's files is offered when it is newer than the installed one; signatures and checksums are checked as for stable. When that release becomes the latest, nothing is installed again. Older previews (`X.Y.Z-preview.N`) are still read, and their notes name their platforms on a line such as `Platforms: mac-app, terminal-linux-x64`; no new ones are made. The version alone doesn't say which lane a release is on, so the computer does, in `latestIsPreview` and `currentIsPreview`: a version above the latest release is a preview. When GitHub doesn't answer, the computer says that it couldn't check, and offers nothing. Before the first preview the computer copies its databases and settings to `before-preview/<version>-<time>/` in its data folder. The two newest copies are kept.
- **The first start after 0.18.2.** 0.18.2 is the last release with the host written in JavaScript. The first start of a later one copies the data once, beside a host that already runs: `dataCopy.state` is `saving`, then `dataCopy` is gone and `backup` names the folder. When the copy can't be saved (no room), `state` is `failed` with the reason in `message`; each start tries again, and a client keeps showing it until the person calls `dismissAppUpdateCopy()`.
- **Going back.** `back` is there in two cases: "Preview builds" is off and a preview is installed (it names the latest release), or the computer came from the JavaScript host (it names 0.18.2, whatever the switch says). `goBackAppUpdate` installs that release over the newer one and opens the data as it is; a copy is never restored by itself. `back.warning` is there unless that release is known to open the data, or when going back changes something besides (a computer that installs updates by itself stops doing so on the way to 0.18.2). A client shows it before the person confirms.
- **When `canInstall` is false**, `message` says what to do instead (pull a new image, `git pull`); a client shows it as it comes.
- **A notification.** When a computer learns of a newer release it calls `link.push.updateAvailable(version)` (`link-host/push.mjs`). Each owner device whose notifications are on and whose `updates` choice is on (the default) gets one sealed alert for that version, titled with the computer's name: "Botkins 0.16.5 is available." A member device never gets it. A device counts as told only once the relay took its alert, so one that missed it is told at a later check. The alert's kind is `"update"`, and its unsealed line is "An update is available"; a tap opens the computer's page.

## Learning policy (`learning-policy-v1`)

Owner-only. See [the host contract](../../desktop/desktop/link/CONTRACT.md#learning-policy-learning-policy-v1) for `learningPolicy` and `setLearningPolicy`. The phone keeps each unsent change with its request id and the revision it was made against in the keychain, and resends it unchanged when the computer is back (`src/state/learning.ts`). A `conflict` is final: the phone never moves a change onto a newer revision.

The **Learn from chats** switch on a bot's page targets the bot's own computer, even when Settings targets another one. Use the agent's `on` in `learningPolicy()` and send `setLearningPolicy({ requestId, expectedRevision, agent: { botId, on } })` with the computer's native bot ID. Only a computer without the capability uses `setBotLearning(botId, { on })` and the per-bot Feed switch.

For host-wide settings, both apps send `learningPolicy` and `setLearningPolicy` to the Settings computer. Setup targets the computer where the first bot is created. Drop replies after a target change or loss of owner access.

If a per-agent write fails, the phone asks that computer for a fresh owner policy. Only a current, available policy that omits the bot confirms it is no longer eligible. The phone reports the refusal, removes that bot's pending switch changes from the keychain and continues with the other changes. If it cannot confirm eligibility, it keeps the original request ID and revision for retry. A recovery hold still pauses the queue.

Learning history and Undo (no new call or capability). With the policy in force, `botLearning(botId)` adds `history`: each learned change newest first with `id`, `at`, `target`, `change`, `why`, `status` (`watching`, `kept` or `reverted`), optional `evidence`, `watch`, `before`/`after` measurements, `usage` (token counts and cost of the review that made it), `byYou` when the owner undid it, `canUndo`, and `undoNote` when Undo can't take it back. It also adds `proposals` (each with `kind` `idea` or `share`): suggestions kept in the history instead of an Idea while learning updates are quiet, including a learned skill eligible to share (never shared without the owner). Repair threads (`repairs`) belong to the same history. Without the policy, `history` and `proposals` are absent and `setBotLearning(botId, { undo })` is refused. With it, Undo works whether or not Learn as you go is on. `{ undo: changeId }`, sent on its own, takes back only an addition the computer observed when the review committed it, as its only copy: a profile line, a memory entry or a learned skill. A change already undone answers without error. An entry with no observed addition (an older entry, an "Already remembered" save, a line that duplicated the person's own), one edited or copied since, one whose review is running, or a target Botkins can't undo is refused in plain words, and nothing changes. While learning updates are quiet, a review's Feed report, its Ideas, sharing suggestions and repair threads go to the history with a content-free `quiet-update` receipt; decisions, reminders and failed work still show.

`settings.learningRevision` (owner-only; a member's settings never carry it, and no device can set it) is the policy's revision, written by the host with every applied change and `-1` while the record is held for recovery. It is absent when the policy is off. It moves when any device answers setup (Yes, No or Skip) or changes a learning switch. Open setup, Settings and bot learning screens read `learningPolicy` again when it moves, keep pending changes, and never apply an older view over a newer one. Clients: a conflict is final, never resent or re-minted, so an old tap never becomes a new decision. The one exception is the predecessor rule: an intent is marked `sent` (and saved) before it can reach the computer, and a later change to its field waits for its answer (`after`), then takes the revision the computer reported for it. Both survive the keychain, a restart, a computer switch and Try again, which resends the same request id. A record held for recovery shows its message instead of any switch, and what waits is held with it. A desktop learning write names its computer (`setLearningPolicy(change, host)`); if the target changes, the host refuses the write instead of redirecting it. The phone keeps unsent changes per computer in the keychain with an index of computers with work, and at launch and on every reconnect sends them once that computer is synced and owned, with no screen open. What a computer couldn't save yet is held with Try again and resent with the same request id. An older kept edit never wins over a newer one. Owner Undo needs a line that is new from the review's starting text to what it committed: a line forgotten and saved again, moved or restored is refused.

## A bot's Proactive agent (`proactive-agent-v2`)

Trace candidates can include a host-defined `detailCode` even when selected. Citation audits are informational. Read `outcome` for delivery and never show raw provider text. `botLearning` reports `upkeepSpendToday` at API rates. Older hosts may also send legacy spending limits and held entries.

Owner-only trace candidates may include sanitized `title` and `body` previews of up to 120 and 240 characters. Topic search includes unsent candidates. Previews stay on the originating host during bot migration.

`setSourceRecordTypes(kind, target, types)` is owner-only. Use `mcp` with a server ID, `composio` with a toolkit slug or `mac` with a Mac source. `null` clears guidance, `[]` asks for caution and strings describe what the owner finds useful about the source. Existing lists remain readable. These hints neither grant access nor decide what can surface. Older hosts may reject unfamiliar labels. The Link never sends the private evidence packet.

Experimental. Each proactive bot has its own recipient, managed routine and gate. A clock tick checks for relevant changes and due work without using a model. Hosts with `proactive-learning-v1` also ground suggestions in personal context and learn from ratings.

- **The computer's switch** is a preference: `setPreferences({ proactive: { enabled } })`, the owner's alone (a member's `setPreferences` takes display fields only). Off pauses every bot's agent without forgetting its settings. It takes no other field: an older client that sends `botId` is refused, so the capability is `-v2`.
- **A bot's own settings** are set with `setBotProactive(botId, patch)`: `patch` is `{ enabled?, every?, sweepHours?, maxPerDay?, deliver?, watch?, instructions? }` and changes only what it names, or `null` to forget the bot's settings and routine. It answers the bot's entry (below). It needs `agents.manage` on a bot the role sees. A member's call also needs the agent to be theirs: the person who first sets an agent up is the one it works for (`person`), and another member's call is refused ("This bot's Proactive agent is set up for someone else."). The owner may change any, and forgets one to take it over.
- **The `proactive` part** is `{ enabled, bots: { [botId]: { enabled, person, every, sweepHours, maxPerDay, deliver, watch, instructions, chatId?, pings?, day?, lastSweepAt?, log } } }`. `chatId` is the routine's chat (Check now is `runRoutine(chatId)`); `log` holds the last wakes, newest first (`{ at, reason, signals, outcome, runId, said? }`). A bot that was never set up has no entry: read it as off, with the usual settings. Decode tolerantly, the entry may gain fields.
- **A member is sent** the switch, the whole entry of each bot their role manages whose agent is theirs (without `person`, and with `mine: true`), and for a bot whose agent is another person's only `{ enabled, taken: true }`. Never the owner's or another member's settings, rules or log.
- **Whose agent it is.** A member's agent hears only of runs and questions in chats that member is part of, for bots their role sees. It never hears of the owner's tasks or of approvals and secure inputs (only the owner answers those), and it never looks around the computer's own tools and accounts (`sweepHours` stays 0, `tasks` is not watched). Its routine and chat are the member's (`createdBy`), and its alerts are a message in that member's chat with the bot (`deliver: "chat"`) or a card in that member's own Feed (`deliver: "feed"`, with `today` view). It pauses while the member's role stops managing the bot. The owner's agent hears of the owner's own chats and of what only the owner can answer.

With `proactive-learning-v1`, `watch` also accepts `context`. This enables wakes on changes to personal context. A one-shot follow-up can also revisit a watched signal or an authorized lookup without `context`. It runs on the first eligible tick after the requested instant. The lookup plan stays on the host. Only the owner's agent receives the bot's saved memory, USER.md preferences and enabled read connectors. Existing saved watches retain their selections.

The bot chooses topics and sources and orders suggestions by usefulness. The host checks access, silence rules, freshness and delivery receipts. `log[].decision` can explain a quiet check. Ignore historical `score` values. `nextReviewAt` is a planned follow-up. `learning: { rated, preferred, retired, evaluation? }` summarizes feedback. The legacy `retired` field means less helpful, not forbidden. Raw evidence and training examples stay on the host.

Existing `reactToMessage` and `boardAct` calls handle feedback at the delivery site. The host links the delivery to its run and uses only the intended recipient's thumbs. A changed rating replaces the previous label. A neutral chat reaction or a removed Feed vote clears it. A shared Feed receives personal suggestions through a private chat instead. Forgetting the bot's proactive settings clears its learning state.

### Active hours and alert limits (`proactive-active-hours-v1`)

`setBotProactive` accepts a shared `activeHours` setting: `{ enabled, from, to, days? }`. The two times are distinct 24-hour `HH:MM` values in the computer's Proactive time zone. The start is inclusive and the end exclusive. `days` lists opening weekdays (0 is Sunday, 6 is Saturday). Omit it for every day. A Friday 22:00 to 06:00 window includes early Saturday. The default is off. Older clients can omit the setting without changing it. Only offer edits on hosts advertising this capability.

The recipient's activity includes `checkStatus: { zone, nextAt?, paused? }`. `nextAt` is the next eligible check in Unix milliseconds. `paused` is `active_hours`, `quiet_hours`, `busy` or `off`. When no check can be scheduled, omit `nextAt`. `pings` counts today's alerts in `zone`.

When a bot entry includes the read-only field `alertPolicy: "agent"`, `maxPerDay` is a preference the agent sees with today's count. The count can exceed that preference. The host delivers selected alerts to the configured destination regardless of the count or citation audit. A shared or unavailable Feed falls back to the recipient's private chat. Quiet hours, mutes, exclusions, permissions and duplicate checks still apply. Older hosts omit `alertPolicy` and may route additional alerts quietly to a private Feed or hold them for a fresh check.

### Several people, setup and offers (`proactive-team-v1`)

A bot looks out for several people. What they share is the bot's: `enabled`, `every`, `sweepHours`, `maxPerDay`, `deliver`, `watch`, `instructions`, and `setUp`. Each person has an entry of their own in `people: { [personId | "owner"]: { on, notify } }`. Each person gets their own check with only what they may see, their own managed routine ("<Bot> looks out for <person>"), their own gate state and their own delivery.

- **Privacy.** An alert built from one person's evidence goes only to that person. A member needs `agents.view` and the bot in their role's allowlist at check time and at delivery. `notify: false` still delivers it to their chat or Feed, with no notification on the computer or on a phone. Alert chats cannot be shared, and if the owner sees a chat only to answer a request, its Proactive alerts are left out.
- **On from the start, but set up first.** The computer's switch (`settings.proactive.enabled`) is on by default. A bot's agent never wakes until `setUp` is true, which the setup steps save together with `enabled: true` and the people they turned on. A host that had the one-person shape brings it over once: the person becomes `people`, the computer's switch becomes on, and only a bot that was really running counts as set up.
- **`setBotProactive(botId, patch)`** takes `setUp` and `people` too. In `people` an entry changes only what it names, a new person starts on and notified, and `null` takes a person out. The host checks who calls (`link-host/proactive-rules.mjs`, the same rule in the app and in the demo computer):
  - The owner changes anything, and adds or takes out anyone whose role sees the bot. `null` as the patch forgets the bot's settings, everyone's state and every routine.
  - A member reaches the call when their role sees the bot. They change only their own entry, and add themselves only when their role manages the bot. Such a role may also save the setup steps and change what the people share, but never look-around (`sweepHours`), the tasks watch, or the owner's pause. Turning the bot off sets `pausedBy: "owner"` in the shared settings; only the owner can turn it on again. A member can still save setup choices without resuming it. A member's `null` takes only that member out.
- **The `proactive` part.** An owner device is sent every entry of `people`, the owner's own activity (`chatId`, `pings`, `day`, `lastSweepAt`, `log`, `nextReviewAt`, `learning`) beside the settings, and, with Admin mode on, each other person's under `activity: { [personId]: … }`. A member is sent, for each bot their role sees, the shared settings, only their own entry in `people`, and their own activity in the same place the owner's is. `person` and `taken` are gone.
- **An alert's actions.** A delivered alert carries `alert: { runId, offer?, alternative?, deadlineAt?, chosen?, selected? }` on the chat message or Feed item next to `proactiveRunId`. `offer` and `alternative` are short labels. Use the presence of `alternative` to offer a second action. Older clients keep their single action. `deadlineAt` is an optional timestamp in milliseconds. `proactiveAct(botId, runId, "take" | "alternative" | "later")`:
  - `"take"` and `"alternative"` require `agents.chat`. Each starts one normal turn in a new private chat and returns `{ chatId }`. The host looks up the selected request for the caller and run. It never accepts client request text or substitutes one action for the other. The check stays read-and-draft. The caller's own approvals apply. Both choices record `chosen: "take"` so older clients see the receipt. Only the second records `selected: "alternative"`.
  - `"later"` (**Not Now**) only requires access to the bot, holds the topic across all the recipient's bots for 24 hours and answers `{ until }`.
  - **Discuss** opens a separate draft with the original context, without calling `proactiveAct` or starting a turn.
  - Only the person the alert was for has it: anyone else is told "This alert is no longer available." An alert is acted on once (`chosen`).
- **More signals**, with no model: a routine or task run that failed in the last 24 hours, and a turn that stopped with steps of its plan left (`run.stoppedOpen === true` and `run.plan.open`, both optional), while it is the last thing that happened in its chat.
- **Notifications.** An alert's notification is titled with the bot's name alone, and its text is the alert's first line. The managed routine's name is never a title. A sealed alert that offers something also carries `a: { b: botId, r: runId }`, and the phone shows one button, "Take care of it"; a tap opens the alert. A check that failed sends nothing.
- **Reminders** need no Proactive agent and no model. When a question or approval stays open for 15 minutes, a routine or task run ends needing the person, or a turn stops with steps left, the person it waits on gets one plain notification: "Patch is waiting on your answer", "Patch stopped with 2 steps left". Once for each thing, held during quiet hours, at most six a day for each person, and never for a thing one of their own bots already alerted them about (a bot that watches for it gets its turn first). The app lists what it sent in the last few minutes in its snapshot (`reminders`, never a part), and the link sends each to that person's own phones that have "A bot needs me" on, sealed, with `k: "reminder"`. A reminder about an open request also carries its id as `r`, like the request's own alert, so a tap opens that request. A to-do's reminder has neither `c` nor `r`. One switch: `settings.notifications.reminders` (on by default), shown under Notifications in both apps.

## Phone alarms (`phone-alarms-v1`)

Location has two phone levels: read (While open) and interact (Always). Always only lets the phone take a fresh `phone_location` fix in the background. The phone sends the computer `location: "read"` in both cases, and the computer keeps read.

An owner's connected phone can offer `alarms` through `link.device.sources` after local authorization. Off is the default. Read allows `phone_alarm_list` (`{ alarms: [{ id, title, at }] }`). Interact also allows `phone_alarm_create({ title, at })` (one alarm) and `phone_alarm_cancel({ id })` (`{ id, cancelled: true }`). Only Botkins alarms are in scope. Agent calls require a private, interactive owner chat.

Each tool takes `deviceId` to select the phone. With several connected phones offering alarms, specify one. Link pins the addressed phone in the ask and returns its `deviceId` with the result. Only that phone receives the alarm ask and may answer. In Unified mode the phone shares alarm access with the computer selected in Settings. There is no push fallback. A missing or uncertain answer is not confirmation. List on the same phone before retrying.

Create takes a future ISO date and time with `Z` or a numeric offset, for example `2030-05-12T07:00:00-05:00`. Results use epoch milliseconds. Retrying the same trimmed title and instant on the same phone uses the same UUID. Cancellation takes the exact UUID from that phone. Older computers do not advertise this capability.

### Mail and Messages

- **Phone drafts.** `phone_mail_compose` and `phone_messages_compose` are foreground requests in an attended private chat with the actual bot. Only the addressed phone can receive the ask, fetch its attachment or answer it. Check current ownership, source, bot policy where supported and chat access while the request is pending. The user sends in the system composer. Neither operation subscribes to incoming items.
- **Local Mac background reads (`mac-background-opt-in-v1`).** For a readable Mac source (`mail` or `imessage`), only an explicit `settings.backgroundSync.mac[source] === "allow"` enables unattended reads. Older hosts defaulted an absent setting to enabled. A paired owner may stop reads with `setBackgroundSync("mac", source, "deny")`. Only the local owner on the Mac can allow them. Turning a source off clears its background grant. This switch authorizes no event feed or desktop enrollment access.

### Manage your desktops from a phone (`desktop-enrollment-management-v1`)

A signed-in paired phone calls `link.device.enrollment("list", serverId)` or `link.device.enrollment("revoke", serverId, desktopId)`. Both return an array of `{ id, name, platform, connected, lastSeenAt?, enrolled, calendarBots? }`. Connected uses the usual Link session recency check. The optional Calendar field contains currently authorized bot IDs for the person’s own connected, enrolled Mac. No approval IDs, content, OS permission data or peer tool choices are sent.

The server matches the Settings host ID, phone pairing, active person and target under the store lock. Each phone sees only its own person’s desktops. Revoke clears that one registration and ends its sessions without deleting the pairing. A phone cannot enroll, resume, change a bot’s tools or approve a Mac action. Refresh on return to the foreground or explicit request. Discard the view on host, pairing or identity changes.

## What differs for a desktop client

- **Desktop enrollment (`device-enrollment-v1`).** A paired desktop can call `link.device.enrollment(op)` with exactly one of `"status"`, `"enroll"` or `"disconnect"`. The host returns `{ allowed, enrolled, member }`, all booleans for that authenticated device. Only the owner or a member the owner has explicitly allowed can enroll. Revoking the permission clears the member's registrations. Reauthorizing them requires another local enrollment. Disconnect clears just this registration and keeps the pairing. Registration gives no access to data or tools. Screen, input and notification tools require separate local consent. Their current peer transport can authenticate only computers linked through one owner profile and cannot authorize a member’s device. A member may separately allow Calendar creation on their own enrolled Mac through a private device request.
- **Connection check.** Only an enrolled owner's desktop can call `link.device.enrollment("route", reversePin)`. The pin identifies the selected host and this desktop, in that order, on the same owner profile. The host checks one matching peer using a fixed capabilities request. It returns only `{ route }`, where the value is `"ready"`, `"unreachable"` or `"profile"`. This check starts no device operations and grants no permissions.
- **Notifications.** A desktop client does not register for push (`link.push.register` is for phones). It should call `link.push.presence(active, chatId?)` when its window comes to the front, goes away, or shows another chat. While a desktop client is in front, the host treats it like its own window: a reply in the chat on that screen sends no notification to a phone.
- **Tools on the device.** `link.device.sources`, `link.device.answer` and `link.device.file` are for phones. Desktop enrollment never enables phone sources. The only desktop exception is the write-only Calendar request below. With `member-device-v1`, a member's phone sets its own sources and answers its own asks. It receives only its own entries in `phones` and `asks`, and a bot's tools reach only the phones of the person whose turn it is.
- **Mac Calendar creation (`desktop-calendar-create-v1`).** An enrolled desktop offers only the `phone_calendar_create_event` operation on its own default calendar, with title, start and end including time zone. No calendar read, edit or delete permission is implied. The selected Mac explicitly sends `link.device.sources({ desktopCalendar: { id, bots } })` with a fresh grant UUID and approved bot IDs. An empty list withdraws that grant. The response is `{ desktopGrant: id }`. This grant lives only in memory for this authenticated session. A member needs the current enrollment grant and role access to the bot. The request is private to the target device, identified by deviceId, with the matching desktopGrant. After local confirmation, `link.device.answer(askId, { review: id })` checks the still-pending private request and returns `{ approved: true, args, botId }` once. The Mac compares those exact fields before saving and answers via `link.device.answer(askId, { desktopGrant: id, ok: true, result: { created: true } })` or `ok: false`. No event or calendar data is returned.
- **The screen.** `link.screen.*` shows the host's screen. A desktop client may use it under the same rule as a phone (the host's person allows view or control).
- **Secrets.** As for a phone: a client saves a credential or links a field, then sends `{ $credential: id }`. No call returns a secret.
- **Which host is in use.** Show `meta.name` (the host's name) wherever the client shows data from a host, and let the person switch between "This Mac" and each paired host. Keep one `Pairing` and one `LinkClient` for each host.

## Gadgets (`gadgets-v1`)

A gadget is a small device with a microphone, a speaker and maybe a screen that talks with a bot. It is a client of kind `"gadget"`, and the owner's, like the owner's phone. Its whole contract, with the link's bytes for firmware that has no client library, is `gadget/docs/contract.md`. What a client of the other two kinds needs to know:

- **A gadget is paired by introduction, with no code.** An owner device that read a gadget's public key (over a cable, or Bluetooth) calls `link.gadgets.add({ publicKey, name?, board?, botId? })` and hands the answer, `{ deviceId, serverId, serverKey, name, hosts }`, to the gadget. It is the owner's call only. The app on the host does the same with `link.addGadget(…)`.
- **It is in the device list** with `kind: "gadget"`, `platform: "esp32"` and `gadget: { board?, firmware?, botId? }`. Rename and remove work as for any device. Show it as a gadget, not as a phone.
- **Its chats are the owner's own chats.** A phone lists them, opens them and answers in them like any other.
- **A gadget follows two parts, `meta` and `gadget`,** in place of the app's parts, and makes its own calls (`link.gadget.*`). Those are refused for a phone or a desktop ("Only a gadget can do that.").
- **Its settings are the owner's to change from a client** (`gadget-settings-v1`): `link.gadgets.configure(id, patch)` (volume, microphone, mute, brightness, the screen's timers, the bot) answers the device list; `link.gadgets.wifi(id, { add: { ssid, password } } | { forget: ssid })` answers `{ queued: true }` and the gadget takes it within 10 minutes; `link.gadgets.restart(id)`. The device list's `gadget` carries `settings`, the gadget's own `wifi` report (names, never a password), `wifiWaiting` and `restarting`. The values and their rules: `gadget/docs/contract.md`, "Settings". The app on the host does the same with `link.configureGadget`, `link.gadgetWifi` and `link.restartGadget`.

## The relay

When allowed, the host lists the relay as one more address, `relay!<room>@<host>`, and `relayFetch` carries the same sealed requests over a socket. The relay sees sizes and timing, never contents. A room takes 16 client sockets at once (8 from one address). New hosts allow the relay while Link is enabled. Existing hosts need a saved opt-in. Opting out removes the advertised route and closes the relay sockets without changing the pairing or notification registrations.

An authenticated `hosts` array replaces the saved relay entries, even when empty. An older host that omits `hosts` leaves the saved routes alone. Local discovery cannot add a relay. Direct discovery and authentication get a combined 250 ms head start. A foreground sync on a silent direct session starts relay authentication after the same delay. Only a verified session can replace the current path. Keep outstanding calls on their original session; never replay an uncertain write. A route change preserves acknowledged sync versions within the same epoch.

### Following through the relay (`sync-push-v1`)

A client that receives this capability in `meta` and can receive intermediate relay frames calls `link.follow` on its relay route. Its argument is the `link.sync` argument without `wait`, including the versions, watches, append cursors, reasoning watches, text mode and step detail. Direct clients and clients without both capabilities poll. A host with this feature paces relay poll news at 250 ms per session. Chunked text retains its sentence and hold timers.

The phone sends the ordinary sealed RPC request. Each intermediate frame from the computer is `[conn 8][0x07][request ID u32][counter u64][sealed news]`. The relay strips the connection prefix. The request stays pending until the usual `0x02` final answer. All integers are big-endian. The decrypted part is a sync result with `epoch`, `v` and `parts`.

The computer seals each part with the session's computer-to-phone key. Its nonce is the four bytes `01 00 00 00` followed by the clear counter's eight bytes. The counter starts at one and increases across all follows under that key. Both endpoints limit it to the positive safe-integer range. RPC answer nonces start with four zero bytes. The UTF-8 associated data is `push:<session id>:<RPC sequence in decimal>:first` for the first frame and ends in `:more` for later frames. The client authenticates this label using the sequence of its own follow RPC. The first counter must exceed every previously accepted counter for that session. Later counters must be consecutive. A missing first frame, replay, gap or authentication failure starts a fresh follow from the client's actual versions and cursors.

The first available news goes immediately. Subsequent frames coalesce changes at 100 ms intervals. After a send the host advances the follow's versions and cursors. A backed-up socket holds the changes at the host. At 25 seconds of silence the host sends an empty sync result. At four minutes it finishes the call and the client renews it. After 40 seconds without a part or final answer the client uses its ordinary sync timeout recovery.

A new follow or sync replaces the session's follow. On rest, stop or departure for a direct connection the client sends a best-effort `link.unfollow` with no arguments. Waking first proves the path with a short-deadline `link.sync` and `wait: 0`. Closing either socket, reseating, ending the session or stopping the host releases the follow. The host deduplicates replayed requests and caches only final answers.

### Direct follow stream (`sync-stream-v1`)

A client on a direct (LAN/tailnet) route that receives `sync-stream-v1` in `meta` and has a streaming `fetch` may call `link.follow` with header `x-botkins-stream: frames-v1`. The host responds immediately with `200` and `content-type: application/x-botkins-frames`, streaming frames of `[kind u8][length u32 BE][bytes]`: `0x07` carries the exact same sealed follow part (`[counter u64][sealed news]`, nonces, AAD, heartbeats, and 4-minute renewal) as `sync-push-v1`, and `0x02` carries `[status u16 BE][sealed answer]` and ends the stream. Text-only updates adapt from 125 ms direct and 200 ms relay when healthy, slowing under backpressure or concurrent bulk transfers. If the response is not `application/x-botkins-frames`, has no readable body, carries no parts, or stalls past the 40-second deadline, the client falls back to `link.sync` long-polling for five minutes before retrying the stream. Older hosts and clients continue to long-poll.

Backpressure and traffic priority: the relay wire format is unchanged and older peers stay compatible. Both endpoints schedule outbound relay frames by priority (`interactive` > `stream` > `screen` > `bulk`) with per-class socket buffer watermarks so interactive commands never stall behind large transfers and are never dropped. File transfers (`link.upload`, `artifacts.read`, memory import) use smaller route-aware adaptive chunks over the relay with inter-chunk yields under pressure. Screen capture supersedes stale in-flight frame requests per viewer, waits briefly for headroom before capturing, skips unchanged incremental captures while congested, and lowers width and JPEG quality under load. On direct streams, the host never queues parts for a slow reader: each push reads the newest state, skips in-between text and steps while undrained, and closes the stream past 4 MiB buffered or 30 s stuck. A client counts the versions of a batch as held (its next `have`) only after its `onParts` applied that batch. If applying fails, the client drops every version and delta base, so the next sync gets a whole snapshot, never a delta against state it does not have.

### Peer-to-peer WebRTC transport (`peer-v1`)

Away from the host's network, a client on the relay route may optionally upgrade its existing paired Link session to a WebRTC DataChannel when the host advertises `peer-v1` in `meta.capabilities` and both ends have peer transport enabled with a WebRTC backend (`react-native-webrtc` on the phone, pure-JS `werift` on Node desktop and host). Direct LAN or tailnet connections are always preferred: a direct session never negotiates peer, and a peer session continues probing direct addresses and switches back to direct LAN as soon as one opens. Older hosts without `peer-v1` never receive `link.peer.*` calls and stay on the relay.

**Authenticated encrypted signaling only.** There are no unauthenticated signaling endpoints. Every signaling step runs as a sealed RPC inside an already-established paired Link session over the base transport (authorized like `link.sync` for paired phones and desktops; refused for gadgets and browser extensions):

| Call | Answer |
| --- | --- |
| `link.peer.config()` | `{ enabled, iceServers, iceTransportPolicy?, maxChunkBytes, protocol: 1 }` |
| `link.peer.offer({ type: "offer", sdp, candidates? })` | `{ peerId, answer: { type: "answer", sdp }, candidates, done? }` |
| `link.peer.candidate({ peerId, candidates?, done? })` | `{ candidates, done }` |
| `link.peer.close({ peerId })` | `{ closed }` |

While ICE gathers addresses, the client backs off empty candidate polls and stops polling when the host reports `done`. A local candidate wakes the exchange immediately. If a peer upgrade fails, the relay keeps delivering updates. By default the client waits 15 seconds before the first retry, 30 seconds before the second and 30 minutes between subsequent attempts. A network change or a manual retry clears that wait. Direct probes run independently.

The client reserves one of the 16 in-flight peer requests for `link.follow`. The 16 MiB queue limit still applies. If queued bytes displace a follow, the relay carries it until that batch drains. The client then moves the current follow back to the peer without replaying other calls.

On rest, stop or a session change, the client ends a relay follow with `link.unfollow` over the relay, even if other calls use the peer. A replacement watch can wait behind uploads. Until the first authenticated peer update or a completed sync confirms the host replaced the relay follow, the client keeps that follow available for cleanup. Peer-only watch changes use channel cancellation without contacting the relay.

A silent peer follow counts as one drop. A stalled relay follow can resume on the open peer without closing it.

Each host peer connection (`peerId`) is bound to `(session.id, session.deviceId)`. `link.peer.candidate` and `link.peer.close` reject calls from any other session or device. Ending a session, removing a device, or stopping the host closes its peer connections immediately.

**ICE, STUN and TURN policy.** A sealed `link.peer.config` round trip over the candidate channel must succeed before handoff. The host keeps credentialed TURN entries local. Configure authenticated TURN independently on each endpoint. Only the default enabled Botkins relay uses `stun:stun.cloudflare.com:3478` by default. A custom host uses no public STUN service unless explicitly configured. Disabling the relay prevents new relay-based negotiations.

**Preserved E2E Link and grant isolation.** The ordered DataChannel (`"botkins-link"`) carries the exact same ChaCha20-Poly1305 sealed Link RPC bytes (`[seq u64 BE][sealed RPC]`), answers, and `link.follow` push parts (`[counter u64 BE][sealed news]` with session nonces and AAD) as HTTP and the relay, chunked into <= 16 KiB SCTP messages (`[flags u8][msgId u32 BE][totalLen u32 BE][0x00][chunk]`). Logical frame types are `0x01` RPC request (bound to `peer.sessionId` only; `hello`, `pair`, `join`, `session` and `profile` are never served over peer), `0x02` RPC answer, `0x03` cancel, `0x07` follow push part, `0x08` ping, `0x09` pong, and `0x0a` graceful close. On the host, every DataChannel call is dispatched with `via: "peer"`, which is **never** treated as LAN (`"http"`) for screen grants (`grant.mjs`) or pairing presence keys. On the client, `route` stays `"relay"` while `transport` reports `"peer"`, so UI grant checks never treat peer as LAN either. If the DataChannel drops, stalls, or closes, the client falls back immediately to the relay on the same Link session with retry backoff. Calling `rest()` (phone background) or `stop()` sends `0x0a` and closes the DataChannel and `RTCPeerConnection` immediately. The client contacts the relay only if it still needs to end a relay follow.

## Upgrades

- `link.json` is version 1 and has not changed shape. A device paired before `kind` existed gets its kind from its platform when the file is read. No device has to pair again.
- A host without `devices-v1` has no `link.devices.*` calls and no `kind` in `phones`. A client then shows only itself.
- A host without `device-person-v1` ignores `person` and has no `link.devices.setPerson`; a client offers only Rename. A device paired before has no `person` until the owner adds one.
- A host without `member-rename-v1` has no `link.team.renameMember(memberId, name)` (owner only; the name has the rules of a team's name: trimmed, 60 characters at most). A client leaves Rename out of a member's menu. Its rules are in `TEAMS.md`.
- With `device-enrollment-v1`, only the owner at the host or on a paired phone or computer can call `link.team.setDeviceEnrollment(memberId, allowed, serverId?)`. The switch takes a boolean and returns the owner's team. A confirmation names the selected server so a change of computer cannot redirect it. Only an explicit `true` in `members[].canEnrollDevices` lets that member enroll their own desktop. The member sees this flag under `me` only. No role, including Admin, inherits it. Revocation clears that member's desktop enrollments. A grant leaves the choice of tools and bots to the person at the desktop and leaves existing approvals and access to other devices unchanged.
- When this contract changes, the change is made here first, then in `link-host/` and `src/link/` together, with a test in `tests/devices.test.ts` or `tests/link.test.ts`.

## Pull request panel (`pr-panel-v1`)

An owner can open a github.com pull request from any readable repository. The host uses its signed-in GitHub CLI. The project picker continues to use `link.pullRequests({ chatId }, query?)` under `prs-v1`.

- `link.pullRequest({ url })` returns `{ available: true, pull }`. The list item's fields are joined by `body`, `createdAt`, `checks: [{ name, result }]`, overall `summary`, `review` and `files: [{ path, additions, deletions }]`.
- `link.pullRequestDiff({ url, path })` returns `{ available: true, text }` for the selected changed file. Tool output is limited to 1 MiB and a displayed patch to 128 KiB and 3,000 lines.
- An unavailable read returns `{ available: false, reason }`. Both reads accept the overview, files and commits URLs and fragments. They time out after 15 seconds and cache answers for 30 seconds. Members cannot call either method.

### More detail (`pr-panel-v2`)

A computer with `pr-panel-v2` adds these fields to `pull` in the same `link.pullRequest` answer. Each is optional, so a client reads it only when it is there, and an older client ignores it. A client that finds the capability missing says "Update the app on your computer" where it would show them. Nothing here writes to GitHub.

- `additions`, `deletions` and `changedFiles`: the totals GitHub counts for the whole pull request (the `files` list can be shorter).
- `mergeable`: `"mergeable"`, `"conflicting"` or `"unknown"` (GitHub has not finished checking). `mergeState`: GitHub's merge state in lower case with spaces (`"clean"`, `"behind"`, `"blocked"`, `"dirty"`, `"draft"`, `"has hooks"`, `"unstable"`, `"unknown"`).
- `labels: [{ name, color? }]` (at most 30; `color` is GitHub's six hex digits) and `reviewers: string[]` (people and teams asked to review, at most 30).
- `mergedAt` and `closedAt` when the pull request is merged or closed.
- Each entry of `checks` can have `url` (the run on GitHub, https only), `startedAt`, `completedAt` and `workflow`.
- `timeline`: comments, reviews and commits, oldest first, the newest 150 at most. Each is `{ kind: "comment", author?, at, body, url? }`, `{ kind: "review", author?, at, body, state }` (`state` is `"approved"`, `"changes requested"`, `"commented"` or `"dismissed"`) or `{ kind: "commit", author?, at, title, sha }`. A body is cut at 4,000 characters and a title at 300. The description is not repeated in it: a client puts `body` first itself.
- `timelineNote`: one plain sentence when the timeline was cut ("Showing the newest 150 of 412 events.") or could not be read. Then `timeline` is missing or shorter and the rest of `pull` is still whole.
- The timeline is read with a second `gh pr view` at the same time as the rest, with its own 1 MiB limit, so a long discussion never stops the pull request from opening.

## Choosing bots for new skills and tools (`install-bots-v1`)

On the selected computer, ask who gets a new skill or tool. Send `bots: [id, ...]` for exactly those bots, or `bots: "all"` for **All bots**, including future bots. An empty list never means all. The computer checks the whole selection before saving anything. A member can select only bots their role can see. Editing an existing item keeps its assignments. Keep the same selection when confirming a replacement.

The host sets `skillsOff` and `mcpOff` before publishing a new bot, including copies and provider imports. A shared installation without a recorded **All bots** choice starts off, even if every existing bot uses it. Existing bots keep their switches. Built-in capabilities and the bot's own template skills are separate from shared installations.

In Unified mode, match the selected computer's bots to role grants and send their native IDs. Discard a selection from a different computer. Never derive the target computer from pasted content. A bot's private skill can hide a shared skill of the same name. The per-bot switch controls the visible copy; the shared assignment stays with the shared copy through a rename or a change of source.

Put `bots` in the input to `saveSkill`, `skills.upload` and `saveMcpServer`, or in the options for `addSkillFolderAt(path, options)`, `importMcpServers(json, options)` and `mcpCatalog.add(id, options)`. Market skill and pack installs use their existing `options.bots`. These calls do not accept an implicit choice from a phone or window. If the computer lacks the capability, ask the person to update it before installing. An older client that omits the selection gets an error instead of granting access to every bot.

## Skill uploads

With `skill-upload-v1`, `skills.upload({filename, data, replace?, bots})` accepts one Markdown or zip file. `data` is standard base64. The computer accepts up to 3 MiB before encoding, 12 MiB unpacked, 512 archive entries and 24 skills. It checks paths and file types, imports the folders and enables the skills. The result is `{added: string[], conflicts: string[]}`. A conflict leaves the batch untouched. Ask the person, then repeat with only the approved names in `replace`.

With `script-commands-v1`, a skill can be a slash command that runs a script on the computer with no model. `skills` lists one with `command: "script"` and never carries its script. `skills.saveScript({name, description, script, original?})` creates or rewrites one and returns its name; `skills.readScript(name)` returns `{name, description, script}`. Both are the owner's alone. The name is lowercase letters, numbers and dashes, and not a command that Botkins or a provider has; the script has up to 20,000 characters. The computer keeps the script in the skill's folder and the SHA-256 of what it saved, and runs only a script that still matches. `catalog` lists each command that is on, with `kind: "Command"` and `source: "Script"`, so a composer needs no change. A phone sends `/name some words` as an ordinary message: the computer runs the script in the chat's project folder (else the bot's own), with the words in `$BOTKINS_ARGS` and on standard input, no time limit (Stop ends it), and the output (the last 12,000 characters) and any non-zero exit code come back as a plain command message. No session is opened and no model is called. `saveSkill` refuses to rewrite one, and no bot is offered one as a skill. Running one needs the team permission to use skills (`skills` "use"): the computer refuses a member whose role lacks it with a plain command message, and `catalog` lists the commands for a member only when their role (and that of the chat's own member) has it. A routine's run or a task whose prompt is `/name words` runs it the same way, with its output as the run's reply.

With `mcp-catalog-v1`, the direct apps catalog (`desktop/mcp-catalog.mjs`):

- `mcpCatalog.list()` returns `{entries, categories}`. An entry has `id, name, category, categoryName, description, transport ("http" | "stdio"), auth ("none" | "oauth" | "key"), keys: [{id, label, hint?}], docs, icon: {letter}`, then `url` for http, or `package, version, license, command, env` for stdio (`command` is the exact line, `env` the names of the values it gets), and `local` for a server another app runs on the computer. Its state: `added`, and when added `serverId, serverName, enabled`, `signedIn, signingIn` (oauth) and `keysSet` (key). An entry never holds a key's value, or where a key goes beyond the names in `env`.
- `mcpCatalog.add(id, {keys?, confirm?, bots?})` adds the entry as a tool server with `bots`, or, when it is already added, sets the keys given again (a key left out is kept). `keys` maps each key's `id` to the value typed; values go to the vault through `saveMcpServer`'s path and are never sent back. A stdio entry needs `confirm` equal to its `command`, which the client has shown and the person said yes to. It returns `{serverId, next}`: `"sign-in"` when the browser sign-in is next (`signInMcpServer(serverId)`), else `"done"`. The link refuses a saved credential's reference in `keys`. A server the person added by hand at the same address, or with the same npm package, counts as the entry.

The list needs the team's Tools view permission. Adding is the owner's.

Search and preview need the team's Skills read permission. Upload and install need create permission, and confirming replacement also needs manage permission. Phones use the link for every file and catalog operation.

## Card Studio (`a2ui-recipe-drafts-v1`)

Only an owner's phone or computer can use these calls. Keep the review on the selected computer. Do not run actions, open links or send sample data to a bot during review.

- `market.recipeDraftPreview(rawJsonString)` validates a recipe and returns `{ reviewToken, envelope, sha256, existingSha256? }`. The envelope is the exact private `local/<slug>` copy to show, even for a Marketplace remix. Preview writes nothing.
- `market.recipeDraftInstall(reviewToken, { usage?, botIds?, ifMatch? })` returns `{ id, sha256 }`. Call only after explicit confirmation. To replace a draft, pass the review's `existingSha256` as `ifMatch`. Review again after a change or after ten minutes. The token works once on this host. Only the owner supplies usage guidance and bot IDs. Empty or omitted `botIds` means all otherwise permitted bots.
- `market.recipeDraftExport(id)` returns the validated envelope for a local draft, built-in or signed Marketplace recipe. The file does not contain usage guidance, bot IDs or live data.

### Optional workflow requests (`a2ui-recipe-workflows-v1`)

The owner's draft preview can also return `workflowChoices: { events: [{ source, event }], workflows: [{ id, name }] }`. The host lists visible buttons and enabled local manual workflows that need no inputs. Only the native review can add `workflow: { source, event, workflowId }` to the install options. Replacing a recipe clears the link unless the owner chooses it again. The link stays on that host and applies to that installation and digest only.

For a linked button, `chat.a2uiAction` returns `route: "recipeWorkflow"` and `request: { token, name, id }` to the owner. It never starts a run. Show the actual workflow name and ID in a native confirmation. Call `chat.confirmRecipeWorkflow(chatId, token, approved)` on the same host with the owner's decision. The token expires after two minutes and works once. The host rechecks the card, bot access and workflow revision before a manual run. It passes no event data. Older clients cannot start a run.

## Quiet MCP App cards (`mcp-apps-v1`)

`run.mcpApps[]` may carry `quiet: true`: a lookup the bot made for itself. A client draws it as one line with "Open app"; opening reads the saved view and never runs the tool again. The field is additive, left out for a normal card, and a client that predates it draws every card. The host adds the optional `botkins_show_view` argument to view tools in turns that can show a card and takes it out before anything reads the arguments. The rules and cases every host must pass are in [mcp-app-view-v1.json](../../contracts/mcp-app-view-v1.json).

## Dismissing a Connect card (`connect-dismiss-v1`)

A bot's request to connect a Composio app is a card on its run (`run.connects`). Before it is connected, the owner can dismiss it and the bot that made it can take it back.

- `composio.cardDismiss(chatId, cardId)` is owner-only and returns `ConnectCardState`. It is idempotent. A connected card stays connected. It never starts a turn or removes an account.
- A closed card is sent as `status: "unavailable"` with `closed: "dismissed" | "withdrawn"` and a `note`, in a run, in a page of messages and in the answer to every `composio.card*` call. An app without this capability draws the note and no button. The host saves the real state and never sends it as `status`.
- `composio.cardOpen` on a dismissed card connects after all. On a withdrawn card it changes nothing and gives no `url`.
- `composio.cardCheck` never changes a closed card.
- Closing a card ends the app's sign-in attempt only when no other card uses it. A sign-in that finishes later leaves the card closed and does not continue its chat.
- A closed card has no `inboxActions` entry.

## Closing a card that waits (`card-dismiss-v1`)

Any card of a chat that waits for an answer can be closed: questions, forms, approvals, pickers, action rows, workflow cards and plan drafts.

- `a2uiWayOut(surface, dataModel, member)` in `a2ui.mjs` gives the words of the control, `"Decline"` or `"Not now"`, or null when the card needs none. Show it only with this capability. An older computer closes the card for its owner, but leaves a workflow waiting and doesn't tell the bot.
- Send `a2uiWayOutAction(surface)` with `chat.a2uiAction`: `name: "dismiss"` from `sourceComponentId: "botkins:dismiss"`, without a data model. It is idempotent and never starts a turn. A card that was answered first keeps its answer.
- The card comes back with `state: "dismissed"`, and `declined: true` when closing it said no. An app without this capability already draws `dismissed` as closed. Later answers are refused with "This surface has already been dismissed."
- A member may close a card with `allowMembers` if members may answer everything it asks. Every other card is the owner's.
- A closed card has no `inboxActions` entry.

## Your own account on a channel (`channel-own-account-v1`)

The owner's own accounts on a connection, so that their messages follow their approval setting. A computer without this capability drops the field, so don't offer the setting there.

- `channelsList()` returns `policy.ownerAccounts`, `[{ account, id? }]`, only when some are entered. `id` is the service's fixed ID, kept from the first message that matched a username. Send it back with its entry.
- `channelSetPolicy(connectionId, { ownerAccounts })` replaces the whole list; `[]` removes it. At most 20. Owner only.
- The computer does the matching. See "Your account" in `docs/channels.md`.

## Checking who posts to a channel's webhook (`channel-webhook-check-v1`)

A Slack or Telegram connection can keep the credential that proves a webhook post comes from that service. A computer without this capability drops the field, so don't offer it there.

- `channelAdd` and `channelUpdate` take it in `secrets`: `signingSecret` (Slack) or `webhookSecret` (Telegram). Both are optional. It goes to the vault like a token.
- `channelsList()` names it in `configuredSecrets` once it is kept. The value is never returned.
- With it, the webhook answers 401 to a post the service didn't sign, and logs `denied` / `bad_signature` at most once a minute. See "Webhooks" in `docs/channels.md`.

## My to-dos (`inbox-todos-v1`)

Use `inboxTodos(request)` on one connected computer with this capability. The host identifies the person from the pairing. Never put the result in state parts, a shared cache or a multi-computer merge. Without the capability, ask the person to update that computer. The CLI cannot open the list or grant access.

- `{ op: "list" }` returns `{ items, bots, assignment, reminders }`. The bot IDs belong to that computer. Every write returns the updated view. While its page is open and the computer is online, the phone reads a list that didn't get through again after 1, 2 and 4 seconds, then shows the error. It never repeats a write by itself.
- `{ op: "save", id, revision, title, sharedWith, remindAt, assignTo? }` creates or edits a row. Generate a stable draft ID and use revision `0` for creation. Use the returned revision for edits. Retry an uncertain write with the same request. Refresh on conflict. Titles have at most 120 characters. `remindAt` is an epoch time in milliseconds or `null`. Offer reminders only when `reminders` is true.
- Default to `sharedWith: []`. Selected bots can read the title and completion state with `shared_todos` in individual chats with this person. Sharing never starts work. Revoking access stops future reads, not earlier replies.
- Only an explicit assignment with `assignment: "ready"` sends `assignTo` and an empty `sharedWith`. It creates one ordinary Ready task with the title and human review. The task can start immediately. The host keeps the link even if the task goes away. Members cannot assign a personal item outside a shared project.
- `{ op: "complete", id, revision, done }` checks or reopens a row. Undo sends the opposite value with the returned revision. This never changes an assigned task.

## Project folders, modes and GitHub

These calls are owner-only. A computer advertising `project-folders-v1` sends `project.folders`, an ordered list of up to 12 absolute paths. The first is also `project.folder` for older clients. An empty list omits the legacy field. A chat can carry a non-default `folder`. If it disappears, the computer uses the first folder that the project designates as default.

| Call | Answer |
| --- | --- |
| `editProjectFolder(id, "add" / "remove" / "default", path)` | Updated ordered paths |
| `chatProjectFolder(chatId)` | Effective working folder, or null |
| `setChatFolder(chatId, pathOrNull)` | Void. Null selects the default |
| `startProjectChat(botIds, id, mode?, folder?)` | New chat ID |
| `setChatProject(chatId, idOrNull, mode?, folder?)` | Void |
| `projectChanges(id, folder?, "counts"?)`, `projectDiff(id, file, folder?)`, `projectCommit(id, message, folder?)` | Existing changes, diff and commit answers for the chosen folder. With `"counts"`, the link sends the totals and repository metadata with an empty `files` array. Older links may still include the files. |

With `project-mode-v1`, `updateProject(id, { mode })` saves Plan or YOLO and clears the preference for Default. Starting or assigning a chat inherits the preference when the caller omits the mode. Changing a started chat's project or working folder carries its transcript into a fresh provider session. A reply in progress must finish first. Group chats use folderless projects.

With `project-clone-v1`, `cloneProjectRepository(repository, parent?, projectId?, { name?, description? }?)` returns the project ID after the computer has cloned the repository. Omitting the project ID creates a project. The destination is the repository name under the supplied parent or the host user's home directory. It must be new or empty. The computer uses its signed-in GitHub CLI for private repositories and falls back to HTTPS Git for public ones. The link validates a supplied parent through its folder browser.

## Project jobs (`project-jobs-v1`)

A job is a prompt that starts its own chat in a project. By default it works in a git worktree of its own: a new branch (`botkins/<topic>`, from the prompt's first words) made from the commit the checkout is on, in a folder that the computer keeps outside the repository. Jobs that run side by side don't touch the checkout or each other. A finished job is brought into the checkout with a merge. These calls are owner-only, and the capability is advertised only when the link carries all eight.

| Call | Answer |
| --- | --- |
| `projectJobSetup(id, folder?)` | `{ repo: false }`, or `{ repo: true, folder, root, base, sha, short, changed, setup, branch, file, hash, error?, approved }`: the checkout's branch and commit, how many tracked files aren't committed, and the setup commands from `.botkins/worktrees.json` |
| `approveJobSetup(id, folder, hash)` | The repository's root. The person saw `setup` and said yes; `hash` must be the one `projectJobSetup` gave, or it fails with "The setup commands changed" |
| `startProjectJob(id, { botIds, prompt, where?, folder?, mode?, carry? })` | The new chats' IDs, one per bot (1 to 6). `where` is `"worktree"` (the default) or `"checkout"`. `carry: true` takes the checkout's uncommitted changes into each worktree |
| `projectJobStatus(chatId)` | `{ where, state, working, branch, base, baseSha, exists, ahead, behind, uncommitted, files, added, removed, conflicts, checkout, checkoutChanged, canBringIn, reason, mergedSha? }`. `reason` says in words why it can't be brought in yet |
| `bringInJob(chatId, message?)` | `{ ok: true, commit }`, or `{ ok: false, conflicts }` when the branches clash (nothing changes then) |
| `catchUpJob(chatId)` | Void. Sends the job's bot a message to merge the checkout's branch into its own, in its worktree |
| `removeJobWorktree(chatId)` | Void. What wasn't committed is committed on the job's branch first; the branch stays |
| `startJobTurn(chatId)` | Void. "Start anyway": sends the prompt of a job whose setup failed |

- **Setup commands run only with a yes.** `.botkins/worktrees.json` is `{ "setup": ["npm ci", "cp $BOTKINS_CHECKOUT/.env .env"], "branch": "botkins/{topic}" }` (Cursor's `setup-worktree` works too). The commands come from the repository and run on the computer in each new worktree, so a job in a worktree is refused until `approveJobSetup` was called for that exact list; a changed list needs a yes again. They run with `BOTKINS_CHECKOUT` (and `ROOT_WORKTREE_PATH`) set to the checkout and `BOTKINS_WORKTREE` to the worktree, and each stops after 10 minutes. One that fails stops the job before its prompt: the chat's `job.setup` is `"failed"` with `job.setupError`.
- **Bringing in checks first.** The checkout must be on the branch the job started from, with nothing tracked left uncommitted. `git merge-tree` checks for conflicts before anything changes (git 2.38 or newer). Then what the worktree had uncommitted is committed on the job's branch, the branch is merged with `--no-ff`, and the worktree goes. Git hooks don't run.
- **In the checkout, one at a time.** `where: "checkout"` takes one bot, and is refused while another checkout job of the same folder works.
- A chat that a job started carries `job: { where, state ("open" | "brought-in" | "removed"), branch?, base?, baseSha?, setup?, setupError?, mergedSha?, carryFailed?, createdAt }` in its summary. A job's path on the computer is never sent.

## A project's Coordinator (`project-coordinator-v1`)

A project can have a Coordinator: a built-in role that any bot with access to the project wears (`Project.coordinator = { botId, model?, thinking? }`). It answers in the project's own chat when the person picks no agent for a message, on its `model` and `thinking` when set. It follows a fixed playbook (Intake, Plan, Dispatch, Track, Brief, Report) and gets three tools there: `thread_start`, `brief_update` and `thread_status`. `Project.brief = { text, updatedAt, updatedBy }` is the project's living Brief (Markdown, up to 20,000 characters), kept by the person and the coordinator. These calls are owner-only, and the capability is advertised only when the link carries all five.

| Call | Answer |
| --- | --- |
| `setProjectCoordinator(id, { botId, model?, thinking? } \| null)` | The setting as saved, or null. The bot must be able to use the project. `thinking` is `low`, `medium`, `high` or `xhigh` |
| `projectBrief(id)` | `{ text, updatedAt?, updatedBy? }`. `updatedBy` is `"person"` or the bot's id |
| `setProjectBrief(id, text)` | The Brief as saved. An empty text clears it |
| `projectThreadStatus(id)` | `{ project, coordinator, threads, tasks }`: each thread's `chatId`, `title`, `bot`, `kind` (`job`, `chat`, `task`, `epic`), `state`, `startedBy?`, `branch?`, `lastReply?`; each task's `id`, `title`, `kind`, `status`, `bot` |
| `startProjectThread(id, { botId, prompt, where?, title? })` | `{ chatId, where, branch? }`. `where` is `"worktree"` (a job, desktop/jobs.mjs), `"checkout"` or `"chat"`. A worktree still needs the setup commands allowed (`approveJobSetup`) |

- **Result cards.** A thread posts a message with `projectCard: { kind: "thread", state: "started" | "finished" | "failed", chatId, title, botId, where?, branch?, summary?, by }` in the project chat when it starts and when its first turn ends (and when a later one fails). A project's task posts `{ kind: "task" | "epic", state: "done" | "review" | "blocked", taskId, chatId?, title, botId?, summary? }`. Its `text` says the same in words, for search and notifications. Draw it as a card that opens the thread or the task. One task or thread has **one live card**: `key` is `task:<taskId>` or `thread:<chatId>` (a task whose chat has a thread card folds into it and keeps that key). A new event takes the old message out and adds the card again at the end with the same `id` and a fresh `time`; its `state`, `stage`, `summary` and `needsYou` are the newest event's, `seq` is the chat's card event number (it only goes up), and `history: [{ state, stage?, at }]` keeps the last 12 events for a short trail. Because a message was taken out, the chat page's `layout` number goes up: a client that holds earlier pages by index drops them and reads the chat again. Cards from before keys existed have no `key` and never move.
- **Threads.** A chat a thread started carries `thread: { by: "person" | "coordinator" }` in its summary. The Threads rail filters on it: All, Mine, Coordinator, and Tasks (the chats of the project's tasks and epics).
- **Wakes.** A result card wakes the coordinator with a hidden turn in the project chat (a `run` with `reaction: true` that shows only if it replies). Wakes are capped per project, and a chain of wakes that start threads stops after a few levels.

### Task live updates ("task-interject-v1")

Task messages keep their original `text`. Optional display fields include `taskTitle` at delivery, `taskUpdate: true` for live updates, `taskSpec: { title, sender? }` for a completed Spec reply, and `taskResult` for review, failure and completion notices. Desktop and phone fold supporting material in chat. Older clients can still show the text. These fields grant no permissions and do not change delivery.

Allows the owner, task creator, orchestrator, and reviewers to send live updates or corrections into a Task Board job and edit safe fields on a running task.

- `interjectTask(id, text, options?)` → `{ id, update, delivery, deliveryNote? }`. `text` is 1 to 4,000 characters; `options.kind` is `"update"` (default) or `"correction"`. Persists `BotTask.updates[]` (`{ id, seq, at, by, byName, byRole, roleDesc?, text, kind, delivery, deliveryNote? }`) and appends to `BotTask.history[]`.
- `saveTask` on a running task updates `title`, `body` (sending a short line diff), `priority`, `attachments`, `targetDate`, `shipBypassRules`, and `reviewers`/`orchestrator`/`verifier`, while still refusing `assignee`, `model`, `kind`, `pipelineId`, or link changes.
- Active turns on steerable harnesses (Botkins, Copilot, native ChatGPT) receive `[Task update from <name>, <time>: <text>]` in arrival order. The default Botkins engine can interrupt generation. A running tool may delay delivery. Idle runs, pipeline gates, send-backs, and harnesses without live steering (`delivery: "next_turn"`, `deliveryNote: "Delivered at the next turn."`) queue via the persisted `BotTask.seenUpdateId` cursor into the top Updates section of the next turn or stage prompt.

### Task pipelines ("task-pipelines-v1")

A workflow in pipeline mode (`mode: "pipeline"`, `stages[]`, optional `projectId`) moves the tasks bound to it through its stages. A project binds one with `defaultPipelineId`, an Epic with `pipelineId`; a new task under either gets `task.pipelineId` and enters the first stage. Two built-in pipelines are the same on every computer: `builtin:software` (Spec with `person_approval`, Build in the task's git worktree thread, Review by all reviewers, Verify with `Verdict: pass`/`fail`, Ship by Bring in with `merged`) and `builtin:software-autonomous` (the same five stages with `exitGate: { kind: "auto" }` on Spec and Ship so tasks run end to end without human approval gates). Before bringing in, opening a PR, or pausing at a Ship gate, Ship checks whether the branch's PR is already merged on GitHub or its head is an ancestor of `origin/<default>` and passes directly when it is. On a GitHub repository with signed-in `gh`, Ship uses the pull request flow rather than merging into the local checkout: `exitGate: { kind: "auto" }` opens or reuses the PR, waits for required checks (`gh pr checks`, blocking after 2h if still pending), sends back to Build on check failure, and merges using the repository's normal merge method (recording `mergeCommit` and `mergedSha`), blocking with the reason if merge rules refuse (unless the project opts into `shipBypassRules`, which retries once via GitHub's merge API after required checks pass). In-flight Ship tasks resume on startup. Without a GitHub remote, local bring-in stays as before, while `merged` or `person_approval` waits for a person. A task with no pipeline keeps the six lanes.

A stage is `{ id, name, mappedStatus, entryAction: { kind: "none" | "run" | "review" | "ship", actor?, where?, prompt? }, exitGate: { kind: "auto" | "person_approval" | "reviewers_all" | "reviewers_any" | "checks_pass" | "merged", sendBackTo? } }`. A task keeps a true `status` (`ready` while it waits for its stage's bot, `working`, `review` while a gate waits, `blocked`, `done`), so an older app still shows it in a lane. It also carries `stageId`, `stageHistory[]` (`{ stageId, name, enteredAt, exitedAt?, by, byName, outcome?, note? }`), `gate` (`{ stageId, kind, waitingOn: Actor[], since, reason? }`), and after a worktree stage `threadChatId` and `branch`. A gate that waits on a person puts the task in that person's Inbox.

| Call | Answer |
| --- | --- |
| `taskPipelines(projectId?)` | The pipelines a project can bind: the built-in ones, then the computer's (a project's own only for it) |
| `saveTaskPipeline({ id?, name, description?, projectId?, stages })` | The pipeline as saved. A built-in id saves a copy. The owner's |
| `deleteTaskPipeline(id)` | Nothing. Bound projects and Epics fall back to none; its tasks keep their history on the plain lanes. The owner's |
| `setProjectPipeline(projectId, pipelineId \| null)` | The project's `defaultPipelineId`, or null. The owner's |
| `setProjectShipBypassRules(projectId, enabled)` | Whether the project opts into autonomous Ship branch-rule bypass (`boolean`). Tasks may override via `shipBypassRules` (`true`, `false`, or `null` to inherit). The owner's |
| `setTaskPipeline(taskId, pipelineId \| null)` | The task's id. A task enters the first stage (or leaves); an Epic binds its new child tasks. The owner's |
| `moveTaskStage(taskId, stageId \| "done", note?)` | The task's id. The stage's entry action runs. A member may on a task they have a role on |
| `taskStageGate(taskId, "approve" \| "send_back" \| "ship", note?)` | The task's id. `send_back` returns it to an earlier stage with the note; a Bring in gate brings the branch in. A member may when the gate waits on them |

- **Result cards.** A task card in the project chat names its `stage` and sets `needsYou: true` when its gate waits on a person.

### Factory polish ("task-factory-v1")

Throughput and stuck tasks are worked out on each device from `task.stageHistory`, `task.gate` and `task.status` (`desktop/src/shared/taskFactory.ts` in the apps, `link-host/task-factory.mjs` on the computer; a test keeps the two the same). A task is stuck when it is blocked, waits at a gate longer than 24 hours, or sits in one stage that long; Later and Ready tasks with no stage never are.

- **Saved task filters** are the synced setting `settings.taskFilters` (`sync-settings-v1`): a list of at most 24 `{ id, name, filter }`, where `filter` is `{ project?, epic?, assignee?, reviewer?, stages?, priorities?, stuck?, blocked? }`. An actor is `"me"`, `"none"`, `"bot:<id>"` or `"person:<id>"`; `"__none"` as a project or epic means none. They are each person's own: a member's are kept in their view, beside `chatChipOrder`, and `setPreferences({ taskFilters })` saves them. Ids that start with `builtin:` are the built-in presets and are never stored.
- **A task waits on you.** When a task newly waits on a person (a review or pipeline gate they must pass, a task assigned to them, or for a member one of theirs that is blocked), that person's devices get one alert by their "A bot needs me" choice: `{ k: "task", ti: <task id>, c?: <its chat> }`. The same wait is told once; a new one (sent back, the next gate) is told again. A phone from before opens the chat; a newer one opens the task.
- **Jobs.** With the coordinator, the New jobs composer is retired: work starts from the project chat. The jobs calls stay for worktree threads, Bring in and Catch up.

## Thinking style

`settings.appearance.thinkingStyle` syncs like `backdrop` through `setPreferences`. It accepts `bands`, `peek`, `crew`, `juggle` or `melt`. Missing, invalid and earlier saved values (`coast`, `current`, `orbit`) use `bands`. An earlier style sent by an older app is accepted and leaves the computer's style as it was. An app that reads an earlier style from the computer keeps its own and doesn't send `thinkingStyle` to it. `avatarAnimations` remains local to each device.

## Orchestration rules (`orchestration-rules-v1`)

The owner's lasting guidance for the model and thinking level of delegated work: subagents, teammate asks, tasks and pipeline stages. The main chat never uses them.

- **Setting.** `settings.orchestrationRules` is a list (default `[]`, at most 64) saved whole through `setPreferences({ orchestrationRules })`. It is owner-only: `MEMBER_PREFERENCE_FIELDS` excludes it, so members neither read nor write it.
- **Rule.** `{ id, enabled?, provider?, model? | family?, role?, workType?, botId?, preferredModel?, defaultEffort?, allowedEfforts?, by?, updatedAt? }`. Unconstrained fields are omitted. A rule needs at least one of `preferredModel` (`provider/model`), `defaultEffort` or `allowedEfforts` (at most 32). Identifiers are ASCII without whitespace, up to 160 characters. `family` is a case-insensitive model id prefix that ends at a separator. `role` is one of `subagent`, `teammate`, `task`, `pipeline`, `draft`, `review`, `revise`, `escalate`. When both are set, `defaultEffort` must be one of `allowedEfforts`.
- **Who saved it.** The host stamps `by: { kind: "bot", id, name? }` and `updatedAt` on owner-approved bot proposals. It ignores client stamps and retains its own on unchanged rules. A manual edit clears the bot attribution. A bot's saved rule shows "Saved by <bot>".
- **Preview.** `previewOrchestration({ botId?, role?, workType?, provider?, model?, effort?, rules? })` → `{ provider?, model?, effort?, matched: string[], fallback? }`. It is owner-only and read-only and uses the same resolver as dispatch. `rules` previews an unsaved draft. `fallback` says in plain words why a disallowed choice fell back.
- **Clients.** Settings › All defaults on the computer and Model defaults › Orchestration rules on the phone list, add, change, switch off and remove rules. Thinking choices come from the model catalog. Older hosts have no editor. The terminal supports `botkins orchestration list|preview`.

## Time zones and opt-in phone geofences (`timezones-v1`, `geofences-v1`)

- **Owner time zones (`timezones-v1`).** `settings.timezones` holds `{ home, work }` as validated IANA time zone strings (up to 64 characters, checked via `Intl.DateTimeFormat`) or `null`. Setting `timezones` via `setPreferences` is owner-only (`MEMBER_PREFERENCE_FIELDS` excludes it), and `filterParts` strips it for team members. Clients attach their current IANA time zone as `options.tz` on owner `send` calls; the host validates it and stores `Message.tz` on owner human messages in owner-only chats (`filterParts` strips `Message.tz` for team members). Precedence on turns and default routines is `Message.tz`, then `settings.timezones.home`, then the computer's local time zone.
- **Opt-in phone geofences (`geofences-v1`).** Named places, coordinates, and radii stay strictly local on the paired phone (never synced to the computer, boot cache, Watch, widgets, or telemetry). When the owner opts in and grants OS background location permission, the phone uses low-power OS region monitoring and reports transitions via the owner-only, non-gadget call `link.device.geofence({ label, event: "enter" | "exit", at })`. Any unknown field (such as coordinates, radius, or street address) is refused on the wire. The computer deduplicates transitions and routes them to matching owner routines, workflow `geofence` triggers, and owner-only proactive signals honoring quiet hours and proactive preferences.
### Team permissions (`team-permissions-v2`)

The host adds explicit `chats`, `routines`, `workflows`, `projects`, `tasks` and `wiki` action lists to roles and accepts an optional list of selected project IDs on a role (`projects`). Empty lists grant nothing. The six original scopes remain required. Older roles inherit their existing chat and automation actions, with no project, task or wiki access. A client edits the new scopes only when the computer advertises this capability. The role still limits which bots a member sees. Project access never joins a chat or grants the project folder. Member project and task lists are cleared on withdrawal. A member's chat summary may have `waitingForOwner: true` while a private request waits. Request contents and decisions stay with the owner. See `docs/teams.md` at the repository root for the matrix.

### Selected resources and isolated chats (`team-controls-v1`)

Role fields `pages` and `workflows` take `"all"` or an array of exact paths or IDs. An empty array shares nothing. A legacy role without a field keeps the prior all-eligible behavior. Omitting a field in an edit preserves its stored selection. Both the action and the object must be allowed. Clients should discard cached wiki results when the role changes. A projected project task marks whether the member may decide the review with `sharedReview`. Named task assignments retain their own rules.

An `isolated` role has a reduced set of actions and single-bot text chat. The host enforces the runtime, persists it with the chat and stops incompatible work when access changes. Only the owner's team part includes `audit`, a newest-first rolling list of up to 500 events. Members receive their own role's effective selections. Update the link and workspace together on split deployments.

## External agents (`external-agents-v1`)

`mentionables` can include `externalNames: string[]` for the owner's private chats. Only offer these addresses at the start of a message. Older hosts omit the field. The host checks access again on send.

An active external task or pipeline stage advertises `externalTaskRequestId` on its chat summary. Only hosts that send this field support `stop(chatId, externalTaskRequestId)`. The Task Board and chat use the same chat control permission. A stale request ID stops nothing. Older clients can still call `stop(chatId)` for the current turn. A local turn takes precedence over external work for that unqualified call.

Owner-device-only management for external principals (`workspace.inbox.principals`, Settings › Team › External agents). Members, gadgets and browser extensions are refused every call. Invitation codes (`bkinv1_…`) and credential tokens (`bkx1.…`) are returned once from creation, issuance or rotation inside the sealed session and are never returned in overview, detail or audit responses.

| Call | Answer |
| --- | --- |
| `externalAgentsOverview()` | `{ listener, roles, principals, invitations, resources }` |
| `externalAgentDetail(principalId)` | `{ principal, credentials, audit, webhooks }` |
| `externalAgentCreateInvitation({ roleId?, overrides?, note?, ttlMs?, setup? })` | `{ invitation, code, setup }` (`code` returned once) |
| `externalAgentRevokeInvitation(invitationId)` | Updated `ExternalAgentsOverview` |
| `externalAgentSetRole(principalId, roleId)` | Updated `ExternalAgentDetail` |
| `externalAgentSetOverrides(principalId, overrides)` | Updated `ExternalAgentDetail` |
| `externalAgentSetSetup(principalId, setup)` | Updated `ExternalAgentDetail` |
| `externalAgentRevoke(principalId)` | Updated `ExternalAgentsOverview` (confirm before calling) |
| `externalAgentSaveRole({ id?, name, policy })` | `{ role, roles }` |
| `externalAgentDeleteRole(roleId)` | `{ roles }` (confirm before calling) |
| `externalAgentIssueCredential(principalId)` | `{ principalId, credentialId, token }` (`token` returned once) |
| `externalAgentRotateCredential(credentialId)` | `{ principalId, credentialId, token }` (`token` returned once) |
| `externalAgentRevokeCredential(credentialId)` | Updated `ExternalAgentDetail` (confirm before calling) |
| `externalAgentAudit({ principalId?, before?, limit? }?)` | `ExternalAuditEvent[]` |

- `setup` holds client guide preferences only. CLI and SDK support manual or externally scheduled checks (`intervalMinutes` is an integer from 5 through 60). MCP and A2A are on demand. Offer `json` live pickup only when `listener.stream` is true. `delivery.observed` is `offline`, `unverified`, `live` or `disconnected`. Only a positive `delivery.streams` count confirms a live Inbox subscription. A registered webhook, a preference or a legacy response without a stream count cannot confirm delivery.
- On a computer without `external-agents-v1`, clients show an update notice (`Update <host> to manage external agents from here.`) instead of calling these methods.
