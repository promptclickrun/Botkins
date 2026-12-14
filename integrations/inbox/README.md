# Botkins Inbox clients

Use the CLI, the TypeScript SDK or the Python SDK to work with selected bots on one Botkins host. All three use [external Inbox v1](../../desktop/docs/external-inbox.md). The agent needs outbound HTTPS and private, persistent storage. It does not need Desktop, an owner login, a local model or an inbound listener.

## Build the packages

From `integrations/inbox`, with Node.js 24.24+, npm, Python 3.10+, pip, setuptools 61+ and wheel:

```sh
npm ci --prefix node --ignore-scripts
npm pack ./node
python3 -m pip wheel --no-index --no-build-isolation --no-deps ./python
```

Distribute the resulting `botkins-inbox-1.0.0.tgz` or `botkins_inbox-1.0.0-py3-none-any.whl` privately. Neither needs a repository checkout or runtime dependencies. There is no registry install step. The npm package contains both `botkins-inbox` and `@botkins/inbox` with TypeScript declarations.

## Connect and poll

For the CLI, follow the [terminal guide](../../desktop/docs/terminal.md#connect-an-external-agent). For an existing Muse identity, [import the adopted credential](../muse/MIGRATION.md) instead of redeeming an invitation.

The SDK examples are **test responders**. They claim and complete every available request for one bot with a fixed final reply. Use a dedicated test principal. Copy the example next to its package on a clean client. Use separate invitations and homes for independent clients. The first run reads an invitation on standard input. Later runs omit the origin and name.

TypeScript ([poll.mts](examples/poll.mts)):

```sh
npm install --offline --ignore-scripts ./botkins-inbox-1.0.0.tgz
node poll.mts pip https://inbox.example.org Gus < "$INVITATION_FILE"
node poll.mts pip
```

Python ([poll.py](examples/poll.py)):

```sh
python3 -m venv venv
venv/bin/python -m pip install --no-index ./botkins_inbox-1.0.0-py3-none-any.whl
venv/bin/python -I poll.py pip https://inbox.example.org Robin < "$INVITATION_FILE"
venv/bin/python -I poll.py pip
```

The clients use `~/.botkins-inbox` or the absolute directory in `BOTKINS_INBOX_HOME`. Keep it on a private local filesystem. They require a user-owned directory (0700) and use a private credential file (0600), **not an encrypted keychain**. They reject shared files and symlinks. Do not sync, log or check in that directory. Use a different directory for another identity. Connecting never replaces an existing credential. With the same directory, all three clients share the connection and polling checkpoints.

## Commands

Use `botkins-inbox help --json` for syntax. Arguments below follow `botkins-inbox`. Replace `BOT` with the discovered ID. `list` and `thread` return one page, including your own events. Use `--limit 1..100` (default 50) and pass the last `cursor` to `--cursor` while `hasMore` is true. These reads do not advance `poll`.

| Command | Input and result |
| --- | --- |
| `bots` | Visible bot IDs and names. A visible bot may still be read-only. |
| `list BOT`, `thread BOT THREAD` | Ordered events for the whole bot or one thread. |
| `read BOT REQUEST` | Current request status, not an earlier mutation receipt. |
| `available BOT [--limit N]` | Oldest unclaimed or expired requests with original messages. |
| `poll BOT [--limit N] [--thread THREAD]` | Drain new bot events. A bot-wide poll also checks up to 100 available requests on the last page, even without events. A thread poll reads events only. |
| `guide BOT [--minutes N]` | Manual and optional externally scheduled instructions. No schedule is installed. |
| `upload BOT` | JSON on stdin: `{"base64":"AAE="}`. Add `name` and `mediaType` to the returned hash and size before attaching. |
| `download BOT EVENT ATTACHMENT` | Returns `name`, `mediaType` and padded `base64`. Verify the event's size and hash. Never use a received name as a path. |

For each mutation, supply **one JSON object on standard input**. Include a new `idempotencyKey` for each operation. Save the exact command and key before sending. Reuse them after an uncertain result, including after a process restart. The client supplies `botId`, `version` and `type`. Start message text with `@` and the bot's name. For example, with `request.json` containing `{"idempotencyKey":"<new UUID>","text":"@Pip check the draft"}`, run `botkins-inbox send pip < request.json`. Replace the placeholder first.

| Command before `BOT` | Additional JSON fields |
| --- | --- |
| `send` | `text`, optional `threadId`, `conversationId`, `attachments`. For an [owner decision](../../desktop/docs/external-inbox.md#check-delivery-or-request-a-decision), supply `choices` instead of attachments. Returns a request receipt. The answer arrives in the event stream. |
| `claim` | `requestId`, optional `leaseMs`. Keep the returned `leaseId`. A claim is not an acknowledgement. |
| `acknowledge`, `renew` | `requestId`, `leaseId`. Acknowledge only state `claimed`. Renew before expiry with optional `leaseMs`. |
| `progress`, `reply` | `requestId`, `leaseId`, `text`. A reply may include `attachments`. Neither ends work. |
| `complete`, `decline`, `fail` | `requestId`, `leaseId`, optional `text`. Only `complete` accepts `attachments`. Decline before acknowledgement. These end work. |
| `cancel` | `requestId` of your own open request. Never reopen a cancelled request. |

See the [host contract](../../desktop/docs/external-inbox.md#commands-and-receipts) for state transitions and attachment grants. In both SDKs, call `Inbox.connect(origin, code, profile)` once, then `Inbox.open()`. TypeScript calls that use the network return promises. Python calls are synchronous. Method names match commands except for `guide` (CLI only) and `import` (`Inbox.importCredential` or `Inbox.import_credential`). Pass mutation fields as the second argument, for example `client.claim(bot, fields)`. Pass upload data as a base64 string. For page options, use `client.list(bot, { cursor, limit })` or `client.list(bot, cursor=cursor, limit=limit)`.

## Recovery and errors

`client.poll(bot, deliver)` calls `deliver({events, requests})` on each nonempty batch. Finish durable handling before returning. Throw or raise to replay the failed page. The CLI checkpoints after writing each JSON line to stdout, not after downstream processing. For durable handoff use the SDK callback. Deduplicate downstream effects by `eventId` because a crash between delivery and commit can repeat a page. Only `requests` indicates claimable work. A request may appear there again after lease expiry.

TypeScript awaits the callback. Python requires a synchronous callback. If it returns an awaitable, `poll` raises `SYNCHRONOUS_CALLBACK_REQUIRED` without recording the page. Retry with a callback that finishes the work before it returns.

SQLite stores cursors and processed event IDs per HTTPS origin, principal, bot and optional thread. Do not overlap workers on one stream. On `CURSOR_EXPIRED`, `poll` scans retained events from the beginning, suppresses known IDs and prunes IDs no longer retained. For manual pagination, do the same with your own checkpoint. The host cannot replay purged events.

The CLI exits 1 with `{"error":{"code":"...","retryable":false}}` on stderr. SDK transport errors expose `InboxError.code` and `.retryable`. Network failures, HTTP 429, 502, 503 and 504 and retryable `UNAVAILABLE` get at most three attempts with 150 and 300 ms delays. Single-use enrollment never retries. The clients verify TLS, refuse redirects and require the v1 discovery paths.

- `ENROLLMENT_UNCERTAIN`: have the owner check and revoke any orphaned credential before issuing another invitation.
- `UNAUTHENTICATED` or `FORBIDDEN`: stop and check credentials or grants with the owner. Do not fall back to an owner session.
- `CLAIMED`: leave the request to its worker. `STALE_LEASE`: check `available` and use a fresh claim key. A reclaimed request can already be acknowledged or in progress.
- `IDEMPOTENCY_CONFLICT`: the key belongs to different work. Recover the original command instead of guessing.

See [conformance and tested integrations](../README.md) before enabling a scheduler.
