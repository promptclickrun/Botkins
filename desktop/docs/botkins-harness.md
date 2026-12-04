# The Botkins harness

The Botkins harness runs a bot's turn inside the Botkins process. It is a fifth choice in
Settings › Harness (`settings.harness = "botkins"`), next to Pi, Provider default, Copilot SDK
and OMP. It uses Pi's libraries (`@earendil-works/pi-coding-agent`, `pi-agent-core`, `pi-ai`,
`pi-mcp`), which Botkins already ships, but it starts no Pi process.

## Why

The Pi harness (`desktop/providers/pi`) starts one `pi --mode rpc` process per chat. Botkins
cannot reach inside that process, so it uses side channels:

| What | Pi harness today | Botkins harness |
|---|---|---|
| Botkins tools | MCP over HTTP through the ToolBridge | Direct function calls (`customTools`) |
| Approvals and plugin `preToolUse` | Extension dialog: `ctx.ui.select("botkins:permission …")` | Direct call to `PiSession.permission`-style logic |
| `postToolUse` and secret scrubbing | Extension dialog: `ctx.ui.input("botkins:result …")` | Direct `tool_result` handler |
| Instructions, connections, servers | A 0600 JSON file the extension reads (`BOTKINS_PI_SESSION`) | Passed in memory |
| Tool inventory | Polled every 150 ms through `ctx.ui.setStatus` | Read from the session |
| Start of a turn | Spawn, RPC framing, extension load | `session.prompt()` on a warm `AgentSession` |

Each side channel adds latency, adds code that can break, and is the reason for several parity
issues (#308–#317). The Botkins harness removes them.

## Goals

1. **Plugin-driven, with tool deferral and accurate tool search.** Every capability (Botkins tool
   families, MCP servers, plugins, skills) loads as a plugin. Tools follow the per-bot policy
   (`tool-policy.mjs`: always, on demand, off). Deferred tools are found with `tool_search`.
2. **Fast time to first token.** No process start. `warm()` builds the `AgentSession` when the
   chat opens. The first token is measured on every turn.
3. **High cached input.** The tool list is fixed for a session and canonically ordered. The
   system prompt never changes in a session. Live context arrives as a diff in the user message
   (`tellSession`, as today).
4. **Full parity.** Skills, MCP (stdio, HTTP, SSE, OAuth), plugin hooks, approvals, plan rows,
   steering, compaction, subagents, the "/" menu, images, unattended-run limits.

## Layers and file ownership

Everything lives in `desktop/desktop/providers/botkins/`. Each layer owns its files. A layer
imports another layer only through that layer's exported functions.

| Layer | Files | Owns |
|---|---|---|
| L1 Core | `index.mjs`, `session.mjs`, `events.mjs` | `BotkinsHarnessProvider` and `BotkinsHarnessSession` (the `ModelProvider` / `ProviderSession` contract in `providers/provider.mjs`); the `AgentSession` lifecycle (create, warm, resume, release, idle sweep); session file location; the mapping of Pi agent events to Botkins session events; usage and `firstTokenMs`; steering, abort, compaction, model switch |
| L2 Tools | `tools.mjs`, `deferral.mjs` | Botkins `defineTool` tools → Pi `ToolDefinition`; skills (`skill_read`); `update_plan`; tool policy and the deferral mode for the model's API (`claude-defer` for Anthropic, bridge `tool_search`/`tool_get`/`tool_call` for the rest); a session's tool list frozen and canonically sorted |
| L3 Gate | `gate.mjs`, `mcp.mjs` | Approvals (`handlers.permission`), plugin hooks (`preToolUse`, `postToolUse`, `postToolUseFailure`, `userPromptSubmitted`, `sessionStart`, `agentStop`, `errorOccurred`, subagent hooks), secret scrubbing, image cap; MCP servers through `pi-mcp` including OAuth renewal and direct-proxy grants |
| L4 Surface | `harness/index.mjs`, `runtime.mjs`, `preferences.mjs`, `src/Preferences.tsx`, `mobile/src/features/settings/harnessChoices.ts`, CLI | The `"botkins"` harness choice, routing (`via`), names and words in every surface, `botkins` CLI coverage |

## The contract between layers

```js
// L2: tools.mjs
/** The Pi tool definitions for a session, in a fixed order, and the deferral mode. */
export function sessionTools(spec, { gate, plan, skills }) -> { tools: ToolDefinition[], mode, names: string[] }

// L3: gate.mjs
/** Called before every tool runs. Same answers as PiSession.permission today. */
export class Gate {
  constructor(session) // BotkinsHarnessSession
  async before(call)   // -> true | false | { input } | { deny, reason }
  async after(call)    // -> null | { content, isError }
  async prompt(text)   // userPromptSubmitted -> { block } | { prompt }
}
// L3: mcp.mjs
export async function mcpServers(spec, session) -> { [name]: piMcpConfig }

// L1: session.mjs uses all three to build the AgentSession:
//   createAgentSession({ cwd, agentDir, model, thinkingLevel, customTools, tools, resourceLoader,
//                        sessionManager, settingsManager })
//   and an inline extension that wires tool_call -> gate.before, tool_result -> gate.after,
//   context -> capImages, before_agent_start -> the bot's system prompt.
```

## What stays the same

- The gateway (`harness/gateway.mjs`) answers every model request. Plan sign-ins never reach the
  harness. Claude plan requests go through the unmodified Claude Code program, as on Pi.
- The session prompt record (`session-prompts.mjs`), the live-context diff (`tellSession`), and
  the turn kinds (helper, subagent, routine, task, panel, proactive) are the workspace's. The
  harness follows `spec`.

## Rollout

1. Ship behind the setting, off by default. CLI: `botkins prefs --harness botkins`.
2. Run the offline parity contract (`test/harness-parity-live.mjs botkins`) in CI.
3. Make it the default when it matches or beats Pi on time to first token and cache share for
   every provider, and when the tool search evaluation passes.
