# Tool reliability: long calls, child work and tool names

This page records why Botkins tool calls failed at about five minutes, what each harness now gets, and the rules any harness (the Botkins harness included) has to keep.

## What failed

In one Pi chat on 2026-12-04, `ask_teammate`, `subagent_run`, `subagent_wait` and `ask_person` failed with `fetch failed` at about 300 s. Two other calls failed with `MCP request aborted` at 31 s and 291 s. A search result also showed `mcp__botkins__mcp__botkins__ask_person`, and the model copied that name.

## Root causes

1. **The 300 s cliff.** The ToolBridge (`desktop/desktop/providers/toolbridge.mjs`) answered `tools/call` with one JSON body, sent only when the handler finished. Pi and the other MCP clients use Node's `fetch` (undici). Its default `headersTimeout` and `bodyTimeout` are 300 s. A server that sends nothing for 310 s gives `fetch failed` at 300.8 s with cause `UND_ERR_HEADERS_TIMEOUT`.
2. **`MCP request aborted` is a steer, not a timeout.** Both aborted calls ended within 20 ms of a new message from the person (21:52:09.664 and 23:49:35.242). On Pi a new message aborts the running operation so it can be steered in (`runSteerablePi`). Pi's MCP client then rejects the open call with `McpAbortError`. Botkins never saw a failure, and the child kept running. Its result had no way back to the chat.
3. **Child work was owned by the wait.** When the turn ended, `Subagents.endRun` aborted every running child, and a stopped turn stopped its teammates. A wait that ran out had nothing to return except a failure.
4. **Double prefix.** On the Claude plan, Pi sends tools already named `mcp__botkins__<tool>`. The Claude gateway added Claude Code's own `mcp__botkins__` again, so search results and references showed `mcp__botkins__mcp__botkins__<tool>`.

## What changed

- **Transport.** A `tools/call` now starts its response at once. A client that accepts `text/event-stream` gets SSE with a `notifications/progress` event (or an SSE comment when it gave no progress token) every 15 s, then the result as one event. A client that accepts only JSON gets `application/json` kept alive with whitespace, which JSON parsers ignore. Batches keep plain JSON.
- **Client limits.** Pi gets 900 s for the bridge (seconds), Claude Code `MCP_TOOL_TIMEOUT=900000`, Codex `tool_timeout_sec = 900`, OpenCode `timeout.execution = 900000`. The Copilot runtime calls Botkins tools in process, with no transport.
- **Child work outlives the turn** (`desktop/desktop/child-work.mjs`). A subagent or teammate ask is recorded on its chat with its fork, run and authority. Only `subagent_stop`, Stop on the helper in Activity, deleting the chat or closing the app stops it. Stopping the parent turn does not.
- **Background workers.** In interactive chats, `subagent_run` returns IDs immediately for one worker or a batch. The parent can finish independent work and end its turn. An uncollected result wakes the same bot in the same chat, even in a group or project. An open checklist does not restart the turn while the worker is outstanding.
- **Inline results.** Set `async: false` to collect results in the launching call. This is still the default for one-shot requests and turns whose reply settles a task, routine, workflow, goal or first project thread report. Inline calls, `subagent_wait` and `ask_teammate` wait up to four minutes (`ChildWork.waitMs`). One-shot host requests must collect results before replying because their workers stop when the request ends.
- **Late results.** A result the model has not received (the call ended, the turn ended or Pi aborted the call) stays on the chat until delivered. It is delivered as a new hidden bot turn, like a reaction turn, after any queued messages and never steered into a running turn. The prompt labels it subagent or teammate result data, not instructions. `[SILENT]` leaves nothing. The turn keeps the task, routine or panel identity of the turn that started the work, so unattended limits still apply. Pending results are saved with the chat and survive a restart. Work that was running when Botkins closed is reported as interrupted.
- **Received means received.** A result counts as delivered only when its HTTP response finished (`tool-delivery.mjs`). An aborted or destroyed response leaves it for the chat.
- **Repeated asks.** The same `ask_teammate` (teammate, message, constraints, expecting) in one reply returns the first ask's pending status, answer or failure. It does not spend another ask.
- **Names.** The Claude gateway removes Pi's prefix before adding its own, so the model sees `mcp__botkins__<tool>` once. A name the model writes back is mapped to the offered tool whether it is Claude Code's name, Pi's name, the bare name or a doubled prefix. `tool_call` and `tool_get` accept `mcp__botkins__x`, `mcp__botkins_x` and `botkins-x` for an offered `x`, with the same policy checks. The prompt says to call a tool by the exact name the tool list shows.
- **Arguments.** `subagent_wait` takes `id` or `ids` (a string or a list) and `timeoutMs` or `timeoutSeconds`. `subagent_status` takes `id` or `ids`. Any other field is refused with a message that names the accepted fields.
- **Limits kept.** Helpers and subagents still get no `subagent_*` or `ask_teammate` tools. Panel turns get no subagents.

## Rules for any harness

- A healthy tool request must survive 320 s of quiet. Do not inherit HTTP or SDK inactivity deadlines. A caller may stop waiting without cancelling the work. Approvals have no automatic deadline.
- Botkins tool keys are bare inside the workspace. Keep a reversible mapping to the names the model sees. Search results, references, prompt examples and dispatch must agree. Apply a transport namespace once. A short name must not bypass a disabled tool or a turn restriction.
- Start a child once, record its chat, fork, parent run and authority, then return its id or wait briefly. An expired wait is a pending result. Never abort a child because the turn or the connection closed.
- Use workspace child delivery for late results. Do not build a harness-specific queue.

## Tests

- `test/toolbridge.test.mjs`: the shrunk cliff without keep-alives, Pi's real MCP client and the official MCP SDK client across several idle windows, the JSON-only fallback, and "received" only for a finished response.
- `test/subagents.test.mjs`, `test/teamwork.test.mjs`: children outlive the parent, delivery behind a busy chat, restart delivery with unattended limits, bounded waits, argument variants, repeated asks.
- `test/harness-claude-relay.test.mjs`, `test/tool-defer.test.mjs`: one prefix, every written name maps back, prefixed names through `tool_call`.
- `test/providers-pi.test.mjs`: Pi bridge limits.
- A real-clock run: a 320 s tool through Pi's MCP client with Node's default `fetch` returned over SSE (21 progress events) and over plain JSON.
