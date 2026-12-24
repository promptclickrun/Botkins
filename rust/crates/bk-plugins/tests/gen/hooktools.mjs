// The bots' hook tools (hook-tools.mjs): their words, when they are offered, and what each does with a person's yes or no.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expandDeep, flat, mod, write } from "./lib.mjs";

const ht = await mod("hook-tools.mjs");
const hk = await mod("hooks.mjs");

const stubWs = (dir) => ({ dir, closing: false, state: { bots: [{ id: "b1", name: "Pip" }, { id: "b2", name: "Sc\u202eout" }], chats: [] }, notify() {}, activeSecrets: () => [], active: new Map() });
const probe = [];
for (const [name, chat, run, task] of [
  ["all clear", {}, {}, {}], ["no task", {}, {}, undefined], ["no run", {}, undefined, {}], ["helper chat", { helper: true }, {}, {}], ["scheduled", {}, { scheduleId: 0 }, {}], ["scheduleId null", {}, { scheduleId: null }, {}], ["scheduleId undefined", {}, { scheduleId: undefined }, {}], ["panel", {}, { panelId: "p" }, {}], ["task id", {}, { taskId: "t" }, {}],
  ["reaction", {}, { reaction: { id: 1 } }, {}], ["workflow", {}, { workflowRunId: "w" }, {}], ["proactive", {}, { recovery: { proactiveCheck: true } }, {}], ["recovery only", {}, { recovery: {} }, {}], ["unattended", {}, {}, { unattended: true }], ["helper false", { helper: false }, { panelId: "" }, { unattended: false }],
]) {
  const dir = join("/tmp/bk-plugins-golden-hooktools", "gate");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const ws = stubWs(dir);
  ws.hooks = new hk.Hooks(ws);
  probe.push({ name, chat, run: run ?? { undef: true }, task: task ?? { undef: true }, offered: ht.hookTools(ws, { id: "b1" }, chat, run, task).length > 0 });
}

const ws0 = stubWs("/tmp/bk-plugins-golden-hooktools/specs");
mkdirSync(ws0.dir, { recursive: true });
ws0.hooks = new hk.Hooks(ws0);
const specs = ht.hookTools(ws0, { id: "b1" }, { id: "c" }, { id: "r" }, { run: {}, stopped: false, ended: false }).map(({ name, family, description, parameters }) => ({ name, family, description, parameters }));

