// The bots' hook tools (desktop/hook-tools.mjs): a plain-words request becomes a proposed hook that
// the person sees whole and approves. Nothing runs or is saved without the yes. No real hook runs.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hookTools } from "../desktop/hook-tools.mjs";
import { Hooks } from "../desktop/hooks.mjs";
import { familyForTool } from "../desktop/tool-policy.mjs";

const root = mkdtempSync(join(tmpdir(), "botkins-hook-tools-"));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

function setup(answers = []) {
  const dir = join(root, "ws-" + ++n);
  mkdirSync(dir, { recursive: true });
  const asked = [];
  const ws = {
    dir,
    closing: false,
    state: { bots: [{ id: "b1", name: "Pip" }, { id: "b2", name: "Scout" }], chats: [] },
    notify() {},
    activeSecrets: () => [],
    interactions: { request: async (_chat, _task, request) => { asked.push(request); return { action: answers.shift() ?? "approve" }; } },
  };
  ws.hooks = new Hooks(ws);
  ws.hooks.run = async () => ({ output: JSON.stringify({ additionalContext: "ran" }), code: 0, ms: 3, stderr: "" });
  const chat = { id: "c1", botId: "b1" };
  const task = { run: {}, stopped: false, ended: false };
  ws.active = new Map([["c1", task]]);
  const tools = Object.fromEntries(hookTools(ws, { id: "b1" }, chat, { id: "r1" }, task).map((t) => [t.name, t]));
  return { ws, tools, asked, task };
}
const call = (tool, args) => tool.handler(args, {});

test("every hook tool belongs to the hooks family", () => {
  const { tools } = setup();
  assert.deepEqual(Object.keys(tools).sort(), ["hook_add", "hook_delete", "hook_disable", "hook_list", "hook_runs", "hook_test", "hook_update"]);
  for (const name of Object.keys(tools)) assert.equal(familyForTool(name), "hooks", name);
});

test("hook_add shows the whole command and saves only on a yes, for this bot by default", async () => {
  const { ws, tools, asked } = setup(["deny", "approve"]);
  const args = { name: "Format TS", event: "PostToolUse", command: "npx prettier --write \"$FILE\"\necho done", conditions: { tools: ["edit"], files: ["*.ts"] } };
  assert.equal(await call(tools.hook_add, args), "The person declined.");
  assert.equal(ws.hooks.list().length, 0);
  const saved = JSON.parse(await call(tools.hook_add, args));
  assert.equal(saved.saved.event, "postToolUse");
  assert.deepEqual(saved.saved.bots, ["b1"]);
  assert.match(asked[1].detail, /npx prettier --write "\$FILE"\necho done/);
  assert.match(asked[1].detail, /only tools edit; files \*\.ts/);
  assert.equal(asked[1].review, true);
});

test("hook_update asks for what widens or switches off a hook, not for a rename", async () => {
  const { ws, tools, asked } = setup(["deny", "approve", "approve"]);
  const hook = ws.hooks.create({ name: "A", event: "agentStop", command: "true", bots: ["b1"] });
  await call(tools.hook_update, { id: hook.id, name: "B" });
  assert.equal(asked.length, 0);
  // A bot can't switch off a guard on itself without the person.
  assert.equal(await call(tools.hook_disable, { id: hook.id }), "The person declined.");
  assert.equal(ws.hooks.list()[0].enabled, true);
  await call(tools.hook_disable, { id: hook.id });
  assert.equal(ws.hooks.list()[0].enabled, false);
  await call(tools.hook_update, { id: hook.id, bots: "all", enabled: true });
  assert.equal(asked.length, 3);
  assert.match(asked[2].detail, /All bots, including bots added later/);
  const [row] = ws.hooks.list();
  assert.equal(row.name, "B");
  assert.equal(row.bots, "all");
  assert.equal(row.enabled, true);
});

test("hook_test asks first and reports the outcome; hook_delete asks first", async () => {
  const { ws, tools, asked } = setup(["approve", "deny"]);
  const hook = ws.hooks.create({ name: "A", event: "userPromptSubmitted", command: "true" });
  const tested = JSON.parse(await call(tools.hook_test, { id: hook.id }));
  assert.equal(tested.outcome, "ok");
  assert.deepEqual(tested.result, { additionalContext: "ran" });
  assert.equal(await call(tools.hook_delete, { id: hook.id }), "The person declined.");
  assert.equal(ws.hooks.list().length, 1);
  assert.equal(asked.length, 2);
  assert.equal(JSON.parse(await call(tools.hook_runs, { id: hook.id })).runs[0].trigger, "test");
});

test("no hook tools in a turn nobody watches", () => {
  const ws = { state: { bots: [] } };
  for (const run of [{ scheduleId: "s" }, { taskId: "t" }, { panelId: "p" }, { reaction: true }, { workflowRunId: "w" }]) {
    assert.deepEqual(hookTools(ws, { id: "b1" }, { id: "c" }, run, {}), []);
  }
  assert.deepEqual(hookTools(ws, { id: "b1" }, { id: "c" }, {}, { unattended: true }), []);
});
