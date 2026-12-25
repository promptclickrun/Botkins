# The link contract for clients

This is what a client of a Botkins computer builds against: the phone app, and another computer's Botkins app that uses this one ("desktop as a client"). The host's side is `link-host/` (copied into the desktop app as `desktop/link/`). The client's side is `src/link/` in the phone repo. Both sides of every rule below have tests in `tests/` (`link.test.ts`, `devices.test.ts`, `relay.test.ts`).

A host serves many clients at once. Each client has its own credential. Pairing a new client, or removing one, changes nothing for the others.

## Personalities

The `personalities-v1` capability adds owner-only `personalities(botId)`, `setPersonality(botId, action)`, `market.personalityList(botId)` and `market.personalityPreview(botId, id)`. Route by bot ID, or by the Settings computer for library-only requests with a null bot. Use `revision` for changes to saved entries and `previous` for replacements of the bot's `PERSONALITY.md`. A reviewed install token identifies the bot and the exact text shown. Omit `previous` to add it to the library without assigning it. The existing `botProfile` and `setBotProfile` calls read and edit the active file. A profile size limit is present only on older hosts.

## Chat plan reviews

Host-issued `plan_` surfaces use `chat.a2uiAction` on the originating chat for `plan_read`, `plan_save`, `plan_accept` and `plan_change`. Send the displayed revision. Only the owner can open the document or submit a decision. See [Plan review in chat](../../../mobile/docs/link-contract.md#plan-review-in-chat) for the fields and revision rules.

## Private Wallet profile

Only the owner's phone or desktop can call `walletProfile()` and `walletSaveProfile(profile)` on the selected Settings computer. Require `wallet-profile-v1` on that computer. A host advertises it only when it carries both calls. `payments-v1` covers Stripe Link and does not imply profile support. If the capability is missing, ask the owner to update that computer. Never fall back to another computer.

Both calls return `WalletProfile` from `desktop/src/shared/walletProfile.ts`: `revision`, `contact`, `addresses`, and `defaultAddressId`. Save the complete profile with the revision you read. If the revision is stale, reload before saving again. Send these details only in the sealed call and reply. Keep them out of sync parts, logs, chat, agent tools, and the terminal control socket.

## Shop wallet

Only the owner's phone or desktop can call `shopWalletStatus()` and `shopWalletAction(input)` on the selected Settings computer. Require `shop-wallet-v1` on that computer. A host advertises it only when it carries both calls. `payments-v1` and `wallet-profile-v1` do not imply it. If the capability is missing, ask the owner to update that computer. Never fall back to another computer.

Both calls return `ShopWalletStatus` from `desktop/src/shared/shopWallet.ts`. `input` is one `ShopWalletAction`: `action` is `connect`, `disconnect`, `refresh`, `grant`, `revoke`, or `verify`, with `id`, `shop`, `currency`, `limit`, `perOrder`, `period`, and `intent` as that action needs. Amounts are positive integers in minor units. Open `approvalUrl` only on the owner's tapping device, and never copy it to chat, surfaces, or the model. Tokens never leave the host. Keep both calls out of agent tools and the terminal control socket.

## Computer-use settings (`computer-use-model-v1`)

Only the owner's phone or computer receives this capability and settings. Ask `models({ computerUse: true })` for its catalog, including computer-use-only models. Use `setModel("computerUse", null, choice)` for the shared default model for standard and live computer use. This choice has the subagent model's shape and does not accept Botkins Router. `null` inherits the current chat's model. An unavailable saved choice is not replaced.

`setPreferences({ realtimeComputerUse: boolean })` defaults to off. Turning it on requires Computer use and a Decision model from a provider that is enabled and set up, with an HTTPS or loopback endpoint. Turning Computer use off or clearing the Decision model turns live mode off without clearing the computer-use model. Read and write these settings on the selected computer; do not fall back to another computer or fan out the write. The existing Computer use switch does not need the new capability.

## The dock (`dock-v1`)

`settings.dock` is the small bar the desktop app shows over other apps on a Mac or Windows PC: `{ enabled, style, place, along, spot, display }`, owner only and never synced between computers. A paired owner changes it with `setPreferences({ dock })`, sending only what changed. Choosing a `place` starts it in the middle of that edge. [The client contract](../../../mobile/docs/link-contract.md#the-dock-dock-v1) lists the values, `rust/crates/bk-prefs/src/dock.rs` checks them, and `contracts/dock-v1.json` holds the cases it answers.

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

Staged `link.upload` transfers can resume when the session advertises `uploadOffsets` and a partial receipt returns `acceptsOffset`. Include the acknowledged byte count in `offset`. Only identical numbered continuations may be retried after a lost reply.

`directUploads: true` in the sealed session (`direct-uploads-v1`) allows staged files over 25 MiB on direct HTTP or a verified peer. Send `totalBytes` with every part and an `uploadId` with the first. The client waits for a direct path to the same computer instead of falling back to the relay. The host checks each part's transport and available disk space. See `mobile/docs/link-contract.md` for the wire rules.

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
- `LinkClient` reconnects by itself. Call `client.wake()` when the app comes to the front or the network changes.
- `state === "revoked"` means the host no longer knows this device. Delete the stored `Pairing` and show the pairing screen. Do not retry.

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

### Light steps (`step-details-v1`)

Most of a long turn's bytes are the inputs and outputs of its steps, and a chat shows them only when a step is opened. A client that sends `steps: "light"` in the `link.sync` argument gets `chat:<id>` and `run:<id>` with light steps: a step keeps its `input` and `output` only when each is at most 400 characters, when the step is a question the bot asked (`ask_user`, `ask`), or when it started a helper. Any other step comes without them and says `more: true`. `link.messages` answers in the form the session follows in.

`link.step(chatId, runId, stepId)` answers `{ input?, output? }` for one step, each cut to 4,000 characters as a whole step always was, or `null` when the step is gone. A team member may read a step only in a chat they may read (the policy of `link.messages`).

A client names the form on every sync and keeps to it: the versions it holds are for that form. A client that does not ask gets whole steps, and a host without the capability ignores the field and sends whole steps, with no `more`.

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

A host with `text-streaming-off-v1` accepts `text: false`. It sends boolean live indicators and clears any held text cursor once. Text growth alone leaves the long poll open. The finished reply arrives whole in the chat page.

A host with `text-chunks-v1` accepts `text: "chunks"` on either route. The first reply text can go immediately. Later appends adapt to route and transport pressure: 125 ms on a healthy direct link (100-150 ms) and 200 ms on a healthy relay link (150-250 ms), stretching smoothly up to 600 ms direct or 900 ms relay when socket buffers, RTT or concurrent bulk transfers create pressure, even when other parts change. Each update includes all available reply text except a trailing high surrogate. The phone advances its cursor only by the suffix it received. Thinking chunks use sentence or line boundaries and a two-second interval. Unfinished thinking can go after six seconds or 1200 UTF-16 units. Older hosts may wait for word boundaries or use different intervals. With an older appends-capable host that lacks chunks, the phone can request ordinary live text directly. Through the relay it requests whole replies.

### What a client may call

`link-host/methods.mjs` (`REMOTE_METHODS`) lists the app's calls. A call that opens a window, a file dialog or the browser on the host is not in it. `OWNER_REMOTE_METHODS` among them (the node host and the tool vault's reset, "node-remote-v1") are an owner's own device's only: `team.mjs` refuses a member, and `OWNER_DEVICE_ONLY` refuses a gadget, together with every `link.credentials.*` call, `credentials`, `removeCredential` and `workflowCredentialChoices`. A gadget's call that names a saved credential (`{ $credential }`) is refused, and a gadget's `respond` to a credential approval may approve once but not `today` or `remember`.

An owner's own device does everything the host's own window does (the owner's rule of 2026-12-05). With "owner-host-v1" it manages the host's phone access too: `link.host.status` answers what the host's Settings › Phones shows (devices, an open code with its QR path, the relay, the screen's level; never a key, a notification address or the relay's room), `link.host.setRelay(on)` and `link.host.resetRelay()` change the relay, and `link.host.setScreen("off")` turns the screen off. Turning the screen on is not one of them: that widens what devices may do, so it stays with the host's own window, or a phone's presence-checked grant on a headless host. The desktop app's client side is `desktop/owner-calls.mjs`. The link's own calls start with `link.`; `Calls` in `types.ts` types all of them. Check `meta.capabilities` before using a feature, and say "Update the app on your computer" when its name is missing.

With `client-message-id-v1`, a client may include a locally generated `clientMessageId` in the options for `send`. The host echoes it on the queued item and on the user message when delivered. A client can show the message immediately and replace its local row when either echo arrives. Each press of Send gets its own ID, even for identical text.

`send` accepts optional `promptTags: string[]` containing recognized inline labels from the message. The host keeps up to 64 distinct labels of at most 512 characters each on the user message for display. Older clients ignore the field. Labels have no effect on routing, command execution or record access. A picked record still needs its `mentions` entry and a pull request travels as a Markdown link.

With `main-chat-v1`, `mainChat(botId)` returns the caller’s private, stable Main chat, creating it if needed. A summary marked `main` carries `activeFork` and `forks` (id and name). `changeMainFork(chatId, action, value?, expectedFork?)` resets context, forks at a zero-based message index, or switches to a saved fork id (actions `reset`, `fork`, `switch`). A chat detail includes its active fork so earlier pages from different forks never join. `createChat` and `forkChat` still create separate chats. `setProactiveChatMode("main" | "new")` sets the authenticated person's chat delivery preference across bots. Their `proactive.chatMode` follows in sync.

With `chat-title-regeneration-v1`, `regenerateChatTitle(chatId)` asks the host's summarizer to generate and save a title and returns the title. Only the chat's starter or the owner can request it. It needs a message to summarize and does not change the automatic naming setting or add a turn.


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

- `ChatSummary.invited?: string[]` goes to the owner and to the chat's people. The `team` part has `people: { id, name }[]`: the whole team for the owner and for a member who can start a chat (and so invite); for anyone else only the owner and the people of the chats they are in.
- `link.team.inviteToChat(chatId, personId)` and `link.team.removeFromChat(chatId, personId)` answer the invited list afterwards. The chat's starter or the owner invites and removes; someone invited may take themselves out. A chat holds up to 20 people.
- Someone invited sees the chat and may read it, send, stop, answer its questions, fork it and set their own flags on it. An invite never widens a role: a person whose role can't use the chat's bot can't be invited ("That person's role can't use this chat's bot. Change their role in Team settings first."), and loses the chat if their role later loses the bot. They may not rename, compact or delete it, change its model, project or schedule, or invite. Their messages carry their name, and a turn they start runs under the narrower of the starter's limits and their own (decided by the host's app).
- Whom the bot is told it is talking to is the host app's own (`team-turn.mjs`); no call or field is added. Every turn starts with one line that names the person it is for by their Botkins name and person id, never by an email or the computer's account; the owner nobody named is left out. In a chat of more than one person each person's message also starts with their name (`[Sam] ...`), and the line lists the chat's people. A routine's, task's or panel refresh's turn is labelled as started on its own, never as the owner's. A teammate asked through `ask_teammate` is told whose request it is. Phones show the name over someone else's message from `author` (and, for the owner's, from `people`) in a chat of more than one person.
- Removing a member drops their invitations and their view. Deleting a chat through the link drops its people and everyone's marks on it. Taking a person out of a chat ends that chat's card on their phones.
- For the app on the host: `link.chatPeople(chatId)` → `{ createdBy, invited }` (never throws), `link.inChat(chatId, personId)`, `link.notifiesOwner(chatId)`, `link.inviteToChat`, `link.removeFromChat`, `link.removeChatPeople(chatId)`.

**Who is notified.** A chat's alerts (reply finished, routine result, Live Activity, a bot's question) go to its people only. An owner device does not hear of a member's chat unless the owner was invited. One exception: a request only the owner can answer (`permission`, `secure`) goes to the owner's devices whoever's chat it is.

