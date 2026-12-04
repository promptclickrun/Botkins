# Gate handoff for the host worker (from the gate + hooks module)

- hooks.capability.mjs exposes host methods: gate.sessionStart, gate.prompt, gate.before, gate.after, gate.agentStop, gate.errorOccurred.
- Validate the IPC envelope { id, lease, turn, args } against the active runtime and turn, then dispatch { ...args, sessionId: id, lease: turn }. Never take binding fields from args.
- Main must supply session.spec.tools (current turn), session.turn.lease, and a trusted session.turn.toolRegistry keyed by registered name: native entries { native, source, path }, MCP entries { server, tool, readOnly, managed }. Missing MCP mappings deny.
- Consume gate.takeCall(...) before dispatching a main-side Botkins tool handler (single use, exact name and approved input).
- Remove the old `round >= 8` cutoff in send(); the gate's agentStop allows rounds 0..8 inclusive like Pi.
- Use the display error returned by gate.errorOccurred (scrubbed, with Pi's EXTRA_USAGE guidance when it applies).
- Scrub partial-output events in main before delivery.
- Main calls gate.sessionEnd("user_exit") on release and gate.sessionEnd("complete") on host death.
