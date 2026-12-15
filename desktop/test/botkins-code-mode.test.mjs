import test from "node:test";
import assert from "node:assert/strict";
import { defineTool } from "../desktop/providers/provider.mjs";
import { BotkinsSession } from "../desktop/providers/botkins/default/index.mjs";
import { engineNamer, toModelNames } from "../desktop/harness/botkins-names.mjs";

const bridge = "botkins-0123456789abcdef";
const make = (name, handler, readOnly = true) => defineTool(name, {
  description: "Example lookup",
  parameters: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
  handler, readOnly,
});
function fixture(spec = {}) {
  const session = Object.assign(Object.create(BotkinsSession.prototype), {
    bridgeName: bridge, turn: {}, activeBridgeCalls: new Set(), skills: { tools: [], instructions: "" },
    spec: { handlers: {}, tools: [], ...spec }, model: { model: "gpt-5.5" }, emit() {},
  });
  return session;
}
const execute = session => session.bridgeTools().find(t => t.name === "execute");

test("Code Mode is opt-in for Botkins, unavailable on restricted turns, and follows a warm session's current settings", () => {
  const session = fixture();
  assert.equal(execute(session), undefined);
  assert.doesNotMatch(session.prompt(), /Code Mode/);
  session.spec.codeMode = true;
  assert.ok(execute(session));
  assert.match(session.prompt(), /Code Mode/);
  assert.doesNotMatch(session.prompt(), /botkins_execute/);
  session.spec.sourcesOnly = true;
  assert.equal(execute(session), undefined);
  assert.doesNotMatch(session.prompt(), /Code Mode/);
});

test("Code Mode uses the official interpreter, overlaps verified reads, serializes writes and sends only the selected output", async () => {
  let busy = 0, peak = 0;
  const events = [];
  const tool = (name, readOnly) => make(name, async ({ id }) => {
    events.push("start" + id);
    peak = Math.max(peak, ++busy);
    await new Promise(resolve => setTimeout(resolve, 20));
    --busy;
    events.push("end" + id);
    return { id, data: "large unused result".repeat(1500) };
  }, readOnly);
  const session = fixture({ codeMode: true, tools: [tool("lookup", true), tool("save", false)] });
  const out = await execute(session).handler({ code: `
    const calls = [1,2,3,4,5,6].map(id => tools.botkins_lookup({id}))
    const rows = await Promise.all([...calls, tools.botkins_save({id:7}), tools.botkins_lookup({id:8})])
    return { ids: rows.map(x => x.id), first: search("lookup").items[0].path }
  ` });
  assert.deepEqual(JSON.parse(out), { ids: [1,2,3,4,5,6,7,8], first: "tools.botkins_lookup" });
  assert.equal(peak, 4);
  assert.deepEqual(events.slice(-4), ["start7", "end7", "start8", "end8"]);
  assert.equal(session.activeBridgeCalls.size, 0);
});

test("Code Mode only sees this turn's tools and applies inner hooks, redaction and denials before code sees results", async () => {
  let calls = 0;
  const session = fixture({
    codeMode: true, tools: [make("lookup", () => (++calls, "private_value")), make("denied", () => ++calls)],
    scrubSecrets: () => ["private_value"],
    pluginHooks: { handlers: { onPreToolUse: ({ toolName }) => toolName === "denied" ? { permissionDecision: "deny", permissionDecisionReason: "Blocked by test" } : {} } },
  });
  const run = code => execute(session).handler({ code });
  const result = await run('return [await tools.botkins_lookup({id:1}) === "private_value", typeof fetch, typeof process, search("worktree_remove").items.length, search("botkins_execute").items.filter(t => t.path === "tools.botkins_execute").length]');
  assert.deepEqual(JSON.parse(result), [false, "undefined", "undefined", 0, 0]);
  await assert.rejects(run("await tools.botkins_denied({id:2})"), /Blocked by test/);
  await assert.rejects(run("await tools.botkins_unknown({})"), /unknown|not a function/i);
  assert.equal(calls, 1);
});

test("stopping Code Mode aborts its running call and drops queued work", async () => {
  const started = Promise.withResolvers();
  const calls = [];
  const session = fixture({ codeMode: true, tools: [make("wait", ({id}, {signal}) => {
    calls.push(id);
    started.resolve(signal);
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  }, false)] });
  const running = execute(session).handler({ code: 'return await Promise.all([1,2].map(id => tools.botkins_wait({id})))' });
  const signal = await started.promise;
  const { abortBridgeTools } = await import("../desktop/providers/botkins/default/hooks.mjs");
  abortBridgeTools(session);
  await assert.rejects(running, /Stopped/);
  assert.ok(signal.aborted);
  assert.deepEqual(calls, [1]);
});

test("only Code Mode maps execute to the current bridge across all three tool protocols", () => {
  const name = bridge + "_execute";
  const functionCall = { type: "function_call", name };
  const req = { tools: [{ type: "function", function: { name } }, { name }], input: [functionCall], messages: [{role:"user", content:"execute"}] };
  assert.equal(toModelNames(req, bridge).tools[0].function.name, "botkins_execute");
  const sent = toModelNames(req, bridge, true);
  assert.deepEqual([sent.tools[0].function.name, sent.tools[1].name, sent.input[0].name], ["execute", "execute", "execute"]);
  assert.equal(sent.messages[0].content, "execute");
  const back = engineNamer(bridge, true);
  back.type("application/json");
  back.push(JSON.stringify({ output: [{ type: "function_call", name: "execute" }], content: [{ type: "tool_use", name: "execute" }] }));
  const answer = JSON.parse(back.flush());
  assert.equal(answer.content[0].name, name);
  assert.equal(answer.output[0].name, name);
});
