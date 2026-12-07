// End to end, in an isolated workspace with fake providers (no live settings): one routed Ultra job runs a parent turn,
// a Critique subagent whose draft tries a write, a teammate ask and a Task Board job that is run after a restart. Then
// the job's usage reads back once, through the usage_report tool and the CLI's control call, with the full trace.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { routerChoice, LEVELS } from "../desktop/router.mjs";
import { usageAnswer } from "../desktop/usage-tool.mjs";

const KEY = "sk-or-secret-e2e-0123456789";
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function settle(ws) {
  for (let i = 0; i < 80; i++) {
    await tick();
    await Promise.all([...ws.active.values()].map((task) => task.done?.catch(() => {})));
  }
}
const MODELS = [
  { id: "small-1", name: "Small", supportedReasoningEfforts: ["minimal", "low", "medium", "high"] },
  { id: "mid-1", name: "Mid", supportedReasoningEfforts: ["low", "medium", "high"] },
  { id: "big-1", name: "Big", supportedReasoningEfforts: ["medium", "high", "xhigh"] },
  { id: "rev-1", name: "Rev", supportedReasoningEfforts: ["low", "medium", "high"] },
];
const POOL = [
  { provider: "copilot", model: "small-1", tier: "fast" },
  { provider: "copilot", model: "mid-1", tier: "balanced" },
  { provider: "copilot", model: "big-1", tier: "frontier" },
  { provider: "copilot", model: "rev-1", tier: "reviewer" },
];
const tierP = (text) => (/huge/.test(text) ? { fast: 0, balanced: 0.05, frontier: 0.95 } : /hard/.test(text) ? { fast: 0.02, balanced: 0.08, frontier: 0.9 } : { fast: 0.9, balanced: 0.08, frontier: 0.02 });
function decisions(body) {
  if (body.questions.accept) return { answers: { accept: { noul: 0.95 } }, usage: { input_tokens: 40 } };
  const text = JSON.stringify(body.state);
  const huge = /huge/.test(text);
  const p = tierP(text);
  return {
    answers: { tier: { type: "choice", choice: Object.entries(p).sort((a, b) => b[1] - a[1])[0][0], probabilities: p }, reasoning: { noul: huge ? 0.9 : 0.3 }, code: { noul: huge ? 0.95 : 0.2 }, debugging: { noul: 0.1 }, tools: { noul: 0.3 }, complexity: { noul: huge ? 0.95 : 0.2 } },
    usage: { input_tokens: 150, output_tokens: 6 },
  };
}
function client(log, script) {
  const make = (id, config) => {
    const handlers = new Set();
    let tools = config?.tools?.definitions ?? [];
    const session = {
      sessionId: id,
      rpc: { model: { switchTo: async () => ({}) }, permissions: { setMode: async ({ mode }) => ({ success: true, mode }) } },
      on: (fn) => (handlers.add(fn), () => handlers.delete(fn)),
      emit: (event) => handlers.forEach((fn) => fn(event)),
      setTools: async (next) => void (tools = next),
      tool: async (name, args) => {
        const found = tools.find((x) => x.name === name);
        if (!found) return { refused: "no " + name };
        const out = await found.handler(args);
        if (out && typeof out === "object" && out.resultType === "failure") return { refused: out.textResultForLlm };
        return out;
      },
      abort: async () => {},
      disconnect: async () => {},
      async send({ prompt }) {
        const entry = { id, model: config?.model, effort: config?.reasoningEffort, prompt, tools: tools.map((x) => x.name) };
        log.push(entry);
        const messageId = id + ":" + log.length;
        session.emit({ type: "user.message", id: messageId, data: { messageId } });
        const text = (await script(entry, session)) ?? "done on " + config?.model;
        session.emit({ type: "assistant.usage", data: { model: config?.model, inputTokens: 1000, outputTokens: 100 } });
        session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: text } });
        session.emit({ type: "session.idle", data: { mode: "interactive" } });
        return messageId;
      },
    };
    return session;
  };
  return async () => ({ createSession: async (c) => make(c.sessionId, c), resumeSession: async (id, c) => make(id, c), deleteSession: async () => {}, listModels: async () => MODELS });
}
function wire(ws, calls) {
  ws.state.settings.model = { model: "mid-1", provider: "copilot" };
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  ws.coordinator.decisionEndpoint = () => ({ url: "https://openrouter.ai/api/alpha/decisions", headers: { authorization: "Bearer " + KEY }, secrets: [KEY] });
  ws.coordinator.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    return { ok: true, status: 200, json: async () => decisions(body) };
  };
}

