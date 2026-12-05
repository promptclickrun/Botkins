# Gate handoff for the host worker (from the gate + hooks module)

Each item from the gate + hooks module, and where it is wired now. All are done.

- hooks.capability.mjs exposes host methods: gate.sessionStart, gate.prompt, gate.before, gate.after, gate.agentStop, gate.errorOccurred. Done: the registry routes them (`BotkinsHarnessProvider.receive`).
- Validate the IPC envelope { id, lease, turn, args } against the active runtime and turn, then dispatch { ...args, sessionId: id, lease: turn }. Never take binding fields from args. Done in `receive`: a stale peer, lease or turn is refused, and the binding fields overwrite anything in args.
- Main supplies session.spec.tools (current turn), session.turn.lease, and a trusted session.turn.toolRegistry keyed by registered name: native entries { native, source, path }, MCP entries { server, tool, readOnly, managed }. Missing MCP mappings deny. Done in `session.mjs` (`open`, `send`). Package tools are registered as { package, version, managed: true }, so the gate always asks for them.
- Consume gate.takeCall(...) before dispatching a main-side Botkins tool handler (single use, exact name and approved input). Done in `botkins-tools.capability.mjs` (`dispatch`).
- Remove the old `round >= 8` cutoff in send(); the gate's agentStop allows rounds 0..8 inclusive like Pi. Done in `host/runtime.mjs`.
- Use the display error returned by gate.errorOccurred (scrubbed, with Pi's EXTRA_USAGE guidance when it applies). Done: the IPC reply is a string, and the host's turn throws it (`events.mjs`, `runtime.mjs`).
- Scrub partial-output events in main before delivery. Done in `BotkinsHarnessSession.event`.
- Main calls gate.sessionEnd("user_exit") on release and gate.sessionEnd("complete") on host death. Done in `session.mjs` (`release`) and `index.mjs` (the peer's death handler).

## mcp.auth

The MCP OAuth relay runs in the main process (`mcp.mjs`), so the host never holds a token. `mcp.auth` lets the host ask whether a configured server of the current turn is signed in. The answer is `{ authorized }` and nothing else. A server outside the turn, a changed server record, a sources-only turn or a different address gets `false`.

## Command admission across host loss

A steer offered while the host dies is not admitted, and the restarted host never replays it (`test/botkins-host.test.mjs`). A request from the dead host's peer is refused after the restart.
