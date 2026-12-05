# The Botkins harness

The Botkins harness is Botkins' own harness and the default for a new install (`settings.harness = "botkins"`).
An install that already exists keeps the harness it runs; Settings offers Botkins first. It
runs every model and plan on the Pi libraries Botkins ships (`@earendil-works/pi-coding-agent`,
`pi-agent-core`, `pi-ai`, `pi-mcp`). It has full parity with the Pi harness. It is built so a new
Botkins feature that needs harness support is one capability module.

## Processes

```
Botkins process (main)                         Harness host process (one, long-lived, prewarmed)
  Workspace, vault, relay, Link                  every Botkins harness AgentSession
  providers/botkins/index.mjs  ── IPC ──►        providers/botkins/host/main.mjs
    BotkinsHarnessProvider (client)                session runtime, capability modules (agent side),
    host side of capabilities:                     Pi coding tools, pi-mcp clients,
      Gate (approvals, hooks, scrubbing),          Marketplace Pi packages (enabled ones)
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
  find, ls), MCP clients, Marketplace Pi packages, session files.
- **Trust rule:** the host is untrusted. Every request it sends the main process is checked there
  (the call belongs to a live turn of that session, the tool is in that turn's list, the grant is
  single use). The host never receives a secret it does not need for one request.
- **Crash isolation:** a host crash ends the active turns with a recoverable error
  (`BOTKINS_SESSION_LOST` path: the session file is resumed by the restarted host) and never takes
  down the app, the relay or the phone link.

## IPC

`providers/botkins/ipc.mjs`: newline-delimited JSON over the child's stdio (or an IPC channel),
request/response with ids plus one-way events. Typed by a single `PROTOCOL` table so both sides
validate every message. Main → host: `session.open|warm|send|steer|abort|close|release|delete|
switchModel|setMode|compact|inventory|title|sideQuestion`. Host → main: `event` (Botkins session
events), `call` (Botkins tool handler), `gate.before|after|prompt|...`, `dialog` (answer: one of Pi's shapes), `mcp.auth` (answer: `{ authorized }`, never a token),
`plan.set`. Large payloads (images, tool results) are capped and chunked as Pi's RPC is.

## Capability modules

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
`mcp`, `packages` (Marketplace Pi packages), `hooks` (plugin hook lifecycle), `images`,
`usage`, `steering`, `compaction`, `prompt` (system prompt, no `.pi/SYSTEM.md`).

**Dialogs** (`dialogs.capability.mjs`): the host binds the SDK's UI context for every session.
Its select, input, editor, confirm and form become `dialog` requests to main, which runs the shared
dialog core (`providers/dialog-core.mjs`, also used by the Pi harness) against `spec.handlers`:
the same validation, secret and checkbox refusal, detached-editor handling and `spec.nativeDialogs`
check as Pi. A confirm in plan mode is the plan-exit card. Each request is bound to the session
lease and turn. The SDK signal, a steer, Stop, close, disposal and host loss cancel it, and a late
answer never reaches the next turn. A helper, routine, task, panel or restricted turn refuses.

**Marketplace Pi packages** (`packages.capability.mjs`): main passes the reviewed packages that are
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
`test/harness-parity-live.mjs botkins` runs the whole harness against a scripted model. The Pi
dialog fixtures (`test/pi-dialogs.test.mjs`) and plugin hook traces run against both harnesses.