test("e2e: one Ultra job across a parent, a Critique subagent, a teammate and a restarted task, counted once", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-router-e2e-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, "data");
  const log = [];
  const calls = [];
  const sideEffect = join(dir, "draft-wrote-this.txt");
  let refusedWrites = 0;
  const script = async (entry, session) => {
    // Every read-only router worker tries to write: it must have no tool to do it with.
    if (/read-only mode/.test(entry.prompt) && /Subagent: Router/.test(entry.prompt)) {
      const tried = await session.tool("todo_add", { text: "draft side effect" });
      assert.ok(tried?.refused, "a read-only worker can't write");
      refusedWrites++;
      return /Review the draft/.test(entry.prompt) ? "Reviewer: one gap." : "proposed: write " + sideEffect;
    }
    if (entry.id.includes("-team-")) return "teammate says ok";
    if (/start the job/.test(entry.prompt)) {
      await session.tool("subagent_run", { task: "a huge refactor of the storage layer" });
      await session.tool("ask_teammate", { teammate: "Scout", message: "a hard review of the plan" });
      await session.tool("task_create", { title: "hard follow-up", details: "a hard fix", assignee: "scout", status: "later" });
      return "started";
    }
  };
  const ws = new Workspace(data, client(log, script), () => {});
  wire(ws, calls);
  await ws.setRouter({ enabled: true, pool: POOL });
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, routerChoice("ultra"));
  await ws.send(chat, "start the job");
  await settle(ws);
  const parent = ws.state.runs.find((r) => r.chatId === chat && r.router);
  const job = parent.routerPolicy.job;
  assert.equal(job, parent.id);
  assert.ok(!existsSync(sideEffect), "no rejected or draft step wrote anything");
  assert.ok(refusedWrites >= 3, "the draft and both reviews tried a write and were refused: " + refusedWrites);
  const sub = parent.agents.find((a) => a.router && a.name === "Subagent");
  assert.equal(sub.router.pattern, "critique");
  const ask = parent.teamwork.find((a) => a.router);
  assert.equal(ask.router.level, "ultra");
  const task = ws.state.tasks.find((x) => x.title === "hard follow-up");
  assert.deepEqual(task.routerPolicy, { level: "ultra", job, depth: 1 });
  // Each worker ran at a reasoning effort its model offers, chosen for its role.
  for (const w of log.filter((e) => /Subagent: Router/.test(e.prompt))) assert.ok(!w.effort || MODELS.find((m) => m.id === w.model).supportedReasoningEfforts.includes(w.effort));
  ws.save();
  ws.close();

  // Restart, then run the task: it is still part of the job.
  const ws2 = new Workspace(data, client(log, script), () => {});
  t.after(() => ws2.close());
  wire(ws2, calls);
  ws2.tasks.start(ws2.state.tasks.find((x) => x.title === "hard follow-up").id);
  await settle(ws2);
  const taskRun = ws2.state.runs.find((r) => r.taskId === task.id);
  assert.equal(taskRun.routerPolicy.job, job);

  // The job's usage: the tool and the CLI's control call agree, every run once, nothing doubled.
  const tool = usageAnswer(ws2.state, { bot: ws2.bot("pip"), chat: ws2.chat(chat), run: { id: "x", routerPolicy: { job } }, owner: true }, { scope: "job" });
  assert.equal(tool.runs, 2);
  const sumRuns = ws2.state.runs.filter((r) => r.id === job || r.routerPolicy?.job === job).reduce((n, r) => n + (r.usage?.input ?? 0), 0);
  assert.equal(tool.totals.input, sumRuns, "each run's tokens once");
  assert.equal(tool.trace.find((x) => x.runId === job).children.length >= 1, true);
  assert.equal(tool.trace.find((x) => x.taskId === task.id).depth, 1);
  assert.ok(tool.estimate === null || tool.estimate.estimated === true, "any saving is labelled an estimate");
  // Within the level's budget, and the live settings were never touched.
  assert.ok(tool.trace.reduce((n, x) => n + (x.workers?.length ?? 0) + (x.children ?? []).reduce((m, c) => m + (c.workers ?? 0), 0), 0) <= LEVELS.ultra.jobWorkers);
  assert.equal(ws2.bot("scout").model, undefined);
  assert.ok(calls.every((c) => !JSON.stringify(c).includes(KEY)), "the key never reaches a decision prompt");
});