const cmd = (extra = {}) => ({ name: "Fmt", event: "postToolUse", command: "fmt\tx\n  y", ...extra });
const scenarios = [];
const scenario = async (name, steps) => {
  const root = join("/tmp/bk-plugins-golden-hooktools", name);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  const ws = stubWs(root);
  const asked = [];
  let answers = [];
  ws.interactions = { request: async (_chat, _task, request) => { asked.push(request); return { action: answers.shift() ?? "approve" }; } };
  ws.hooks = new hk.Hooks(ws);
  ws.hooks.run = async () => ({ output: JSON.stringify({ additionalContext: "ran" }), code: 0, ms: 3, stderr: "" });
  const chat = { id: "c1", botId: "b1" };
  const task = { run: {}, stopped: false, ended: false };
  ws.active = new Map([["c1", task]]);
  const tools = Object.fromEntries(ht.hookTools(ws, { id: "b1" }, chat, { id: "r1" }, task).map((tool) => [tool.name, tool]));
  const ids = [];
  const results = [];
  for (const step of steps) {
    answers = [...(step.answers ?? [])];
    task.ended = Boolean(step.ended);
    asked.length = 0;
    const args = expandDeep(step.args);
    const unhook = (value) => (value && typeof value === "object" && "$hook" in value ? ids[value.$hook - 1] ?? "hook_unknown" : value);
    const given = args && typeof args === "object" ? Object.fromEntries(Object.entries(args).map(([key, value]) => [key, unhook(value)])) : args;
    const out = { tool: step.tool };
    try {
      out.result = await tools[step.tool].handler(given, {});
      if (step.tool === "hook_add" && out.result !== "The person declined.") ids.push(JSON.parse(out.result).saved.id);
    } catch (error) {
      out.error = error.message;
    }
    out.asked = asked.map(({ botId, kind, review, title, detail }) => ({ botId, kind, review, title, detail }));
    results.push(out);
  }
  const text = flat(JSON.stringify(results).replaceAll(root, "<root>"), { hook: new Map(), uuid: new Map() });
  scenarios.push({ name, steps, results: JSON.parse(text) });
};
await scenario("add-and-change", [
  { tool: "hook_list", args: {} }, { tool: "hook_add", args: cmd(), answers: ["decline"] }, { tool: "hook_add", args: cmd() }, { tool: "hook_add", args: cmd({ name: "Pip only", event: "PostToolUse", bots: ["b1", "b2", "ghost"], conditions: { tools: ["edit", "wri\u202ete"], files: ["*.ts"] }, timeoutSec: 3, description: "d" }) },
  { tool: "hook_add", args: cmd({ name: "All", bots: "all", event: "stop" }) }, { tool: "hook_add", args: cmd({ name: "" }) }, { tool: "hook_add", args: cmd({ event: "nope" }) }, { tool: "hook_add", args: cmd({ command: "a\u202eb" }) }, { tool: "hook_add", args: cmd({ name: "Rtl\u202e" }) }, { tool: "hook_add", args: undefined }, { tool: "hook_add", args: cmd({ bots: [] }) },
  { tool: "hook_list", args: {} }, { tool: "hook_runs", args: { id: { $hook: 1 } } }, { tool: "hook_runs", args: { id: { $hook: 1 }, limit: 5 } }, { tool: "hook_runs", args: { id: "nope" } }, { tool: "hook_runs", args: {} },
  { tool: "hook_update", args: { id: { $hook: 1 }, name: "Renamed" } }, { tool: "hook_update", args: { id: { $hook: 1 }, command: "other" }, answers: ["decline"] }, { tool: "hook_update", args: { id: { $hook: 1 }, command: "other", timeoutSec: 4 } }, { tool: "hook_update", args: { id: { $hook: 1 }, event: "preToolUse" } }, { tool: "hook_update", args: { id: { $hook: 1 }, event: "STOP" } },
  { tool: "hook_update", args: { id: { $hook: 2 }, conditions: { tools: ["edit"] } } }, { tool: "hook_update", args: { id: { $hook: 2 }, conditions: { tools: ["edit"] } } }, { tool: "hook_update", args: { id: { $hook: 2 }, bots: "all" } }, { tool: "hook_update", args: { id: { $hook: 2 }, bots: ["b1", "b2"] } }, { tool: "hook_update", args: { id: { $hook: 2 }, enabled: false } }, { tool: "hook_update", args: { id: { $hook: 2 }, enabled: false } },
  { tool: "hook_update", args: { id: { $hook: 2 }, enabled: true } }, { tool: "hook_update", args: { id: { $hook: 2 }, enabled: true } }, { tool: "hook_update", args: { id: { $hook: 2 }, enabled: "yes", description: "new" } }, { tool: "hook_update", args: { id: { $hook: 2 }, description: null } }, { tool: "hook_update", args: { id: { $hook: 2 }, conditions: null }, answers: ["decline"] }, { tool: "hook_update", args: { id: "nope", name: "x" } }, { tool: "hook_update", args: { id: { $hook: 2 }, command: "" } }, { tool: "hook_update", args: { id: { $hook: 3 } } },
  { tool: "hook_update", args: { id: { $hook: 3 }, timeoutSec: 99 } }, { tool: "hook_update", args: { id: { $hook: 3 }, timeoutSec: 30 } },
  { tool: "hook_test", args: { id: { $hook: 1 } } }, { tool: "hook_test", args: { id: { $hook: 1 } }, answers: ["decline"] }, { tool: "hook_test", args: { id: "nope" } }, { tool: "hook_runs", args: { id: { $hook: 1 } } },
  { tool: "hook_disable", args: { id: { $hook: 3 } }, answers: ["decline"] }, { tool: "hook_disable", args: { id: { $hook: 3 } } }, { tool: "hook_disable", args: { id: "nope" } }, { tool: "hook_list", args: {} },
  { tool: "hook_delete", args: { id: { $hook: 3 } }, answers: ["decline"] }, { tool: "hook_delete", args: { id: { $hook: 3 } } }, { tool: "hook_delete", args: { id: { $hook: 3 } } }, { tool: "hook_list", args: {} },
  { tool: "hook_list", args: {}, ended: true }, { tool: "hook_add", args: cmd({ name: "Late" }), ended: true }, { tool: "hook_test", args: { id: { $hook: 1 } }, ended: true },
]);
write("hook-tools", { gate: probe, specs, scenarios }, "hooktools");