**Granular routine notification targeting (`routine-notify-targets-v1`).** When the host advertises `routine-notify-targets-v1` in `meta.capabilities`:
- A routine (`chat.schedules[]` entry with `routine: true`) may store `notifyTargets?: { people?: string[], devices?: string[] }` as its default recipients (mutually exclusive with `notify: false`; absent means everyone who sees the routine).
- A routine run (`runs[]` summary) may carry `notifyTargets?: { mode: "only" | "none", people?: string[], devices?: string[], message?: string }` set dynamically by the bot via `routine_notify`.
- Explicit targets (`run.notifyTargets` or `entry.notifyTargets`) expand person IDs (`"owner"`, `"m_…"`) to all of that person's eligible devices plus direct device IDs (`"host"`, non-gadget paired `device.id`), gated on the recipient's role being allowed to see the routine's bot. Push alerts to recipients who do not have access to the routine's chat omit the chat tap-target (`c`) and use a per-routine collapse group (`routine:<chatId>`). Live Activities stay scoped to devices that can see the chat.
- `devices()`, `status().devices`, `team.members[].devices[]`, and `team.me.devices[]` include `canNotify: boolean` (`device.kind !== "gadget" && push.view(device.id)?.routines === true`). Member sync snapshots include `team.me.devices` (that member's own non-gadget paired devices only).

**Each member's own view.** A member's `setBotFlags` (`hidden`, `pinned`), `reorderBots` and `setChatFlags` (`pinned`, `archived`, `unread`) are kept in the link's store (`team.views`, by member id) and never reach the app. So the owner's hidden bot is not hidden for a member, and a member's read mark is their own. Arranging one's view needs only `agents.view`. Other flags of `setBotFlags` (`teamwork`) still reach the app and need `agents.manage`; a `sectionId` from a member is dropped. A member's unread: since they last marked the chat read; before that, as the workspace says for a chat they started, and unread for one they were invited to.

**What a member is sent** beyond the cut above: bots without `origin`, and without `instructions` and `clarificationInstructions` unless the role manages bots; no `sections`; `panels` and `board` only for bots the role may see; a custom view in a chat (`link.frame.*`) and a chat's card (`link.push.activity`) only for chats they are in; a view on a Today panel they are sent follows Today's rule. A chat a member starts is marked read for them from the start.

**A routine's own chat** (a `chat.schedules[]` entry with `routine: true`) is not unread for what the routine says: its results live with the routine. It is unread only when a run of it ended as interrupted, whatever the routine's alerts are. Its summary then carries `unread: true` with `unreadFor: "interrupted"` until the person has seen it, and the lists show it even while routine chats are hidden. `setChatFlags(id, { unread: true })` doesn't mark one unread. Both apps read the rule from `routine-chat.mjs` (`isUnread`, `isQuietRoutineChat`). A client that doesn't know `unreadFor` leaves such a chat as it was: hidden and read. Only the Rust host marks a routine's chat unread for an interrupted run; the JavaScript host leaves it read.

**Routines.** When the app names `routine-owner-v1` (it stamps `createdBy` on a member's routine and its chat), a member may change, run, enable, duplicate or delete only a routine they made.

Not built: projects, tasks and artifacts for members. They are the owner's.

## Admin mode: what an owner device is shown

Decided by the owner on 2026-11-20: "the owner should be able to [open a member's private space], but the owner should not automatically be forced to see everyone else's spaces, agents, chats, etc. Only when toggling maybe an Admin Mode on from within settings."

**Admin mode changes what the owner is shown, never what the owner may do.** It is a way of looking, not a lock: `authorize` and `spaceCan` are unchanged, and a call from the owner that names a member's chat or space passes with it off. It is each owner device's own (a flag on the device record), off at first, so turning it on at the desk does not fill the phone. The app's own window keeps its own.

**With Admin mode off, an owner device is sent what the person `"owner"` is part of** (`ownerParts` in `team.mjs`, pure, tested):

- `chats`, and `live`, `runs`, `chat:<id>` and `run:<id>` with them: chats the owner started or was invited to (`inChat(team, chat, "owner")`).
- **A request only the owner can answer** (`permission`, `secure`) still reaches the owner from any chat. While it waits, its chat is listed for the owner, so it is answered where it is; when it is answered the chat leaves the list again. Join requests are the owner's as before.
- `spaces`: the spaces the owner made, and those shared with the owner (a grant for `"owner"`, all members, by link). `panels` and `board`, for older apps, by the same rule.
- `bots`: without a bot a member made (`createdBy` on the bot, stamped by the app for `addBot` and `duplicateBot` from a member), unless a listed chat or a listed space uses it. A bot from before the mark has none and counts as the owner's.
- Everything that is the owner's alone stays as it is: settings, credentials, the team and its management, projects, tasks, devices.

**With Admin mode on:** everything, as before, each member's thing marked with its maker, and "From members" in All spaces.

- `meta.you` for an owner device is `{ kind: "owner", admin: boolean }`. A host from before this says no `admin`, and shows everything.
- `link.team.setAdminMode(on)` → `boolean`: owner only, for the calling device. A member's device has none ("Only the owner's own devices have Admin mode.").
- For the app on the host, whose window has no device: `link.ownerParts(parts)` cuts its own snapshot's lists the same way (`chats`, `live`, `runs`, `bots`, `panels`, `board`, whichever are given), and `link.spacesFor("owner", { admin: false })` answers the owner's spaces without the members'.
- An app from before Admin mode on a new host is an owner device with it off, and cannot turn it on: it lists what the owner is part of until it is updated.
- **Notifications do not change**: they already go only to a chat's or a space's people.
- **Words, both apps:** the switch **Admin mode** in Settings › Team, with the line "See every member's spaces, bots and chats." While it is on, the tag **Admin mode** beside the computer's name.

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

## Markdown files (`markdown-files-v1`)

`artifacts.saveMarkdown(id, { version, markdown })` saves a complete Markdown file and returns `{ version }` to the owner's phone or computer. Read the [file editing contract](../../../mobile/docs/link-contract.md#editing-a-markdown-file-markdown-files-v1) for version, size and ownership rules. This call cannot accept a plan or start a chat turn.

## A project's artifacts (`project-artifacts-v1`)

A project keeps a list of artifacts: `Project.artifacts?: string[]`, artifact ids, newest attached first, at most 200, left out while empty. The computer's app names the capability. Attaching changes nothing about the artifact and gives a bot nothing new.

| Call | Answer |
| --- | --- |
| `addProjectArtifact(projectId, artifactId)` | the list of ids afterwards; one that is there moves to the front |
| `removeProjectArtifact(projectId, artifactId)` | the list afterwards; not attached is no error |
| `projectArtifacts(projectId)` | `{ items: Artifact[] }`, described as `artifacts.list` describes them |

The link cuts each call to a project id (200 characters) and an artifact id or path (4,096). All three are the owner's, like every project call. The computer's sentences: "This artifact no longer exists.", "A project holds up to 200 artifacts. Remove one first.", "Unknown project". An artifact that is gone drops out of the list by itself.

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

## Fast mode (`fast-mode-v1`)

`setModel(scope, id, model, fastMode?)` saves the model and speed together for a chat, bot, or the global default. Omit the fourth argument to preserve the saved speed. Pass `null` to inherit, or `"off"`, `"fast"`, or `"ultrafast"` for an explicit choice. Settings, bots and chat summaries carry the optional `fastMode` independently of their model. A catalog model’s optional `fastModes` maps supported choices to provider tier ids. Clients offer the speed control when the host advertises this capability.

## Learning policy (`learning-policy-v1`)

Owner-only (`desktop/learning-policy.mjs`). Advertised only when the host runs with `BOTKINS_ENABLE_LEARNING_POLICY=1`; without the capability, keep the earlier `selfImprovement` preference and `botLearning` screens.

The **Learn from chats** switch on a bot's page targets the bot's own computer, even when Settings targets another one. In a unified desktop window, the read takes a scoped bot ID for routing only. The write guard checks the computer that owns the scoped `agent.botId`. Link receives the usual zero-argument read and the write with the native bot ID. Only a computer without the capability uses `setBotLearning(botId, { on })` and the per-bot Feed switch.

`learningPolicy()` answers `{ v: 1, available, revision, consent: { state, at?, source? }, needsAnswer, on, showUpdates, agents: [{ id, on, learning }], receipts }`. `consent.state` is `unset`, `skipped`, `yes`, `no` or `legacy` (an install from before this record that keeps its effective switch). Never show `legacy` as Yes. Show the setup question only while `needsAnswer` is true.

`setLearningPolicy({ requestId, expectedRevision, setup? | learn? | showUpdates? | agent? })` makes one change. `expectedRevision` is required: the `revision` of the view the person saw when they made the change. For a setup answer, that is the view the question was shown with, including Skip and answers made offline. The host records, for each field (consent, `showUpdates`, each agent), the revision that last changed it, and applies a write when nothing it touches changed after its `expectedRevision`. An edit made offline therefore lands when nothing it touches moved since. When something did move, the host answers `reason: "conflict"` with the current view and changes nothing. That answer is final: the newer choice stands, and a client never resends the old change against the newer revision, because that would turn an old tap into a new decision. Every applied change records its field's new revision, so a retry of an applied change never applies again. While the host retains the request ID (the last 200), the retry answers `{ applied: false, reason: "retry" }`; after that, it answers `conflict`. A reused ID with a different change is refused while retained. `setup` (`yes`, `no`, `skip` or `skipped`, optional first-agent `botId`) is sent on its own. Once any device has answered, it answers `reason: "answered"`. A no-op answers `applied: true` at the same revision. `learn` is Settings › Learn as you go. `showUpdates` only shows or hides learning updates and never enables learning. `agent: { botId, on }` is the per-agent switch. The host switch still wins. Bad input, an unknown agent or a member's agent is refused before anything changes. A record written before per-field history keeps its revision then as `floor`: a field with no recorded change reads as changed at `floor`, so a change made against an older revision conflicts rather than reversing a choice whose history is unknown. A new record's floor is 0.

A device's own consecutive taps on one switch are tied together. A change made while this device's earlier write to the same field may already have reached the host waits for that write's answer (`after`, `src/shared/learningConsent.ts`). When the host applied that write or answers `retry`, the later change is sent against the `revision` the host reported for it. A change from another device to that field after it still conflicts. When the earlier write was refused, answered or conflicted, the later change keeps its own revision. While the marker reads `-1`, clients send nothing, keep what waits, and show `recovery.message` instead of any learning switch, old or new. The rules are one module shared by the host and the dev mock (`link/learning-rules.mjs`).

Both calls are owner phone or computer only (`OWNER_DEVICE_ONLY`); a gadget, browser extension or member is refused. The one change marker is `settings.learningRevision` (below), on the local window, remote and Unified desktops, and phones.

If the host's record exists but can't be read, doesn't parse or is a newer version, the host keeps its bytes, holds automatic learning and policy writes, and answers `{ available: false, recovery: { reason, at, message } }`. Show the message. Only an absent record is migrated.

Only owner-created agents (no `createdBy`) are listed, learn or accept a switch. The host projects the record into `selfImprovement` and each agent's `learning.on`/`learning.report` for older clients and rollback. The projection is rewritten from the record at every start and is never treated as consent. An older client's `setPreferences({ selfImprovement })` or `setBotLearning({ on | report })` is dropped from a form that changes other fields. If that field is the whole edit and differs, the host answers "Update Botkins on this device to change learning." Receipts do not contain message text or request hashes.

Canonical mapping to the v1 reference (`desktop/desktop/improvement/contract.mjs`, `policy.mjs`):

| Reference | Runtime |
| --- | --- |
| consent `new` | consent `unset` (`needsAnswer: true`) |
| `hostOn` | `on` |
| `optedOut: [botId]` | `optedOut` in the record; `agents[].on: false` in the view |
| `idempotencyKey` | `requestId` (same 1–200 character id rule) |
| `expectedRevision` (required) | `expectedRevision` (required; checked per field it touches) |
| `setup { botId, answer: yes/no/skipped }` | `setup: yes/no/skip/skipped`, `botId` |
| `consent { answer }` | `learn: true/false` |
| `updates { showUpdates }` | `showUpdates` |
| `agent { botId, optedOut }` | `agent: { botId, on: !optedOut }` |
| conflict `key-reuse` / `revision` / `setup-complete` | thrown "different change" / `reason: "conflict"` / `reason: "answered"` |
| `privateOwner` (phone or desktop) | `OWNER_DEVICE_ONLY` + owner in `team.mjs` |
| `legacyEdit` → `upgrade-required` | `legacyPatch` throws `UPGRADE_REQUIRED` for a lone differing edit |
| `reviewTicket.policyRevision` / `canCommit` | job `epoch` / `HillClimber.current` (moves on any off or opt-out) |
| initial revision 0 | migration receipt at revision 0 |

For host-wide settings, both apps send `learningPolicy` and `setLearningPolicy` to the Settings computer. Setup targets the computer where the first bot is created. A per-agent switch targets the bot's computer. Drop replies after a target change or loss of owner access.

Retry a failed desktop switch change with its original request ID and revision, even after another device updates the policy. A conflict ends that attempt and shows the current choice. The next tap starts a new change. On the phone, a fresh owner policy that no longer lists the bot lets the queue retire that bot's refused edits without blocking other changes.

Learning history and Undo (no new call or capability). With the policy in force, `botLearning(botId)` adds `history`: each learned change newest first with `id`, `at`, `target`, `change`, `why`, `status` (`watching`, `kept` or `reverted`), optional `evidence`, `watch`, `before`/`after` measurements, `usage` (token counts and cost of the review that made it), `byYou` when the owner undid it, `canUndo`, and `undoNote` when Undo can't take it back. It also adds `proposals` (each with `kind` `idea` or `share`): suggestions kept in the history instead of an Idea while learning updates are quiet, including a learned skill eligible to share (never shared without the owner). Repair threads (`repairs`) belong to the same history. Without the policy, `history` and `proposals` are absent and `setBotLearning(botId, { undo })` is refused. With it, Undo works whether or not Learn as you go is on. `{ undo: changeId }`, sent on its own, takes back only an addition the computer observed when the review committed it, as its only copy: a profile line, a memory entry or a learned skill. A change already undone answers without error. An entry with no observed addition (an older entry, an "Already remembered" save, a line that duplicated the person's own), one edited or copied since, one whose review is running, or a target Botkins can't undo is refused in plain words, and nothing changes. While learning updates are quiet, a review's Feed report, its Ideas, sharing suggestions and repair threads go to the history with a content-free `quiet-update` receipt; decisions, reminders and failed work still show.

`settings.learningRevision` (owner-only; a member's settings never carry it, and no device can set it) is the policy's revision, written by the host with every applied change and `-1` while the record is held for recovery. It is absent when the policy is off. It moves when any device answers setup (Yes, No or Skip) or changes a learning switch. Open setup, Settings and bot learning screens read `learningPolicy` again when it moves, keep pending changes, and never apply an older view over a newer one. Clients: a conflict is final, never resent or re-minted, so an old tap never becomes a new decision. The one exception is the predecessor rule: an intent is marked `sent` (and saved) before it can reach the computer, and a later change to its field waits for its answer (`after`), then takes the revision the computer reported for it. Both survive the keychain, a restart, a computer switch and Try again, which resends the same request id. A record held for recovery shows its message instead of any switch, and what waits is held with it. A desktop learning write names its computer (`setLearningPolicy(change, host)`); if the target changes, the host refuses the write instead of redirecting it. The phone keeps unsent changes per computer in the keychain with an index of computers with work, and at launch and on every reconnect sends them once that computer is synced and owned, with no screen open. What a computer couldn't save yet is held with Try again and resent with the same request id. An older kept edit never wins over a newer one. Owner Undo needs a line that is new from the review's starting text to what it committed: a line forgotten and saved again, moved or restored is refused.

## A bot's Proactive agent (`proactive-agent-v2`)

Trace candidates can include a host-defined `detailCode` even when selected. Citation audits are informational. Read `outcome` for delivery and never show raw provider text. `botLearning` reports `upkeepSpendToday` at API rates. Older hosts may also send legacy spending limits and held entries.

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

### Several people, setup and offers (`proactive-team-v1`)

A bot looks out for several people. What they share is the bot's: `enabled`, `every`, `sweepHours`, `maxPerDay`, `deliver`, `watch`, `instructions`, and `setUp`. Each person has an entry of their own in `people: { [personId | "owner"]: { on, notify } }`. Each person gets their own check with only what they may see, their own managed routine ("<Bot> looks out for <person>"), their own gate state and their own delivery.

- **Privacy.** An alert built from one person's evidence goes only to that person. A member needs `agents.view` and the bot in their role's allowlist at check time and at delivery. `notify: false` still delivers it to their chat or Feed, with no notification on the computer or on a phone. Alert chats cannot be shared, and if the owner sees a chat only to answer a request, its Proactive alerts are left out.
- **On from the start, but set up first.** The computer's switch (`settings.proactive.enabled`) is on by default. A bot's agent never wakes until `setUp` is true, which the setup steps save together with `enabled: true` and the people they turned on. A host that had the one-person shape brings it over once: the person becomes `people`, the computer's switch becomes on, and only a bot that was really running counts as set up.
- **`setBotProactive(botId, patch)`** takes `setUp` and `people` too. In `people` an entry changes only what it names, a new person starts on and notified, and `null` takes a person out. The host checks who calls (`link-host/proactive-rules.mjs`, the same rule in the app and in the demo computer):
  - The owner changes anything, and adds or takes out anyone whose role sees the bot. `null` as the patch forgets the bot's settings, everyone's state and every routine.
  - A member reaches the call when their role sees the bot. They change only their own entry, and add themselves only when their role manages the bot. Such a role may also save the setup steps and change what the people share, but never look-around (`sweepHours`), the tasks watch, or the owner's pause. Turning the bot off sets `pausedBy: "owner"` in the shared settings; only the owner can turn it on again. A member can still save setup choices without resuming it. A member's `null` takes only that member out.
- **The `proactive` part.** An owner device is sent every entry of `people`, the owner's own activity (`chatId`, `pings`, `day`, `lastSweepAt`, `log`, `nextReviewAt`, `learning`) beside the settings, and, with Admin mode on, each other person's under `activity: { [personId]: … }`. A member is sent, for each bot their role sees, the shared settings, only their own entry in `people`, and their own activity in the same place the owner's is. `person` and `taken` are gone.
- **An alert's actions.** A delivered alert carries `alert: { runId, offer?, chosen? }` on its chat message or its Feed card (`BoardItem`), beside `proactiveRunId`. `offer` is a short label of the one thing the bot offers to do; the request behind it stays on the host. `proactiveAct(botId, runId, "take" | "later")`:
  - `"take"` starts a normal turn in a new private chat titled with the offer's label, with only the offer's request as the person's message, and answers `{ chatId }`. The turn has the chat's usual tools and approvals: an alert never approves anything ahead of time. The check itself stays read-and-draft. Starting a turn is chatting, so a member's role needs `agents.chat` for it (`"later"` needs only to see the bot). The alert is marked once the turn has started, so a start that fails can be tried again.
  - `"later"` holds what the alert was about back across all the recipient's bots for 24 hours and answers `{ until }`.
  - Only the person the alert was for has it: anyone else is told "This alert is no longer available." An alert is acted on once (`chosen`).
- **More signals**, with no model: a routine or task run that failed in the last 24 hours, and a turn that stopped with steps of its plan left (`run.stoppedOpen === true` and `run.plan.open`, both optional), while it is the last thing that happened in its chat.
- **Notifications.** An alert's notification is titled with the bot's name alone, and its text is the alert's first line. The managed routine's name is never a title. A sealed alert that offers something also carries `a: { b: botId, r: runId }`, and the phone shows one button, "Take care of it"; a tap opens the alert. A check that failed sends nothing.
- **Reminders** need no Proactive agent and no model. When a question or approval stays open for 15 minutes, a routine or task run ends needing the person, or a turn stops with steps left, the person it waits on gets one plain notification: "Patch is waiting on your answer", "Patch stopped with 2 steps left". Once for each thing, held during quiet hours, at most six a day for each person, and never for a thing one of their own bots already alerted them about (a bot that watches for it gets its turn first). The app lists what it sent in the last few minutes in its snapshot (`reminders`, never a part), and the link sends each to that person's own phones that have "A bot needs me" on, sealed, with `k: "reminder"`. A reminder about an open request also carries its id as `r`, like the request's own alert, so a tap opens that request. A to-do's reminder has neither `c` nor `r`. One switch: `settings.notifications.reminders` (on by default), shown under Notifications in both apps.

### Per-connector Background Sync (`background-sync-v1`) and Proactive Run Traces (`proactive-traces-v1`)

- **Background Sync (`background-sync-v1`, owner-only).** `setBackgroundSync(kind, target, setting)` sets `"allow"` or `"deny"` on an MCP server (`kind: "mcp"`, `target: serverId`), a Mac source (`kind: "mac"`, `target: "imessage" | "mail"`), or a Composio toolkit (`kind: "composio"`, `target: slug`). Omitted values default to `"allow"`. Denied connectors stay available in interactive chats, and are excluded in code from proactive sweeps, unattended routines, and background upkeep passes. Mac source enablement remains page-only on the Mac itself. Team members never receive or change `backgroundSync`.
- **Proactive run traces (`proactive-traces-v1`, owner-only).** Each owner proactive run writes a trace record (`kind: "trace"`, wake reason, sources by tool and evidenceId with url only when fetched in that run, candidates, filters and outcome) to `memory/<botId>/traces.jsonl` (1 MiB cap, 30-day retention). Candidate `title` and `body` are optional sanitized previews of up to 120 and 240 characters. Topic search includes unsent candidates. Migration omits previews. `proactiveTraces(botId, query?)` filters by `runId`, `itemId`/`cardId`, `chatId`, `query`/`topic`, `date`, `outcome`, `since`, `until`, and `limit`. `proactiveTrace(botId, runId)` returns one run's trace or `null`. Both RPCs are refused for team members.

## What differs for a desktop client

- **Notifications.** A desktop client does not register for push (`link.push.register` is for phones). It should call `link.push.presence(active, chatId?)` when its window comes to the front, goes away, or shows another chat. While a desktop client is in front, the host treats it like its own window: a reply in the chat on that screen sends no notification to a phone.
- **Tools on the device.** `link.device.*` (alarms, calendar, contacts, Health, location, photos, Apple Music, mail) are for phones. A desktop client sets no sources and answers no asks. With `phone-alarms-v1`, only the selected connected phone gets the alarm ask. With `member-device-v1`, a member's own phone sets sources and answers asks too, and a bot's tools reach only the phones of the person whose turn it is (see `TEAMS.md`). See `mobile/docs/link-contract.md` for the tool arguments and results.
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

A client on a direct (LAN/tailnet) route that receives `sync-stream-v1` in `meta` and has a streaming `fetch` may call `link.follow` with header `x-botkins-stream: frames-v1`. The host responds immediately with `200` and `content-type: application/x-botkins-frames`, streaming frames of `[kind u8][length u32 BE][bytes]`: `0x07` carries the exact same sealed follow part (`[counter u64][sealed news]`, nonces, AAD, heartbeats, and 4-minute renewal) as `sync-push-v1`, and `0x02` carries `[status u16 BE][sealed answer]` and ends the stream. Text-only updates adapt from 125 ms direct and 200 ms relay when healthy, slowing under backpressure or concurrent bulk transfers. If the response is not `application/x-botkins-frames`, has no readable body, carries no parts, or stalls past the 40-second deadline, the client falls back to `link.sync` long-polling for five minutes before retrying the stream. Older hosts and clients continue to long-poll. Relay traffic keeps the existing wire format while scheduling outbound frames by priority (`interactive` > `stream` > `screen` > `bulk`) without dropping commands, using adaptive transfer chunks over the relay and keeping only the latest screen frame per viewer.

### Peer-to-peer WebRTC transport (`peer-v1`)

Away from the host's network, a client on the relay route may optionally upgrade its existing paired Link session to a WebRTC DataChannel when the host advertises `peer-v1` in `meta.capabilities` and both ends have peer transport enabled with a WebRTC backend (`react-native-webrtc` on the phone, pure-JS `werift` on Node desktop and host). Direct LAN or tailnet connections are always preferred: a direct session never negotiates peer, and a peer session continues probing direct addresses and switches back to direct LAN as soon as one opens. Older hosts without `peer-v1` never receive `link.peer.*` calls and stay on the relay.

**Authenticated encrypted signaling only.** Every signaling call (`link.peer.config`, `link.peer.offer`, `link.peer.candidate`, `link.peer.close`) runs as a sealed RPC inside an existing paired Link session over the base transport (refused for gadgets and browser extensions). Each host peer connection (`peerId`) is bound to `(session.id, session.deviceId)`.

**ICE, STUN and TURN policy.** A sealed `link.peer.config` round trip over the candidate channel must succeed before handoff. The host keeps credentialed TURN entries local. Configure authenticated TURN independently on each endpoint. Only the default enabled Botkins relay uses `stun:stun.cloudflare.com:3478` by default. A custom host uses no public STUN service unless explicitly configured. Disabling the relay prevents new relay-based negotiations.

**Preserved E2E Link and grant isolation.** The ordered DataChannel (`"botkins-link"`) carries the exact same ChaCha20-Poly1305 sealed Link RPC requests, answers, and `link.follow` push parts (`0x07`), chunked into <= 16 KiB SCTP frames. Host DataChannel calls dispatch with `via: "peer"`, which `grant.mjs` never treats as LAN (`"http"`). Client `route` remains `"relay"` while `transport` reports `"peer"`. Drops fall back to the relay on the same session; `rest()` and `stop()` close peer immediately.

## Upgrades

- `link.json` is version 1 and has not changed shape. A device paired before `kind` existed gets its kind from its platform when the file is read. No device has to pair again.
- A host without `devices-v1` has no `link.devices.*` calls and no `kind` in `phones`. A client then shows only itself.
- A host without `device-person-v1` ignores `person` and has no `link.devices.setPerson`; a client offers only Rename. A device paired before has no `person` until the owner adds one.
- A host without `member-rename-v1` has no `link.team.renameMember(memberId, name)` (owner only; the name has the rules of a team's name: trimmed, 60 characters at most). A client leaves Rename out of a member's menu. Its rules are in `TEAMS.md`.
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

## Skill uploads

With `skill-upload-v1`, `skills.upload({filename, data, replace?})` accepts one Markdown or zip file. `data` is standard base64. The computer accepts up to 3 MiB before encoding, 12 MiB unpacked, 512 archive entries and 24 skills. It checks paths and file types, imports the folders and enables the skills. The result is `{added: string[], conflicts: string[]}`. A conflict leaves the batch untouched. Ask the person, then repeat with only the approved names in `replace`.

With `script-commands-v1`, a skill can be a slash command that runs a script on the computer with no model. `skills` lists one with `command: "script"` and never carries its script. `skills.saveScript({name, description, script, original?})` creates or rewrites one and returns its name; `skills.readScript(name)` returns `{name, description, script}`. Both are the owner's alone. The name is lowercase letters, numbers and dashes, and not a command that Botkins or a provider has; the script has up to 20,000 characters. The computer keeps the script in the skill's folder and the SHA-256 of what it saved, and runs only a script that still matches. `catalog` lists each command that is on, with `kind: "Command"` and `source: "Script"`, so a composer needs no change. A phone sends `/name some words` as an ordinary message: the computer runs the script in the chat's project folder (else the bot's own), with the words in `$BOTKINS_ARGS` and on standard input, no time limit (Stop ends it), and the output (the last 12,000 characters) and any non-zero exit code come back as a plain command message. No session is opened and no model is called. `saveSkill` refuses to rewrite one, and no bot is offered one as a skill. Running one needs the team permission to use skills (`skills` "use"): the computer refuses a member whose role lacks it with a plain command message, and `catalog` lists the commands for a member only when their role (and that of the chat's own member) has it. A routine's run or a task whose prompt is `/name words` runs it the same way, with its output as the run's reply.

With `mcp-catalog-v1`, the direct apps catalog (`desktop/mcp-catalog.mjs`):

- `mcpCatalog.list()` returns `{entries, categories}`. An entry has `id, name, category, categoryName, description, transport ("http" | "stdio"), auth ("none" | "oauth" | "key"), keys: [{id, label, hint?}], docs, icon: {letter}`, then `url` for http, or `package, version, license, command, env` for stdio (`command` is the exact line, `env` the names of the values it gets), and `local` for a server another app runs on the computer. Its state: `added`, and when added `serverId, serverName, enabled`, `signedIn, signingIn` (oauth) and `keysSet` (key), and `commandChanged: true` when a program that holds keys runs an older command than the catalog's. Adding it then needs every key typed again (the answer says "Enter the … again" and nothing changes), because a saved key only goes to the command it was saved for. An entry never holds a key's value, or where a key goes beyond the names in `env`.
- `mcpCatalog.add(id, {keys?, confirm?})` adds the entry as a tool server, or, when it is already added, sets the keys given again (a key left out is kept). `keys` maps each key's `id` to the value typed; values go to the vault through `saveMcpServer`'s path and are never sent back. A stdio entry needs `confirm` equal to its `command`, which the client has shown and the person said yes to. It returns `{serverId, next}`: `"sign-in"` when the browser sign-in is next (`signInMcpServer(serverId)`), else `"done"`. The link refuses a saved credential's reference in `keys`. A server the person added by hand at the same address, or with the same npm package, counts as the entry.

The list needs the team's Tools view permission.

With `app-accounts-v1`, an app holds accounts, one per person ("one app, an account per person"):

- Each `mcpCatalog.list()` entry adds `accounts: [{serverId, serverName, label, person?, shared, mine, enabled, added, signedIn?, signingIn?, keysSet?, allows?, email?, mail?}]`. On a Himalaya account, `email` is shown to the owner and to the account's person, and `mail` (`{provider, email, username, imap, smtp, starttls}`, servers as host:port, or null when its config is missing) only when `mine`, to prefill the edit form. `person` is set on a personal account (a member id, or `"owner"` for the owner's private one) and absent on the shared one. A member sees the shared accounts and their own. The top-level state stays the account the caller's turns use: their own when they have one, else the shared one.
- `mcpCatalog.add(id, {..., shared?, label?})` adds the caller's own account when they are a member. For the owner, `shared` defaults to true, and `shared: false` adds or configures the owner's private account, never the shared one. A member's own account replaces the shared one of the same app in that member's turns only.
- `mcpCatalog.addMail({provider, email, username?, imap?, smtp?, starttls?, label?, organize?, send?, serverId?, bots?}, password, {shared?})` adds or changes a Himalaya Mail account. Providers are listed in the entry's `providers` (`custom: true` takes `imap` and `smtp` as host:port). `password` is typed once and goes to the vault. Leave it out on an edit to keep the saved one: that works only while the servers, STARTTLS and username stay the same, and otherwise the call fails asking for the password again. An edit keeps the account's owner and ignores `shared`. Bots only read until `organize` (`--allow-write`) or `send` (`--allow-send`) is on. It returns `{serverId, next: "done"}` after downloading the pinned program on first use.
- `mcpCatalog.removeAccount(serverId)` removes the caller's own account, or any account for the owner.

A member with Tools → Use may add, change or remove their own accounts and manage their sign-ins. The Link rejects these operations unless the workspace advertises `app-accounts-v1`. Devices still send `mcpCatalog.add`. For a member, the Link forwards it as `mcpCatalog.addForMember` with the authenticated principal. This internal call is not in `REMOTE_METHODS`. An older workspace rejects it even if the Link has stale capabilities. A current workspace rejects the legacy add from a member and the internal call from an owner.

Personal accounts take precedence in private chats. Shared chats use only permitted shared accounts. Himalaya Mail requires Send permission and follows the chat’s approval policy. When review is required, the owner sees the sending account, recipients and message. A saved recipient approval is scoped to the bot and account and must cover every recipient, including Cc and Bcc.

Search and preview need the team's Skills read permission. Upload and install need create permission, and confirming replacement also needs manage permission. Phones use the link for every file and catalog operation.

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

## My to-dos (`inbox-todos-v1`)

Use `inboxTodos(request)` on one connected computer with this capability. The host identifies the person from the pairing. Never put the result in state parts, a shared cache or a multi-computer merge. Without the capability, ask the person to update that computer. The CLI cannot open the list or grant access.

- `{ op: "list" }` returns `{ items, bots, assignment, reminders }`. The bot IDs belong to that computer. Every write returns the updated view.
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

### Thinking style

`settings.appearance.thinkingStyle` syncs like `backdrop` through `setPreferences`. It accepts `bands`, `peek`, `crew`, `juggle` or `melt`. Missing, invalid and earlier saved values (`coast`, `current`, `orbit`) use `bands`. An earlier style sent by an older app is accepted and leaves the computer's style as it was. An app that reads an earlier style from the computer keeps its own and doesn't send `thinkingStyle` to it. `avatarAnimations` remains local to each device.

### Work in chat ("work-in-chat-v1")

Settings › Chat › Work in chat replaced the pair Steps and Thinking on both apps (direction C of the work display, 2026-12-09). It is one synced choice in `settings.chatDisplay` (`sync-settings-v1`): `work: "off" | "lines" | "full"`. Off draws no line under a reply (the work stays in the message's menu and the rail); Lines (the default) is one quiet line under a reply that opens in place; Full opens that line by default. How a turn's work is drawn is `desktop/src/shared/workStory.ts`.

- **A computer with the capability** keeps `work` beside the pair and sets the pair from it (`WORK_PAIRS` in `link/settings-sync.mjs`: off is folded steps and hidden thinking, lines is folded and folded, full is open and open), so an older device reads the pair. A pair sent alone (an older device) that no longer matches the saved `work` clears it, and each device then reads the pair.
- **A computer without it** refuses `work` ("Unknown chat display setting"). A phone sends it only to a computer with the capability and sends an older one the pair; the desktop window sends the pair, then `work` alone, so an older computer keeps the pair and refuses only `work`.
- **Reading a record:** `work` when there is one; else the pair, where Open steps or Open thinking is Full and anything else Lines; and a device keeps its own choice when the pair that comes back is the one it sent (`syncedWork` in `workStory.ts`): Off has no pair of its own and would otherwise come back as Lines.
- **Independent visibility switches (`chat-display-switches-v1`):** `chatDisplay.updates` (interim assistant messages), `chatDisplay.showThinking` (chain of thought), and `chatDisplay.tools` (tool calls and code steps) are three independent booleans alongside `work`. `work` controls how finished work folds after a turn ends, while each switch controls whether its kind shows in the chat at all (live or after). Existing records without `showThinking` or `tools` migrate from `work` (`off` sets both off; `lines` and `full` keep both on). Clients send `showThinking` and `tools` inside `chatDisplay` only to hosts that advertise `chat-display-switches-v1`, while hosts keep legacy `thinking` and `steps` valid for older devices.
- The terminal sets them with `botkins preferences set chatDisplay.work off|lines|full`, `chatDisplay.updates on|off`, `chatDisplay.showThinking on|off`, and `chatDisplay.tools on|off`.

## Time zones and opt-in phone geofences (`timezones-v1`, `geofences-v1`)

- **Owner time zones (`timezones-v1`).** `settings.timezones` holds `{ home, work }` as validated IANA time zone strings (up to 64 characters, checked via `Intl.DateTimeFormat`) or `null`. Setting `timezones` via `setPreferences` is owner-only (`MEMBER_PREFERENCE_FIELDS` excludes it), and `filterParts` strips it for team members. Clients attach their current IANA time zone as `options.tz` on owner `send` calls; the host validates it and stores `Message.tz` on owner human messages in owner-only chats (`filterParts` strips `Message.tz` for team members). Precedence on turns and default routines is `Message.tz`, then `settings.timezones.home`, then the computer's local time zone. The terminal sets them with `botkins preferences set timezones.home <IANA|clear>` and `botkins preferences set timezones.work <IANA|clear>`.
- **Opt-in phone geofences (`geofences-v1`).** Named places, coordinates, and radii stay strictly local on the paired phone (never synced to the computer, boot cache, Watch, widgets, or telemetry). When the owner opts in and grants OS background location permission, the phone uses low-power OS region monitoring and reports transitions via the owner-only, non-gadget call `link.device.geofence({ label, event: "enter" | "exit", at })`. Any unknown field (such as coordinates, radius, or street address) is refused on the wire. The computer deduplicates transitions and routes them to matching owner routines, workflow `geofence` triggers, and owner-only proactive signals honoring quiet hours and proactive preferences.

## External agents (`external-agents-v1`)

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

## Updates kept out of a chat (`chat-updates-v1`)

Updates (what lands without the person asking at that moment: other bots' messages, task updates and results, project result cards, routine, flow and proactive messages) are counted in a pill under the face instead of filling the chat. The rules both apps follow are in `desktop/src/shared/chatUpdates.ts`.

- A chat summary carries `updatesSeenAt` (ms): how far this person has seen the chat's updates. It is per person for team members.
- `setChatFlags(chatId, { updatesSeenAt })` moves it forward, never back. It needs only the right to see the chat.
- A routine's message posted into another chat carries `fromRoutine: { id, name }`.
- Without the capability, apps leave updates in the conversation.
