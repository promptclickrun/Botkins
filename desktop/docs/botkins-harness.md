# Botkins harness

Every bot runs on the **Botkins harness**, on the Next engine. Since 0.18.3 the
host is written in Rust (`rust/crates/bk-next`, see the [host guide](../../rust/README.md)), and there
is no other harness or engine to choose.

## How the current host finishes a turn

A correction changes which work the native engine can start. It checks again when the
person answers an approval and before it starts a pending call. A call already in flight
can still finish. If a write might have succeeded, check the result before trying again.

A wait can separate an answer from a later note. When work finishes, the host keeps
the parts in order. It leaves progress in the work view. The chat can show live text
while the host works out which parts belong to the answer. The terminal command,
task handoff and pipeline stage can then use the complete reply. See
[the Link contract](../../mobile/docs/link-contract.md#answer-parts).

The [task outcome tests](../../rust/tests/task-outcomes/README.md) check delivery, access,
tool results and effect counts on disposable workspaces. The optional experiments run
only in the selected host process. They add no provider or mode to the app.

## Historical reference

The rest of this page describes the harnesses of the JavaScript host, which is frozen and is in no
package after 0.18.2. It stays as the reference that the Rust host is compared with. **Botkins
legacy** and **Pi** below are part of that host only.

## Identify a turn

The system prompt names the executing harness, model and transport separately for chats,
routines, tasks and subagents. For example, the Claude SDK can carry a model request while
the Botkins harness runs the tools. The prompt uses the connection ID, not the model name.
Usage records the engine that actually ran. Old rows with only the provider ID remain grouped
under Botkins because they do not say which engine ran.

Both engines follow the requested output format. Chat formatting guidance applies to replies
on desktop and mobile, not to text in project files. For coding work the prompt asks the bot
to check the outcome and report verification gaps that affect the result.

For GPT-6.3 Astra, Botkins omits Pro reasoning and Ultrafast on ChatGPT and OpenAI's API.
The selected reasoning effort and supported Fast mode still apply. An inherited Ultrafast
preference stays available for other models. Custom OpenAI-compatible endpoints keep their
own request options.

### Steering an active chat

The default engine accepts a correction into the session inbox before Botkins interrupts
generation. The gateway tracks the owning stream, including the wait for its first token.
Once a tool call starts, an approval is pending or the stream has changed, Botkins leaves
that step alone. A declined interrupt leaves the correction in the inbox for the next step.
Stop still cancels undelivered corrections.

A running shell command doesn't hold a correction. Botkins asks the engine to move it to the
background (`POST /api/session/<id>/background`). The command keeps running, the model reads the
correction at once, and the result arrives later in the same turn. The engine gives the same
empty answer when the command isn't registered yet, so Botkins asks again until the command has
moved or the correction is read. A command that starts while a correction waits, for example
after its approval, moves too. Other tools and open approvals aren't touched.

The engine's interrupt doesn't reach a moved command, and the end of that command wakes the
session. So Stop ends the command first, waits for its receipt, and then interrupts.

Accepted steering releases inline teammate and subagent waits when the chat supports late
results. If it arrives during helper selection, the call skips the wait after setup. Helpers
keep working and report back once. Later calls wait normally. A queued message does not release waits.
From `desktop/`, run `node test/botkins-live.mjs` with the pinned engine to measure time
from steering to the next corrected model request.

### A turn that waits for its own command

A command can outlive the reply that started it. When the reply ends and such a command still
runs, the harness keeps the turn open if a result is owed:

- a foreground command moved to the background when its time ran out or a correction arrived;
- the plan has open steps;
- the reply is empty or `[SILENT]`, or it names the next step;
- the reply says it is waiting for the command ("Waiting on the full suite", "The tests are
  still running", "I'll report once it finishes").

The turn then ends with the reply to the command's result, so a board task reaches Review with
that reply. There is no time limit. Stop ends the wait. A question to the person ends the turn.

The last rule reads words on purpose. The engine knows only that a command is running, and a test
suite and a dev server look the same to it. Holding every task with a running command would never
end for a server the person wanted left on. So the reply must name work that ends, such as tests,
a build or an install. A server, a helper or a person doesn't count. Three rules read the running
commands too:

- *Watchers.* Tests in watch mode don't count, and nothing counts while every running command
  watches files (`--watch`, `test:watch`, `cargo watch`, `tsc -w`, `nodemon`). A suite that runs
  beside a watcher still holds the turn until the suite is answered.
- *Remote work.* CI, a pull request or a deployment counts only while a running command follows it:
  `gh`, `glab`, `ssh`, or `curl` to an `https:` address. `gh pr checks --watch` ends by itself, so
  it is not a watcher.
- *Checks.* "The checks" are a pull request's, unless the reply calls them local or a running
  command is a check, a lint or a typecheck. "The CI checks" are always remote.

Every host must decide the same way. `awaitsCommand` in `keep-moving.mjs` holds the words, and
`contracts/command-wait-v1.json` holds golden cases for it. The wait applies to the default engine.

### Coding turn performance

Both engines can run independent tool calls from one model response concurrently. Within a
deferred `tool_call` batch, Botkins runs up to four adjacent verified reads at once. Writes,
unclassified tools and nested dispatchers run alone, in order. Every call checks the current
permissions when it starts. Results keep their original order even if a later call finishes first.

Tool listing reads the bot and applicable Space and routine policies once per synchronous pass.
The workspace commits recovery input before each send and the provider's message ID on arrival
using the active SQLite turn checkpoint. A pending wider save still includes the whole workspace.
Both engines show ordinary reply text immediately and hold a possible partial secret across chunks.

From `desktop/`, run `node test/coding-turn-bench.mjs` to measure local overhead with synthetic
data. It reports median tool setup time with 100 overrides, elapsed time and peak concurrency
for eight 40 ms reads, the first visible chunk with a long token, and median time for the pair of
recovery saves with 5,000 completed runs. Run `node test/botkins-live.mjs` for the pinned
engine and real gateway with a local model stub. Neither measurement includes model inference time.

In an interactive chat, `subagent_run` starts one or more workers in the background by default.
Continue independent work and end the turn when only the workers remain. Botkins wakes the
parent with each uncollected result. Use `async: false` if the calling turn needs the answer
inline. See [child work and delivery](../../docs/tool-reliability.md) for one-shot and automated turns.

### Code Mode

Turn on **Code Mode** under Settings › Advanced › Tools and context on the computer or the phone.
It works with the default Botkins harness. The terminal command is
`botkins preferences set codeMode on`. The setting defaults to off and applies on the next
turn. Changing it once changes the tool list and starts a new cache prefix. Chat history stays.

The optional `execute` tool runs a short JavaScript program with `@opencode/codemode` in a
worker. It can call the current turn's Botkins tools, combine their results and return only
the data the model needs. For example, in a chat with the wiki tools, a single model call
can ask for the number of matching pages or combine several searches. Use `search("wiki")`
in the program to see exact names and arguments. Each nested call goes through its normal
handler, plugin hooks, permissions and secret filtering. Up to four verified reads can run
together. Other calls run one at a time. Stop cancels the program and its pending calls.

Each program has up to 32 calls including searches and 16 KiB of output. The worker has no
direct network, file, shell or engine administration tools. File and shell calls stay in the
regular tool list. Restricted sources-only turns, Botkins legacy and other harnesses never gain this tool.

### Botkins harness internals
  - *Install.* The pinned release (`default/install.mjs` `ENGINE`, with each archive's SHA-256) is used from
    `botkins-harness/default/bin/<version>` first, then from PATH only when it is exactly that version,
    else downloaded there and checked. Any other version, prerelease or custom build is refused; PATH
    is never a silent fallback. A download that sends nothing for a minute, or takes over ten, is
    stopped; while it runs, the waiting turn's status says the engine is being installed.
  - *Isolation.* HOME and XDG_CONFIG/DATA/STATE/CACHE_HOME point at `botkins-harness/default/engine/`, every
    `OPENCODE_*` and model key of the parent is dropped, and project config and Claude Code files are
    off (`default/config.mjs` `engineEnv`). The person's `~/.config/opencode`, `~/.local/share/opencode`,
    `~/.opencode`, a project `opencode.json` or `.opencode/`, AGENTS.md and CLAUDE.md never load.
    Only the server runs this way: each session's shell commands get the person's own home, XDG
    folders, PATH and locale (`shellEnv`, set with the engine's session environment call), so git
    and gh read the person's settings. Both the shell and the engine get only the same environment
    allowlist: no key or token from the app's environment reaches either.
  - *Prompt.* Both engines assemble Botkins' instructions from the bot, model, tool names,
    skills, memory and the project's own guidance. Botkins legacy restores this text at the Pi
    provider hook. Botkins runs one hidden agent with a placeholder. Botkins adds the clock to
    each new turn, outside the reusable system prompt. Owner chats use the sending device's
    time zone, then the home zone, then the host zone. Shared chats receive UTC.
  - *Gateway check.* The Botkins gateway checks the engine session ID and the connection on
    `/botkins/c/<name>`. The registered session supplies the prompt. The gateway removes SDK
    instructions and all system and developer messages before installing that prompt.
    Compaction uses a separate Botkins summary prompt. The pinned engine's standalone
    date-change frames are also removed from Chat Completions and Messages. Human messages
    and tool results stay in order. The legacy route without a session still requires a
    recognized prompt. The engine's title and summary helpers are disabled.
  - *Prompt caching.* Botkins keeps tools in a stable order, with full descriptions in the
    schemas and a short name index in the prompt. The trailing Anthropic tool cache mark
    stays at the end when the gateway filters tools. A verified session ID keeps ChatGPT,
    Copilot Responses and the OpenCode relay on the same cache key across tool rounds.
    The longer-cache preference still applies only to routes that support it.
  - *Reach.* The session's rules deny the engine's own code runner, skills, web search, web fetch,
    browser, subagents and `opencode_*` tools (`ENGINE_DENIED`), and the gateway drops them too.
    Botkins' tools (its own web tools included), `update_plan` and `subagent_run` come through the
    bridge. GPT models get the engine's `patch` tool in place of `edit` and `write`, and their prompt
    names it (`fileTools`).
  - *Stable tool names.* The bridge's name is per session, which would make every new chat's request
    start differently and miss the model's prompt cache. The gateway looks up the bridge by session ID, sends
    the model `botkins_<tool>` (or `execute` when Code Mode is enabled) and
    renames tool names in the answer back for the engine (harness/botkins-names.mjs). The rewrite reads
    the protocol: whole stream events however the network splits them, a chat tool name split over
    several deltas joined and renamed in its first delta, and whole JSON answers.
  - *Hooks and secrets.* Botkins' bridge tools run through the plugin pre/post-tool hooks and secret
    scrubbing (default/hooks.mjs, the Gate's logic). The engine's own tools and MCP tools get the same:
    with a pre-tool hook, every one of them (read, grep, glob, list, shell, file changes, question,
    MCP) asks first, and the hook decides with the call's real arguments, approve-all included. A
    hook that changes a call's arguments gets the call refused, with the changed arguments for the
    model to call again, since the engine can only run a call as the model wrote it. Their results
    pass the gateway, which runs the session's result filter (harness/botkins-results.mjs: secret
    scrubbing and post-tool hooks) on every tool result before the model sees it; a request with
    tool results and no session filter is refused. For MCP sign-ins, the local relay adds a current token on each request.
  - *Auth.* The engine's providers are Botkins' gateway connections (`engineProviders`), holding only
    the run's gateway secret, in a 0600 config that is removed when the engine stops. A connection
    whose API the engine can't speak is left out. The gateway keeps per-chat routes in its session registry, including Claude's
    `/s/<chat>` and the chosen speed tier.
  - *Claude plan skills.* Botkins handles `/skill args` through `skill_read`. When the last block of a
    user turn starts with a slash command, `harness/claude.mjs` marks the SDK frame `client_composed`.
    This keeps Claude Code from reporting a missing command on both new and replayed turns.
  - *Keep chats warm.* Settings › Advanced › Tools and context offers this, independently of Code Mode.
    Both default to off. When enabled, the engine's native warmer sends a temporary request every
    five minutes for up to an hour after the last ordinary model request. A new request resets the
    hour. A keep-alive doesn't. That's up to 11 extra provider requests per idle chat. They use
    tokens, count toward rate limits and can cost money. A five-minute cache can expire before a
    request arrives. The engine stops early when a provider reports more cache writes than reads.
    The gateway limits requests to successful interactive chats, reuses their cached prefix and
    blocks queued requests when warming is switched off. No tools run and no reply enters chat
    history. The separate retention setting requests a longer cache lifetime without extra calls.
  - *Warm pool and release.* Non-temporary sessions stay warm behind an idle TTL (15m locally,
    1h for chats opted into provider warming) and pool cap
    (8, LRU) on normal `close()`, keeping their bridge and agent prompt ready so
    unchanged follow-up turns perform 0 config writes, 0 agent polls, and 0 redundant MCP/bridge PUTs
    while refreshing per-turn handlers and syncing any changed inputs. `close({ discard: true })`,
    `temporary` sessions, `releaseSession`/`releaseSessions`, `deleteSession`, idle/cap eviction, and
    `stop()` release the bridge, registered session and result/timing filters.
    `stop()` also removes the generated config file. Ephemeral `sourcesOnly`
    turns reuse the server's single empty isolated directory instead of registering unique check dirs.
    `BotkinsSession` and `/botkins` gateway routes emit first-request `turn.timing` spans (`host`,
    `session`, `request`, `response`) into `turn-timing-*.jsonl`.
  - *MCP servers connect at once.* A server the engine runs (one Botkins' own MCP client doesn't:
    Tool loading on Always, or a server not ready when the session began) is added switched off,
    which waits for nothing, and then every new one connects with a call of its own
    (`OpenCodeProvider.putMcp` and `connectMcp`, `connectsApart`). Added the engine's usual way,
    each waited for the one before it, and a server that never answers held the turn for the
    engine's 30 seconds. The bridge is waited for; another server gets 10 seconds (`MCP_WAIT_MS`),
    then the turn starts and that server goes on connecting. A turn that waits says "Connecting
    tools…". The servers are kept per folder, so a bot's chats share them.
  - *Warm at launch.* `Workspace.warmUp` starts the engine, then `warmRecent` opens the chat
    written in last of each of the four bots used last (`warmsAhead`): their servers are connected
    and their sessions parked before the person writes.
  - *Compaction.* `compaction.triggerPercent` becomes the engine's `compaction.buffer` (the share of
    the window kept free). The JavaScript host doesn't map `keepPercent`. The engine has one `keep` for
    all its chats and cuts each kept result to 1,250 characters, so the host in Rust sets that to 0 and
    writes the kept part itself (`rust/crates/bk-next/src/kept.rs`): as a request passes the gateway, the
    checkpoint gets the chat's newest messages from the engine, results whole, up to `keepPercent` of what
    its own model takes in one prompt. The person's latest message and the newest piece
    always stay, with results cut to fit. How much that was is kept with the chat, so every later request
    starts with the same text. After a rest, the summary goes to the engine's `/compact`, and the same
    session goes on. A model's prompt limit, where it is less than the window, is the engine's
    `limit.input`.
  - *Tool search.* Claude models use the bridge's tool_search, not the gateway's in-request deferral,
    because the engine names Botkins' tools with the bridge prefix.
  - *Nothing but compaction takes tool results out.* The host in Rust sends every result until the chat
    is compacted as Settings say (`autoCompactPercent`, `compactKeepPercent`, `compactOnResumeMinutes`).
    What the next point says of clearing tool output is the JavaScript host and Botkins up to 0.18.4. A
    chat with stubs from then gets its results back, all at once, when the whole request stays below the
    set point and fits the window. Older images are still left out.
  - *What a chat's requests were changed by is kept with the chat.* The gateway clears stale tool
    output in batches, leaves old images out and adds the model meter's lines (harness/
    botkins-context.mjs, `BotkinsSession.filterResult`). The engine keeps none of that, so each chat's is
    written to `botkins-harness/default/contexts/<bridge>.json` (0600): the results cleared and their
    stubs, the images left out, each meter line by its tool call, and when the chat last reached the
    model. A session object let go while idle, or a restart of Botkins, then sends the conversation
    byte for byte as it was last sent: what was cleared stays cleared (the chat doesn't grow back),
    the model's cache of it holds, and a pause that spans the restart still counts as a cold cache.
    A batch or a left-out image is written at once, a meter line within ten seconds, the time of
    the last request within half a minute and on stop (whole files, never flushed to the disk: a
    lost file costs one request's cache). A one-off session writes nothing, a deleted
    chat's file goes with it, and a file not written for 30 days is removed at the next start.
    The Botkins legacy harness keeps its cleared results in the session's own file (Pi's `context_edit`).
    A session object made anew for its chat (the pool lets an idle one go after fifteen minutes)
    takes its past from that file too: when it last ran and how many results came after its last
    batch (`sweepHistory`, capabilities/compaction.capability.mjs), so a long pause still counts as
    a cold cache and no second batch is cleared at once. Its meter lines are kept beside the file,
    in `<session file>.meter.json` (capabilities/meter.capability.mjs).
  - `node test/botkins-live.mjs` runs one real turn on the pinned engine against a stand-in model.
  - `node test/botkins-warming-live.mjs` checks the opt-in schedule with the pinned engine and a
    local model. It scales five minutes to one second and verifies the cutoff, history and opt-out.
  - `node test/botkins-cache-audit-live.mjs` is the prompt-cache audit: the whole app against a
    stand-in model, through tool calls, saved memory, meter lines, a batch of cleared tool output,
    a restart and a second chat. For every request it prints how much of the request before it is
    repeated byte for byte at its start (what a provider's cache can serve), where two requests
    first differ, and how much of a request is tool definitions and instructions. It fails when a
    request other than the one clearing batch repeats less than all of the one before it.
    `--legacy` runs the same chat on Botkins legacy. `--code-mode` exercises scripted lookups on Botkins.
    The audit checks prefix reuse, including a time zone change. The provider decides the actual
    cache hits. Run it after any change to what a
    session is told, to its tools, or to the gateway's `/botkins` routes.
  - `node test/cache-turns-live.mjs botkins:copilot:claude-haiku-5.5` asks a real provider: two turns
    of one chat on this computer's sign-in, printing what the provider read from its cache beside
    what it could have read. Measured 2026-12-09: Claude (Copilot's, and a Claude plan) serves
    99.8% of a follow-up turn on both engines; Copilot's Gemini caches by itself and best-effort
    (byte-identical requests were served between 0% and 88%), which no request can change.

## Botkins legacy processes

```
Botkins process (main)                         Harness host process (one, long-lived, prewarmed)
  Workspace, vault, relay, Link                  each Botkins legacy AgentSession
  providers/botkins/index.mjs  ── IPC ──►        providers/botkins/legacy/main.mjs
    BotkinsHarnessProvider (client)                session runtime, capability modules (agent side),
    host side of capabilities:                     Pi coding tools, pi-mcp clients,
      Gate (approvals, hooks, scrubbing),          installed Pi packages (enabled ones)
      Botkins tool handlers, dialogs, plan,
      MCP OAuth tokens, secrets
```

- **One host process for all chats**, started at launch and kept warm (`warm()`), restarted when
  it dies. Never one process per chat. Spawned like the bundled Pi (`electronNodeExecutable`,
  `ELECTRON_RUN_AS_NODE`, cleared before user code runs), with a sanitized environment
  (`cliEnv`: no `BOTKINS_KEY_FILE` / `BOTKINS_KEY_SOURCE`, no vault, no relay credentials).
- **What stays in the main process:** the vault, plan sign-ins (the gateway), MCP OAuth tokens,
  plugin hook handlers, approvals, Botkins tool handlers, secret scrubbing lists, workspace state.
- **What runs in the host:** the Pi agent loop, Pi's coding tools (read, bash, edit, write, grep,
  find, ls), MCP clients, installed Pi packages, session files.
- **Trust rule:** the host is untrusted. Every request it sends the main process is checked there
  (the call belongs to a live turn of that session, the tool is in that turn's list, the grant is
  single use). The host never receives a secret it does not need for one request.
- **Crash isolation:** a host crash ends the active turns with a recoverable error
  (`BOTKINS_SESSION_LOST` path: the session file is resumed by the restarted host) and never takes
  down the app, the relay or the phone link.

## Botkins legacy IPC

`providers/botkins/ipc.mjs`: newline-delimited JSON over the child's stdio (or an IPC channel),
request/response with ids plus one-way events. Typed by a single `PROTOCOL` table so both sides
validate every message. Main → host: `session.open|warm|send|steer|abort|close|release|delete|
switchModel|setMode|compact|inventory|title|sideQuestion`. Host → main: `event` (Botkins session
events), `call` (Botkins tool handler), `gate.before|after|prompt|...`, `dialog` (answer: one of Pi's shapes), `mcp.auth` (answer: `{ authorized }`, never a token),
`plan.set`. Large payloads (images, tool results) are capped and chunked as Pi's RPC is.

## Botkins legacy capability modules

`providers/botkins/capabilities/*.capability.mjs`. Only files shipped in that folder load, in a
fixed order (`capabilities/index.mjs` lists them; nothing is discovered from a project, skill or
package). Each exports one declaration:

```js
export default defineCapability({
  id: "plan",
  applies: (turn) => !turn.temporary && !turn.sourcesOnly,   // can narrow, never widen access
  // Agent side (runs in the host):
  tools: (ctx) => [...],              // Pi tool definitions; their execute calls ctx.host(...)
  extension: (pi, ctx) => {},         // Pi extension hooks (context, before_agent_start, ...)
  events: { "tool_execution_end": (event, ctx) => [...botkinsEvents] },
  inventory: (ctx) => [...],          // "/" menu entries
  // Host side (runs in the main process):
  host: { "plan.set": async (args, session) => {...} },
});
```

The registry (`capabilities/index.mjs`) rejects duplicate ids, tool names, event owners and host
methods at startup. Approval, scrubbing, cancellation and ownership checks wrap every
contribution and cannot be skipped by a module.

Shipped modules: `core-tools` (Pi coding tools), `botkins-tools` (Botkins tools as direct host
calls, deferral), `skills`, `plan`, `dialogs` (select/input/editor/confirm/form/plan exit),
`mcp`, `packages` (installed Pi packages), `hooks` (plugin hook lifecycle), `images`,
`usage`, `steering`, `compaction`, `prompt` (system prompt, no `.pi/SYSTEM.md`).

**Dialogs** (`dialogs.capability.mjs`): the host binds the SDK's UI context for every session.
Its select, input, editor, confirm and form become `dialog` requests to main, which runs the shared
dialog core (`providers/dialog-core.mjs`, also used by the Pi harness) against `spec.handlers`:
the same validation, secret and checkbox refusal, detached-editor handling and `spec.nativeDialogs`
check as Pi. A confirm in plan mode is the plan-exit card. Each request is bound to the session
lease and turn. The SDK signal, a steer, Stop, close, disposal and host loss cancel it, and a late
answer never reaches the next turn. A helper, routine, task, panel or restricted turn refuses.

**installed Pi packages** (`packages.capability.mjs`): main passes the reviewed packages that are
switched on (`PiPackages.active()`: name, version and folder) in the session spec, so they are part
of the warm key. The host loads each folder as Pi's `-e` does. Their code runs only in the host. A
sources-only or restricted turn gets none. The "/" menu lists only the commands, prompt templates
and skills that really loaded, and only those expand when typed (`resolvePrompt`, as on Pi).
Package tools have no trusted approval metadata, so the gate always asks for them.

**Adding a feature:** a new tool family, event, hook, dialog kind or "/" entry is one new
`*.capability.mjs` file plus its test. A new phone interaction, Link method or CLI command still
needs its client and coverage entry, as it does on every harness.

## Contract tests

`test/botkins-capabilities.test.mjs` runs each module against a fake host and a fake main side.
`test/harness-parity-live.mjs botkins` runs Botkins legacy against a scripted model. The Pi
dialog fixtures (`test/pi-dialogs.test.mjs`) and plugin hook traces run against both harnesses.
