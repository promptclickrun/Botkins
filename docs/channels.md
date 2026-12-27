# Channel Hooks

Publish a Botkins bot to external messaging channels so direct messages, allowed group mentions, or allowed channels trigger bot turns and send replies back to the same thread.

Supported channels:

- **Slack** — Socket Mode (outbound WebSocket, no public URL)
- **Telegram** — Long polling via `getUpdates` (no public URL)
- **Discord** — Gateway WebSocket v10 with Message Content intent (no public URL)
- **iMessage** — `imsg` CLI locally on macOS or via a paired Mac node host

All four transports connect **outbound by default** — no inbound tunnel, reverse proxy, or public URL is required. Slack events and Telegram updates can also come in through the link server's `webhooks/<routeId>` address. See [Webhooks](#webhooks).

---

## Setup guides

### Slack (Socket Mode)

1. Open [api.slack.com/apps](https://api.slack.com/apps) and click **Create New App** → **From scratch**.
2. Open **Socket Mode**, turn it **On**, and generate an **App-Level Token** with the `connections:write` scope (`xapp-...`).
3. Open **OAuth & Permissions** and add these **Bot Token Scopes**:
   - `app_mentions:read`
   - `chat:write`
   - `im:history`, `im:read`, `im:write`
   - `channels:history`, `groups:history` (if you plan to enable group channels)
4. Open **Event Subscriptions**, enable events, and subscribe to bot events:
   - `app_mention`
   - `message.im`
   - `message.channels`, `message.groups` (optional, for group channels)
5. Install the app to your workspace and copy the **Bot User OAuth Token** (`xoxb-...`).
6. In Botkins, open **Settings › Channels** (or run `botkins channels add slack --bot <bot>`), paste both tokens into the vault-backed prompt, and click **Test**.

### Telegram (Long polling)

1. Message `@BotFather` on Telegram and run `/newbot`.
2. Choose a display name and a username ending in `bot`.
3. Copy the Bot Token (`123456:ABC-...`).
4. Optional: if you later enable allowed group channels and want the bot to see all messages rather than only commands/mentions, adjust `/setprivacy` with `@BotFather`.
5. Add the connection in **Settings › Channels** or run `botkins channels add telegram --bot <bot>`.

### Discord (Gateway WebSocket)

1. Open the Discord Developer Portal and click **New Application**.
2. Go to **Bot**, copy or reset the **Bot Token**, and enable **Message Content Intent** under **Privileged Gateway Intents**.
3. Under **OAuth2 › URL Generator**, check `bot` and grant:
   - `View Channels`
   - `Send Messages`
   - `Send Messages in Threads`
   - `Read Message History`
4. Open the generated invite URL to add the bot to your server.
5. Add the connection in **Settings › Channels** or run `botkins channels add discord --bot <bot>`.

### iMessage (`imsg` CLI — local Mac or paired Mac node host)

Botkins runs `imsg` directly with an argument array (never a shell), reusing binary discovery from `desktop/desktop/mactools.mjs`.

#### Option 1: Local Mac

1. Install the `imsg` CLI on the Mac running Botkins (for example `brew install steipete/tap/imsg`).
2. Grant **Full Disk Access** to Botkins (or your terminal/service) so `imsg watch` can read Messages history.
3. Add the channel in **Settings › Channels** (choose **This computer (local Mac)**) or run `botkins channels add imessage --bot <bot>`.
4. On the first outbound reply, macOS prompts *"Botkins wants access to control Messages"*. Click **Allow**. While blocked, Botkins reports status **`waiting_permission`** (*"waiting for macOS permission on local Mac"*) instead of hanging.

#### Option 2: Via a paired Mac node host (for Linux / cloud Botkins hosts)

1. Pair your Mac as a node host (`docs/node-host.md`) with `imsg` installed and Full Disk Access granted on that Mac.
2. On the Mac node host, ensure the node exec policy is not set to `deny` — the node automatically advertises `channel.imessage.watch` and `channel.imessage.send` in its capability list, gated by its grants and exec policy.
3. On the bot's host, configure iMessage in **Settings › Channels** and select the paired Mac node host (or run `botkins channels add imessage --bot <bot> --node <host-id>`).
4. Approve the node grant for `channel.imessage.watch` / `channel.imessage.send` on the Mac, with **Always allow**. **Allow once** covers one check for messages or one reply. Inbound events stream over the same-owner encrypted `teamwork-peers` transport and replies run `imsg send --chat-id` on the Mac node. If you deny a grant for watching, the channel stops asking until you pause and resume it.
5. If macOS has not yet granted Messages Automation on that Mac, Botkins shows **`waiting_permission`** (*"waiting for macOS permission on <node>"*) until you click **Allow** on the Mac.

#### What the Mac's `imsg` can do

Botkins reads `imsg status --json` on the Mac that runs `imsg` (this computer, or the Mac node host) and fits the channel to it (`desktop/desktop/imsg-capabilities.mjs`):

- **Basic** (SIP on, or SIP off with Messages not started by `imsg launch`): plain text replies, the same as before.
- **IMCore bridge** (SIP off and `imsg launch`, or `imsg launch --install-agent` to keep it running after login): the person also sees a read receipt when the bot picks up their message, and a typing bubble while it works. The bubble comes down when the reply is sent. A Mac node host advertises its tier as `imessage` in its capability document, and adds `channel.imessage.presence` (typing and read) only when the bridge's `typing` or `read` selector is there. It also reports its status with each watch poll.

**Interim messages.** By default a channel sends only the bot's final reply: the lines it writes before tool calls stay in the Botkins chat and are not sent. Turn **Interim messages** on for the connection (Desktop or Phone, or `interimMessages: true` in its policy) to send each of those lines as its own message while the bot works; the final reply then carries only what came after. This is the same on every channel, also when the bot runs on another paired computer (option 3 below). That computer must be on a version that knows the setting. An older one sends one reply at the end. If a turn ends with only interim lines, its last line is the reply.

#### Option 3: Local Mac iMessage with a primary agent on a paired remote host

If Messages runs on your Mac, you can assign a primary bot that runs on another paired Botkins host (for example a cloud VPS) instead of a bot running locally on the Mac:

1. Pair the Mac and the remote host under the same Botkins account so they can reach each other over the encrypted `teamwork-peers` transport.
2. In **Settings › Channels** (Desktop or Phone) on the iMessage connection, pick a bot under the remote computer's group in the **Answers as** picker — or run:
   ```sh
   botkins channels remote-bots
   botkins channels bind <connection> <bot> --bot-host <remote-host-id>
   ```
3. Inbound messages are checked by the Mac's channel policy first (DM pairing/allowlist, group rules, rate limits, daily turn cap, and untrusted framing). Allowed turns are dispatched over `teamwork-peers` (`channel.submit` / `channel.status` / `channel.cancel`) to the remote host, where the assigned bot runs under the channel's `toolProfile` (`restricted` by default, capped approvals) and sends its scrubbed reply back to the Mac to deliver via `imsg send`.

**Long turns.** A turn on the other computer has no time limit. While that computer says the bot is working, the Mac keeps asking, less often the longer it takes (every 15 seconds at most).

- If the Mac can't reach that computer for 10 minutes, or restarts in the middle of a turn, it stops asking and cancels nothing. The bot's computer hands the reply over (`channel.later`) once the Mac hasn't asked for a minute, or a few minutes after the Mac can be reached again. It is sent once.
- If the bot's computer restarts, it still knows which of the Mac's messages aren't answered yet, for up to 3 days. A reply that was ready is handed over when it starts, and each is sent once. A turn that a crash or power cut interrupted goes on, and its reply reaches the Mac too. Quitting or updating Botkins there stops the turns it is working on for the Mac.
- The replies of a conversation arrive in the order of its messages. A reply that is ready waits until the one before it has arrived.
- Nothing more of a stopped turn is sent, including updates it wrote that hadn't gone out yet and later results of work it had started. The same holds for a message the Mac gave up, for example because you paused the connection while it waited for the answer.
- Stopping the turn, pausing the connection or removing it cancels it. A turn whose chat was deleted, or whose waiting message was taken back, ends too.
- With an older version on the bot's computer, a Mac that restarts in the middle of a turn, or can't reach that computer for 10 minutes, doesn't get the reply.

**Results that come later.** When the bot answers first and a helper, teammate or MCP task finishes afterwards, the bot's computer hands that reply to the Mac too (`channel.later`). It arrives once, in the conversation and thread that asked, after the first reply.

- The bot's computer keeps it while the Mac is away, across restarts of either one, for up to 3 days and 100 replies. It asks the Mac nothing while no reply waits. A result that was finished just before the bot's computer stopped is found when it starts again, for messages up to 7 days old.
- The Mac sends it only while the connection is on, not paused and still set to that bot, and only to where a message it gave out in the last 7 days came from. Otherwise it is dropped.
- The interim setting, message splitting, secret removal and the activity list work as for any reply.
- What you type into that chat in Botkins, and what routines write there, stays in Botkins. (With the bot and the channel on one computer, those replies are sent to the channel.)
- The bot's computer has to be able to reach the Mac, directly or over the relay.
- Both computers need a version with this. With an older one on either side, no later result is sent.

---

## Webhooks

A Slack or Telegram connection with a `webhookRouteId` also takes what is posted to `webhooks/<routeId>`. Add the service's secret to make the webhook check who posts. It is optional and kept in the vault.

| Channel | Secret | Where it comes from |
|---|---|---|
| Slack | Signing secret | Your app's **Basic Information** page, under **App Credentials** |
| Telegram | Webhook secret token | A value you choose (1 to 256 letters, digits, `_` or `-`) and give to `setWebhook` as `secret_token`. Botkins doesn't register the webhook for you. |

Add it in **Settings › Channels** on the computer or the phone, or with `botkins channels secret <connection>`.

With a secret, the webhook takes a post only when the service sent it: Slack's signature over the body, at most five minutes old, or Telegram's `X-Telegram-Bot-Api-Secret-Token` header. Anything else gets `401`, starts no turn, and shows in the connection's activity at most once a minute. Socket Mode, long polling and the Gateway need no secret.

---

## Security model

External channels can be reached by strangers. Botkins applies strict defaults on every new connection:

| Control | Default | How it works |
|---|---|---|
| **Direct messages** | `pairing` | Unknown senders receive a one-time pairing code and **no bot turn**. Once the owner approves the code (Desktop, Phone, or `botkins channels pair approve <code>`), the sender is added to the connection's allowlist. Other modes: `allowlist`, `open`, `off`. The accounts in **Your account** need no pairing or allowlist entry. |
| **Groups** | Off | When turned on, the bot only answers in explicitly listed group/channel IDs, defaulting to `mention` mode (`@mention` or reply to the bot) or optional `all` mode. |
| **Tool profile** | `restricted` | Channel-triggered turns disable shell, file writes, node operations, browser automation, outbound email/messages, purchases, vault/secrets, and routine/task/plugin edits. Only read-only knowledge tools remain enabled. The owner can widen a connection to `standard` (with a warning). |
| **Approvals** | Capped & never in-channel | Anybody else's message never inherits your `approval: "all"` or YOLO auto-approval. `restricted` runs in a read-only sandbox and refuses writes/commands; `standard` caps approvals at `ask` so approval-gated tools route to the owner's Desktop/Phone approval surfaces (never prompted inside the external channel). The one exception is [your own messages](#your-account) on `standard`: they follow your approval setting. |
| **Prompt injection** | Untrusted framing | Inbound text is wrapped as untrusted external content with its channel and sender metadata and cannot override the bot's instructions or tool profile. |
| **Secrets** | Vault-only | Tokens live only in the encrypted vault (`vault:<id>`). They never appear in `workspace.json`, logs, tool results, or transcripts and are never echoed. |
| **Limits** | Enforced per connection | Per-sender and per-connection rate limits, maximum inbound length, attachment size/type caps (downloaded into a sandboxed temp folder), daily turn cap (notifies the owner when hit), and ignoring the bot's own and other bots' messages by default. |
| **Activity** | Metadata only | Records timestamp, connection, sender ID, conversation ID, and decision (`allowed`, `paired`, `denied`, `rate_limited`, `reply_sent`) — never message bodies by default. |
| **Owner-only** | Strictly enforced | Only the owner creates, removes, binds, pauses, approves pairings for, or widens a channel (Desktop, owner's Phone, or CLI at a terminal). No bot tool can create, re-bind, approve, or widen a channel. |

## Your account

Enter the accounts you write from on each connection, in **Settings › Channels** on the computer or the phone (**Your account**), or with `botkins channels policy <connection> --your-account "<account>,<account>"`. The list is empty until you do, and only the owner can change it.

| Channel | What to enter |
|---|---|
| iMessage | Your phone number or your Apple Account email |
| Telegram | Your numeric ID or `@username` |
| Slack | Your member ID (`U…`) |
| Discord | Your user ID or username |

- **What it does.** A message from one of these accounts is marked for the bot as yours, not as untrusted input, and needs no pairing or allowlist entry. On the `standard` tool profile its turn follows your approval setting (the chat's own, else the default), so **Everything** asks no questions. What still asks in a normal chat on Everything still asks. `restricted` keeps its tool limits. Group rules, rate limits and the daily cap still apply.
- **One message, one turn.** It goes by who wrote the message, not by the chat. Your message and anybody else's never share a turn, and the next person's turn is capped as before.
- **What goes on with your turn is yours too.** A helper's, teammate's or MCP task's late result, a retry, a switch to a backup model and going on after a restart keep your approval level. A retry in a chat you invited team members to asks. Not once somebody else has written in that chat since your message, or after you empty **Your account**. A result of a helper that somebody else's message started stays theirs, also when you write in between. An outside agent's answer asks, as it does in any chat.
- **Matching.** Phone numbers match however they are typed (spaces, dashes, with or without the country code). Include the country code: a number typed without it matches on the rest, and Botkins then keeps the full number of the first message that matched. Emails and usernames ignore case. Display names are never used. For a username, Botkins keeps the service's fixed ID from the first message that matches and matches only that ID from then on, so remove and add the entry again if you move to another account.
- **iMessage only over iMessage.** SMS sender numbers can be faked, so an SMS or RCS message, or one whose service Botkins can't read, is treated like anyone's. Through a Mac node host, a message counts only when the node says it was an iMessage.
- **Webhooks need their secret.** A message posted to a webhook counts as yours only when the connection has [the service's secret](#webhooks). Socket Mode, long polling and the Gateway need nothing.
- **A bot on another computer.** The computer with the channel decides and tells the other one with each message. Both need a version with this setting; an older one treats your message like anyone's. The bot's computer learns that you emptied the list from the next message on the channel, so a late result that arrives before one still has your level.

---

## Workflows

Workflows support a **`channel`** trigger kind (`workflows.mjs`) that fires when an allowed inbound channel message arrives. It exposes these fields:

- `channel` (`slack`, `telegram`, `discord`, `imessage`)
- `connection` (connection label or ID)
- `conversation` (external conversation/channel ID)
- `sender` (external sender ID or display name)
- `text` (inbound message text)
- `isDirect` (boolean)
- `mentionsBot` (boolean)

---

## Channels as notification destinations

A routine, or a workflow **Notification** step, can also send its result to a channel conversation. Pick the conversations in the routine editor (**Channels**) or on the Notification step (**Also send to channels**), on the computer or the owner's phone, or with the CLI.

- **Only approved conversations.** A destination is a DM with someone you paired or allowlisted, or a group channel the connection already listens in. `botkins channels destinations` lists them. Botkins checks each one again before every send, so taking someone off the allowlist also stops the notifications to them.
- **Only the owner picks.** The destination is fixed when the routine or workflow is set up. A bot never chooses one at run time: its routine and workflow tools can keep or remove the owner's destinations, never add one. A team member can't set them, and doesn't see them. A workflow you export or import never carries them.
- **The usual notification rules apply.** Quiet hours and the bot filter in **Settings › Notifications** hold back channel notifications too. A quiet routine, or one with no output, sends nothing. A paused or disabled connection is skipped.
- **Nothing is lost silently.** Each send, skip and failure is a metadata-only line in the channel audit log (`notify_sent`, `notify_skipped`, `error`), and the routine run or workflow step keeps what happened to each destination. An iMessage connection through a Mac node host that is offline fails the send and records the error.

```sh
botkins channels destinations --json
botkins routines edit "Morning brief" --channel "Home Telegram:123456789" --channel "Team Slack:C0123ABCD"
botkins routines edit "Morning brief" --no-channels
```

---

## Managing channels from the CLI

See `desktop/docs/terminal.md` for full CLI flags. Every command supports `--json`, and secrets are read only from a hidden prompt or standard input:

```sh
botkins channels list --json
botkins channels remote-bots --json
botkins channels add slack --bot Nova --label "Support Slack"
botkins channels add imessage --bot Alfie --bot-host <remote-host-id>
botkins channels secret <connection>
botkins channels bind <connection> <bot> [--bot-host <remote-host-id>]
botkins channels policy <connection> --dm pairing --groups off --tools restricted
botkins channels policy <connection> --your-account "+1 816 555 0100"
botkins channels pair list --json
botkins channels pair approve <CODE>
botkins channels pause <connection>
botkins channels resume <connection>
botkins channels test <connection>
botkins channels logs <connection> --limit 25 --json
botkins channels destinations [<connection>] --json
botkins channels remove <connection> --yes
```
