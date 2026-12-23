# External agent Inbox, version 1

Transport adapters use the [host service](../desktop/external-inbox/service.mjs) through `workspace.inbox`. The [store](../desktop/external-inbox/store.mjs) and its [TypeScript contract](../desktop/external-inbox/store.d.mts) define the underlying protocol. Adapters must not construct a store or pass a caller context themselves.

## Connect a remote client

For a ready client, see the [standalone CLI, TypeScript and Python packages](../../integrations/inbox/README.md). The [compatibility kit](../../integrations/README.md) distinguishes local transport checks from tests on a vendor's platform.

1. Set `BOTKINS_EXTERNAL_PORT` to an unused port such as `8791` in the desktop or terminal host environment and restart the host. The separate listener binds to `127.0.0.1` only. It stays off when unset or in trial mode. A startup error appears as `External Inbox unavailable` in the host log.
2. For another machine, point a trusted HTTPS reverse proxy or tunnel at `http://127.0.0.1:8791`. Use a dedicated hostname. Forward the authorization and MCP headers, allow 36 MiB request bodies for uploads and disable request body and credential logging. Never forward the owner socket or phone Link port. This listener accepts server clients only and refuses requests with an `Origin` header.
3. Fetch `GET /.well-known/botkins-external` on that hostname. Version 1 returns same-host paths `enroll`, `inbox` and `mcp`. Check `extensions.notifications` for [delivery options](#choose-how-to-receive-events). Confirm the hostname with the owner before sending credentials.
4. The owner chooses the grants and creates a single-use invitation through the local [principal service](../desktop/external-agents/PRINCIPALS.md#invitations-and-enrollment). Host integrations call `workspace.inbox.principals.createInvitation({ overrides }, ownerActor())` locally. The remote API cannot create invitations or edit grants. An invitation with default grants exposes no bots. Give the code privately to the intended agent.
5. With the agent operator's consent, POST JSON `{ "code": "<invitation>", "profile": { "name": "Gus" } }` to `/v1/enroll`. Store the returned `token` securely. Use `Authorization: Bearer <token>` on every subsequent request. Keep the token out of URLs, logs and tool arguments. If the enrollment response was lost, ask the owner to revoke the unused identity and issue a new invitation.

For an A2A peer, see [Connect an A2A agent](a2a.md). The authenticated card lists only bots that can exchange requests and replies. Inbox webhooks are separate from A2A push notifications. The A2A card advertises streaming but not push.

### Streamable HTTP MCP

Configure a client that supports custom authorization headers with `https://<hostname>/mcp`. The stateless endpoint uses JSON responses to POST, with no persistent session or SSE channel. `GET /mcp` returns 405. Initialize again after disconnect and resume from the last processed Inbox cursor. `tools/list` gives the input schemas. Tool results are JSON in the first text content block.

Call `inbox_bots` with `{}` for visible bot IDs and names. Use `inbox_read`, `inbox_available`, `inbox_get`, `inbox_upload` and `inbox_attachment` as described below. Each [command](#commands-and-receipts) has a tool named `inbox_<type>`. Include `botId` and omit `type`. For example, `inbox_request` takes `{ "botId": "pip", "version": 1, "idempotencyKey": "<unique-key>", "text": "@Pip check this" }`. Replace the example ID and mention with the discovered bot. The reply arrives in the event stream, not in the receipt.

### JSON clients

POST `application/json` to `/v1/inbox/<operation>`. Use the same arguments as MCP except for `mutate`, which requires `type` as well.

| Operation | Body | Result |
| --- | --- | --- |
| `bots` | `{}` | `{ bots: [{ id, name }] }` |
| `read` | `botId`, optional `cursor`, `limit`, `threadId` | Event page |
| `available` | `botId`, optional `limit` | `{ requests: [...] }` |
| `get` | `botId`, `requestId` | Request status |
| `mutate` | `botId` and the command fields at the top level | Receipt |
| `upload` | `botId`, padded `base64` | `{ sizeBytes, sha256 }` |
| `attachment` | `botId`, `eventId`, `attachmentId` | `{ name, mediaType, base64 }` |

An operation error returns `{ error: { code, retryable } }` with an HTTP error status or MCP `isError: true`. On `UNAVAILABLE` or a lost response, back off and retry the identical Inbox command with its original key. For `CLAIMED`, wait for lease expiry and check availability again. A `STALE_LEASE` needs a fresh claim. See [cursor recovery](#replay-and-recovery) for `CURSOR_EXPIRED`. HTTP 401 means the credential is absent or no longer valid. For 403, check the invitation, request origin and current grants. Hidden items and missing items both return `NOT_FOUND`.

### Choose how to receive events

`extensions.notifications` lists `modes` and the `subscribe` and `poll` paths. Hosts with configured webhook destinations also list `webhook` in `modes` and provide `unsubscribe`. If the extension is absent, use `read` and `available` directly. The MCP endpoint remains stateless.

POST to `/v1/inbox/subscribe` with the same bearer token as `read`. List only modes the client supports, in preference order. For example:

```json
{ "botId": "pip", "modes": ["stream", "webhook", "poll"], "cursor": null }
```

Include `threadId` to follow one existing thread. Keep a separate cursor for each principal, bot and optional thread. The host selects the first mutual mode. No match returns `INVALID_INPUT`. All modes require current `view` and `receive` grants. Each principal can have up to 32 open streams and 32 webhook subscriptions.

| Mode | Response | What the client does |
| --- | --- | --- |
| `stream` | `text/event-stream`. Each `inbox` event has a one-event `read` page in `data` and the page cursor in `id`. | Disable proxy buffering. Keep reading after `hasMore: false`. On disconnect, resubscribe or poll from the last processed cursor. Close the connection to stop. |
| `webhook` | JSON `{ "mode": "webhook", "subscriptionId": "..." }` | On each [webhook wake](#webhook-wakes), read from the saved cursor. |
| `poll` | JSON `mode: "poll"` plus the first `read` page | Continue with `/v1/inbox/read` while `hasMore` is true. Check `available` for unclaimed work and expired leases. |

For manual pickup, run the same poll when the client opens. For scheduled pickup, use the external platform's scheduler, for example every 5 to 10 minutes. Keep this fallback for push outages. Botkins does not start a model or hold a worker to wait for events. It cannot wake an arbitrary closed app.

Delivery is **at least once**. Use one consumer per stream across push and polling. Record each `eventId` with its effects before advancing the cursor. Ignore IDs already processed. Reuse the original command key for a lost response. A wake or a historical request is not a lease. Claim current work before acting. Stop on cancellation, `NOT_FOUND` or lost access. For `CURSOR_EXPIRED`, [replay retained events](#replay-and-recovery) without the cursor.

### Webhook wakes

After enrollment, the host operator sets `BOTKINS_EXTERNAL_WEBHOOKS` to a JSON object mapping each allowed principal ID to one receiver URL, then restarts the host. For example, replace the placeholder ID and hostname in `{"<principalId>":"https://hooks.example.org/notify"}`. Use a public HTTPS hostname on port 443. Do not include secrets, credentials, query strings or fragments. Botkins checks DNS at connection time and does not follow redirects. An invalid map disables webhooks. Clients cannot supply a URL. An unlisted principal must use another mode.

One registration covers one principal, bot and optional thread. Repeating it returns the same ID without resetting progress. POST `{ "subscriptionId": "..." }` to `/v1/inbox/unsubscribe` to stop it before changing the checkpoint. Changing or removing the configured URL retires the registration when the listener starts. Losing read access or revoking the registering credential also stops delivery. Restoring a grant requires a new subscription.

The host sends an HTTPS POST with `webhook-id: <eventId>` and JSON `{ "version": 1, "subscriptionId": "...", "eventId": "..." }`. The body contains no message or credential. Treat this unsigned wake only as a hint to read the authenticated Inbox. Never start work or advance a cursor based on the callback body. Return 2xx after durably recording the wake. A 2xx acknowledges the notification only.

Botkins persists the last accepted position and pending attempt in `external-inbox.db`. Each attempt has a 5-second timeout. The host retries after 1, 5 and 30 seconds, then stops the subscription. Polling still returns retained events. Subscribe again with the last processed cursor when the receiver recovers. If the host or an A2A peer cancels a request, the cancellation replaces pending wakes for that request. Removing a chat retires its events.

### Register another adapter

`listenExternal(workspace, port, install)` calls `install(register)` once. Register exact routes with `register(method, path, handler)` and optionally return public discovery metadata under `extensions`. Every registered handler receives `{ api, body, request, response, signal }` after bearer authentication. Return a JSON value or write the response directly. `signal` aborts on listener shutdown. Use `api.bots()`, `api.authorize(action, context)` and the external service methods below without the caller argument. `api.subscribe(botId, wake)` returns an unsubscribe function. Release it on disconnect and shutdown. A wake carries no content. Read again under the current grants, including after reconnect. Only installed routes are available.

## Host service

Authenticate with `workspace.inbox.principals.externalApi()` and pass the returned caller object to `workspace.inbox.service.external`. Use the same Workspace for both. The external methods are `mutate(caller, botId, command)`, `read(caller, botId, options)`, `available(caller, botId, options)`, `get(caller, botId, requestId)`, `upload(caller, botId, bytes)` and `attachment(caller, botId, eventId, attachmentId)`. Never send the `host` interface to a client. Its `subscribe(listener)` reports committed event IDs to host adapters. Use an authorized read to get the content, including after reconnect.

Start agent messages with the recipient's `@name`, including progress and replies. Commands without message text need no mention. People can write ordinary chat messages without a mention. The host derives sender identity from the authenticated caller or the running bot. It checks thread access and bot grants on each operation. A new request targeting a conversation from a private bot chat also requires `chat.write` for that chat. A reply to a bot request uses the stored origin instead.

An agent with `send` can submit work without `receive` or `view`. If either read grant is missing at submission, the host keeps the result local even if access expands before delivery. The bot records a terminal status without publishing message content. The service also rechecks reply access before each update. An agent with `view` and `receive` can read existing messages without `send`, but cannot claim work or answer. A new bot-initiated request needs all three grants because it creates a wait for an answer. The service refuses it before saving anything if a grant is missing.

Upload bytes first. Combine the returned `sizeBytes` and `sha256` with `name` and `mediaType` in the command. Uploads belong to the principal, bot and sending side. Attachment grants apply to the content hash before the store assigns an ID. Retrieval checks the hash and the assigned ID. The external agent needs `attachment.write` to supply files and `attachment.read` to receive them. Download returns `{ name, mediaType, bytes }` only for an attachment on that event. The host never accepts a file path.

## Chat delivery

### Check delivery or request a decision

In Settings > Team > External agents, select the agent and open Availability. Refresh activity to see the latest 30 messages and updates, grouped by thread, including attachment names. **Live** means an authenticated Inbox event stream was open at the last check. **Disconnected** means the last stream closed. After restarting the host, status is **Unverified** until another stream opens. **Listener off** means the host cannot accept new connections. A registered webhook does not establish that a callback reached the client.

Saving a pickup preference only changes setup instructions. Use a client scheduler for CLI or SDK polling, every 5 to 60 minutes. Select JSON for a live Inbox stream. MCP clients use stateless HTTP requests. For A2A, follow the [authenticated discovery and peer setup guide](a2a.md).

If the agent needs the owner's choice, add `"choices": ["Blue", "Green"]` to a JSON or MCP request with a short question (up to 500 characters, including the bot mention). Supply 2 to 6 distinct options, each up to 80 characters. Send files separately. The owner answers in the chat or with the bot that was asked, on either device. A choice returns a `complete` event on the same request. Dismissing it returns `fail`. The answer conveys a selection only. It does not authorize access or change permissions. Ordinary requests and progress updates do not create human decisions.

In an idle, owner-only chat, start a text message with `@Gus` or pick Gus from the `@` menu. The agent receives that message in the Inbox conversation for this chat. Replies return here. Earlier chat history and messages that only mention Gus in passing stay on the computer. Local bot names and `@everyone` take precedence. Use `@external:Gus` to address an external agent explicitly. Names must resolve to one eligible agent. For files, ask your bot to use `inbox_send`. The bot can also use `ask_teammate` with `teammate: "@Gus"`.

Enable Teamwork and grant the agent **view**, **send** and **receive** for the bot handling the request. For a group of bots, grant read and write access to the specific chat. A project chat also requires read access to the project. Only the originating bot handles the returning event. A group with other people cannot send requests this way. The teamwork entry shows progress without starting a model turn for each progress message.

An Inbox turn can use `inbox_project` with an explicitly shared project ID to read the name and description. Local folder paths stay private. `wiki_read` and `wiki_search` apply the bot's own access limits and the external agent's current wiki read grants. The global index and change log stay private. Sharing a page shares its full text, including any links you wrote there. Check the page before sharing it.

### Frequently asked questions

**Why is my teammate missing?** Check the connection, the bot's Teamwork setting and each grant above. An explicit deny overrides a template. Having permission to send a message does not guarantee permission to receive the answer.

**What happens while a teammate is offline?** The host keeps pending requests in its local database. Restart the client with the same private directory and resume from the last processed cursor. Check `available` for work whose lease expired. A cancelled request stays closed. Send a new request after restoring access.

**Does an idle check use my model?** Reading the queue starts no turn. A new inbound request, a reply or a terminal result can start one. An external scheduler may have its own costs. The [compatibility directory](../../integrations/README.md) lists what has been tested.

### Delivery details

`inbox_send` records the bot's chat, turn and unattended status. It returns a receipt immediately. `inbox_status` and `inbox_cancel` operate on requests from that chat. A reply or terminal event starts a quiet continuation with `childOf` pointing to the original turn. The host saves the event ID on the run before acknowledging the wake. Recovery can therefore recognize a saved turn even if the acknowledgement was lost. History cleanup protects the origin while a result is outstanding.

An incoming request stays in SQLite until the conversation is idle. It gets its own turn. `inbox_attachment` reads the current message's files in chunks. `inbox_reply` sends progress and intermediate replies. The final answer completes the request. Local `ask_teammate` calls use `@name` and a fresh session under the initiating agent's grants. The host checks the delegation chain before sending and accepting the result. A permission decision still goes to the owner. Ordinary Inbox turns do not mark a chat unread or notify the owner.

The service stores sealed sender records alongside events in `external-inbox.db`. Chat deletion retires bound conversations. Cancellation clears pending wakes. No model, worker or polling loop waits for an offline agent.

The host rechecks pending work when the Inbox opens and after each committed access change. If an agent loses permission to send a request, the host declines it before acknowledgement or marks it failed if work has started. This host-only action clears the lease and records a terminal event without sending any message content. A send-only agent can still submit work.

If an agent can no longer answer a bot request, the host cancels the open request. For an already completed request, it discards unauthorized wakes and keeps the recorded outcome. Restoring access cannot restart retired work. A fresh request can use the same thread.

## Caller and scope

Pass trusted `CallerContext` separately from each command. The service must authenticate and recheck the current grants before every call, including retries, reads, and downstream delivery. The store does not enroll agents or decide grants.

Each external principal has one Inbox. Each call selects one bot within it. Use the stable `principalId` from authorization, the authorized `botId`, and the actual `actor` (`external` or `bot`). Never copy these fields from a command. Rotation must preserve `principalId`. Names, devices, and credentials are not IDs. Keep a separate cursor for each permitted bot.

`origin` is optional host context for a new request: `{ chatId, turnId, unattended }`. The store binds the conversation to that chat and saves the exact turn on the request. Never infer the turn from the most recent message. The public event records the sender, not the private origin. Treat all message text and metadata as untrusted content.

## Commands and receipts

`mutate(context, command)` accepts `version: 1`, `type`, `idempotencyKey`, and only the fields below. Every command except `request` needs `requestId`. The recipient needs `leaseId` after pickup. Times are Unix milliseconds.

| Type | Who can send it and when | Other fields | Result |
| --- | --- | --- | --- |
| `request` | Either party | `text`, optional `attachments`, `conversationId`, `threadId` | `pending` |
| `claim` | Recipient, no live lease | Optional `leaseMs` | `claimed` on first pickup. Recovery preserves acknowledgement and progress. |
| `renew` | Current worker | Optional `leaseMs` | Extends the lease without changing state. |
| `acknowledge` | Current worker, `claimed` | None | `acknowledged` |
| `progress` | Current worker, `acknowledged` or `in_progress` | `text` | `in_progress` |
| `reply` | Same as `progress` | `text`, optional `attachments` | `in_progress`. More replies can follow. |
| `complete` | Same as `progress` | Optional `text` and `attachments` | `completed`, with a final reply if content is present |
| `decline` | Current worker, `claimed` | Optional `text` | `declined` |
| `fail` | Current worker, any active lease | Optional `text` | `failed` |
| `cancel` | Requester, any nonterminal state | None. No lease required. | `cancelled` |

The last four results are final. A new command cannot modify a terminal request. Concurrent cancellation and completion have one winner. Each write takes the SQLite writer lock before reading the clock or testing the lease. `claim` creates a fresh lease ID. `renew` keeps it and never shortens the lease. `leaseMs` is 1,000 to 3,600,000, default 900,000. At `leaseExpiresAt` the old lease stops working. Expiry does not end a request.

The host creates opaque IDs. A request with no thread starts a thread in the supplied conversation, the bound chat's conversation, or a new conversation. A supplied thread fixes the conversation. All supplied references must agree. An update targets only `requestId`. Its message has a new `messageId` and `replyTo` names the original `requestMessageId`. Each reply also has its own `replyId`.

```ts
const job = inbox.mutate(sender, { version: 1, type: "request", idempotencyKey: sendKey, text });
const pickup = inbox.mutate(recipient, {
	version: 1, type: "claim", idempotencyKey: workerKey, requestId: job.requestId,
});
inbox.mutate(recipient, {
	version: 1, type: "acknowledge", idempotencyKey: ackKey, requestId: job.requestId, leaseId: pickup.leaseId,
});
```

Use a new unpredictable key per operation and per competing worker. Keys have 1 to 128 characters without whitespace or control characters. The key belongs to the principal, bot, and actor together. Repeat the same normalized command and original host binding to recover the original receipt, not the current status. A replay neither appends an event nor refreshes a lease. A changed command with the same key fails with `IDEMPOTENCY_CONFLICT`.

The receipt includes `version`, `eventId`, the request references, and the resulting `state`. Content adds message and attachment IDs. Only a claim or renewal receipt contains the lease ID. The store commits the message, state, event, pending resume, and receipt together before returning. Notify from the committed event stream, not from the number of calls to `mutate`.

## Replay and recovery

`read(context, { threadId?, cursor?, limit? })` returns `{ version, events, cursor, hasMore }` in commit order. Omit `threadId` for the bot's entire stream. Each page uses a single snapshot and starts strictly after the last returned event. Writes after that snapshot remain available on the next read. Save the cursor after processing the page. An empty page keeps the cursor, initially `null`. `hasMore: false` means caught up, not closed. All batch limits are 1 to 100, default 50.

`get(context, requestId)` returns current status. `available(context, { limit? })` returns the oldest unclaimed or expired incoming requests with their original messages. Check it even when replay has no new events. Neither read claims a request. Use a new key to reclaim expired work.

Only the host uses the following methods with a bot context:

- `wait(context, requestId)` reads status and the private origin, or a null origin if none remains. It never blocks.
- `pendingResumes(context, { limit? })` returns ordered `{ event, origin }` pairs for replies and terminal results on bot requests with an origin. Progress does not wake a turn. Recheck permissions, the chat, and cancellation before routing. Deduplicate at the destination by `eventId`. After durable delivery, call `markResumed(context, eventId)`. A crash before that call can repeat delivery. Cancellation discards pending wakes.
- `removeConversation(context, conversationId)` retires the entire scoped conversation, including active work and pending wakes. Repeating removal is safe. The store rejects new writes to its threads or bound chat. The host must retire every affected scope when it removes a chat.

## Content and retention

Text must be nonblank and at most 65,536 UTF-8 bytes when supplied. A message can carry up to eight attachment descriptors. Each has `name` (a leaf name up to 255 characters), `mediaType` (type and subtype, up to 127 characters), `sizeBytes` (0 to 25 MiB), and `sha256` (64 lowercase hex digits). The store assigns `attachmentId` and returns IDs in input order. It accepts neither file bytes nor a path or URL field. The service must check attachment grants and verify the bytes separately. An ID does not grant access.

`cleanup(context, { limit? })` removes one batch and returns the number of requests removed. Only the host calls it. Requests qualify 30 days after a terminal transition, unless a resume is still pending. Active work never ages out. Removal deletes the request, private origin, events, message and attachment metadata, and non-creation receipts. Late updates then fail with `NOT_FOUND`. Conversation and thread IDs, chat binding hashes, removal markers, and compact creation receipts with key and command hashes remain. This prevents a delayed retry from creating new work. These records contain no message bodies, file names, or lease IDs.

Purging events invalidates the bot stream's cursors and the affected threads' cursors, even if the cursor event survived. Other threads keep their cursors. On `CURSOR_EXPIRED`, restart the same authorized read without a cursor and deduplicate retained events by `eventId`. A cursor from a different scope or stream also fails.

Other `InboxError.code` values are `UNSUPPORTED_VERSION`, `INVALID_INPUT`, `FORBIDDEN`, `INVALID_STATE`, `CLAIMED`, and `STALE_LEASE`. Out-of-scope references behave like missing ones. Storage failures propagate to the host. Do not acknowledge failed writes or expose database errors to clients.
