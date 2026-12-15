import test from "node:test";
import assert from "node:assert/strict";
import { Gate } from "../desktop/providers/botkins/gate.mjs";
import hooks, { lifecycle } from "../desktop/providers/botkins/capabilities/hooks.capability.mjs";
import { PiProvider } from "../desktop/providers/pi/index.mjs";
import { EXTRA_USAGE } from "../desktop/providers/shared/runtime.mjs";
import { PassThrough } from "node:stream";
import { connect } from "../desktop/providers/botkins/ipc.mjs";
import { Subagents } from "../desktop/subagents.mjs";

const events = ["SessionStart", "UserPromptSubmitted", "PreToolUse", "PostToolUse", "PostToolUseFailure", "ErrorOccurred", "AgentStop", "SubagentStart", "SubagentStop", "SessionEnd"];

// Drive the real Pi hook methods and the Botkins capability with the same tool and error
// script as pi-plugin-hooks.test.mjs. Strip only the wall clock from each plugin input.
async function trace(native, reason) {
  const seen = [];
  const handlers = Object.fromEntries(events.map(event => ["on" + event, ({ timestamp, ...input }, context) => {
    assert.ok(timestamp instanceof Date);
    seen.push({ event, input, context });
    if (event === "AgentStop" && !input.stopHookActive) return { decision: "block", reason: "keep going" };
  }]));
  const spec = { sessionId: "chat-1", folder: "/test", tools: [], pluginHooks: { handlers }, handlers: { permission: async () => ({ allow: true }) } };
  const turn = { lease: "one", posted: new Set(), refused: new Set() };
  const provider = new PiProvider({ dataDir: "/test" });
  const session = native ? { spec } : await provider.openSession(spec);
  session.turn = turn;
  const live = {};
  const gate = session.gate = new Gate(session);
  const inbound = new PassThrough(), outbound = new PassThrough();
  const main = connect(inbound, outbound, "main", (method, frame) => {
    assert.equal(frame.lease, "runtime");
    return hooks.host[method]({ ...frame.args, sessionId: frame.id, lease: frame.turn }, session);
  });
  const child = connect(outbound, inbound, "host", () => assert.fail("Unexpected main request"));
  const ctx = { host: (method, args) => child.request(method, { id: spec.sessionId, lease: "runtime", turn: turn.lease, args }) };
  const api = lifecycle(ctx);
  const ext = new Map();
  hooks.extension({ on: (name, handler) => ext.set(name, handler), getAllTools: () => [] }, ctx);
  const prompt = text => native ? api.prompt(text) : session.userPromptSubmitted(text);
  for (const text of ["run bash:ls", "again"]) {
    if (native) await api.start(text); else await session.sessionStart(live, text);
  }
  await prompt("run bash:ls");
  for (const failure of [false, true]) {
    const call = { toolName: "bash", toolCallId: String(failure), input: { command: failure ? "make" : "ls" } };
    if (native) assert.equal(await ext.get("tool_call")(call), undefined);
    else assert.equal(await session.permission(call), true);
    const result = { ...call, isError: failure, text: failure ? "tool broke" : "ran" };
    if (native) await ext.get("tool_result")(result); else await session.postToolUse(result);
  }
  // Subagents._spawn owns these events for both harnesses. Use its identity and hook dispatcher.
  const children = Object.create(Subagents.prototype);
  const identity = children._identity({ id: "kid-a", label: "Research" }, { id: "chat-1" });
  await children._hook(spec, spec.sessionId, "onSubagentStart", identity);
  await children._hook(spec, spec.sessionId, "onSubagentStop", { ...identity, stopReason: "end_turn", stopHookActive: false, response: "kid a" });
  if (native) await api.error("flaky"); else await session.errorOccurred("flaky");
  await prompt(native ? await api.stop() : await session.agentStop(false));
  if (native) await api.stop(); else await session.agentStop(true);
  if (native) await gate.sessionEnd(reason); else { provider.sessionEnded(live, reason); await live.pending; }
  child.close(); main.close();
  return seen;
}

test("Botkins parent and workspace child hook inputs match Pi on release and host exit", async () => {
  for (const reason of ["user_exit", "complete"]) {
    const expected = await trace(false, reason);
    assert.deepEqual(expected.map(row => row.event), ["SessionStart", "UserPromptSubmitted", "PreToolUse", "PostToolUse", "PreToolUse", "PostToolUseFailure", "SubagentStart", "SubagentStop", "ErrorOccurred", "AgentStop", "UserPromptSubmitted", "AgentStop", "SessionEnd"]);
    assert.deepEqual(await trace(true, reason), expected);
  }
});

test("decision failures, error redaction and continuation limit", async () => {
  const fail = () => { throw Error("plugin failed"); };
  let received;
  const session = { turn: { lease: "one" }, spec: { sessionId: "chat", scrubSecrets: ["hidden-value"], handlers: { permission: fail }, pluginHooks: { handlers: {
    onPreToolUse: fail, onUserPromptSubmitted: fail, onErrorOccurred: ({ error }) => { received = error; }, onAgentStop: () => ({ decision: "block" }),
  } } } };
  const gate = session.gate = new Gate(session);
  assert.deepEqual(await gate.prompt("original"), { prompt: "original" });
  assert.equal((await gate.before({ sessionId: "chat", lease: "one", toolName: "bash", toolCallId: "1" })).deny, true);
  assert.equal(await gate.errorOccurred("Out of extra usage: hidden-value"), "Out of extra usage: •••" + EXTRA_USAGE);
  assert.equal(received, "Out of extra usage: •••");
  for (let i = 0; i <= 8; i++) assert.equal(await gate.agentStop(), "Continue.");
  assert.equal(await gate.agentStop(), null);
});
