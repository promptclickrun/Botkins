// Botkins Router effort policy across delegated work (desktop/router.mjs, docs/router-effort-policy.md): Lite, Balanced
// and Ultra are inherited job policies. Every level can run Single, Cascade and Critique; simple work stays Single;
// each role gets its own reasoning effort; subagents, teammates, tasks and pipeline stages inherit the policy with
// bounded depth and a per-job worker budget; explicit choices win; drafts and reviews are read-only; usage is counted
// once and billed by each worker's own provider. Fake providers and a temp workspace only.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import {
  LEVELS,
  MAX_DEPTH,
  ROUTER_LEVELS,
  childPolicy,
  choosePattern,
  effortFor,
  jobWorkers,
  policyField,
  routerChoice,
  routerSaving,
  routerLabel,
  Router,
} from "../desktop/router.mjs";
import { recordCanvas } from "../desktop/canvas.mjs";
import { jobUsage, usageReport } from "../desktop/usage.mjs";
import { decisionCall, decisionSummary } from "../desktop/decision-savings.mjs";
import { Pricer, parseRateTable } from "../desktop/pricing/index.mjs";
import { remoteArgs } from "../desktop/link/methods.mjs";

const KEY = "sk-or-secret-0123456789";
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function settle(ws) {
  for (let i = 0; i < 60; i++) {
    await tick();
    await Promise.all([...ws.active.values()].map((task) => task.done?.catch(() => {})));
  }
}
const scores = (o = {}) => ({ tier: "balanced", tierP: { fast: 0.2, balanced: 0.6, frontier: 0.2 }, reasoning: 0.2, code: 0.2, debugging: 0.1, tools: 0.2, complexity: 0.1, ...o });
const SIMPLE = scores({ tierP: { fast: 0.9, balanced: 0.08, frontier: 0.02 }, code: 0, complexity: 0.05 });
// Long, verifiable work (tools, code, complexity): the only work the v2.1 tables send to a workflow.
const NEEDS_FRONTIER = scores({ tierP: { fast: 0.02, balanced: 0.08, frontier: 0.9 }, complexity: 0.55, code: 0.8, tools: 0.85 });
const HUGE = scores({ tierP: { fast: 0, balanced: 0.05, frontier: 0.95 }, complexity: 0.95, code: 0.95, reasoning: 0.9, tools: 0.9 });

// ── Pure policy ────────────────────────────────────────────────────────────────────────────────

test("matrix (v2.1): workflows only for long, verifiable work; Lite never critiques; simple work stays Single", () => {
  for (const level of ROUTER_LEVELS) {
    const parent = LEVELS[level].parent;
    assert.equal(choosePattern(SIMPLE, level, parent).pattern, "single", level + ": simple work is Single");
    assert.equal(choosePattern(NEEDS_FRONTIER, level, parent).pattern, "cascade", level + ": long verifiable work past the parent");
    assert.equal(choosePattern(HUGE, level, parent).pattern, level === "lite" ? "cascade" : "critique", level + ": huge, risky work");
  }
  // Critic counts come from the rule: Balanced 1, Ultra 2.
  assert.equal(choosePattern(HUGE, "balanced", "balanced").critics, 1);
  assert.equal(choosePattern(HUGE, "ultra", "balanced").critics, 2);
  // The same hard work without tools (a chat turn) is Single at every level, and so is short verifiable work.
  const noTools = { ...HUGE, tools: 0.1 };
  const short = { ...HUGE, complexity: 0.3, reasoning: 0.2 };
  for (const level of ROUTER_LEVELS) {
    assert.equal(choosePattern(noTools, level, LEVELS[level].parent).pattern, "single", level + ": no tools is Single");
    assert.equal(choosePattern(short, level, LEVELS[level].parent).pattern, "single", level + ": short verifiable work is Single");
  }
  // Ultra cascades long verifiable work under its Critique bar only while its root is below frontier.
  const middling = { ...NEEDS_FRONTIER, reasoning: 0.1, complexity: 0.55, code: 0.6 };
  assert.equal(choosePattern(middling, "ultra", "balanced").pattern, "cascade");
  assert.equal(choosePattern(middling, "ultra", "balanced").rule, "ultra.cascade-below-frontier");
  assert.equal(choosePattern(middling, "ultra", "frontier").pattern, "single", "a frontier root runs Single");
});

test("per-role effort: each role at each level gets its own reasoning effort, and only one the model offers", () => {
  const all = { efforts: ["minimal", "low", "medium", "high", "xhigh"] };
  assert.equal(effortFor("lite", all, { role: "draft" }), "minimal");
  assert.equal(effortFor("lite", all, { role: "escalate", hard: true }), "medium");
  assert.equal(effortFor("balanced", all, { role: "review" }), "medium");
  assert.equal(effortFor("balanced", all, { role: "revise", hard: true }), "high");
  assert.equal(effortFor("ultra", all, { role: "escalate", hard: true }), "xhigh");
  assert.equal(effortFor("ultra", all, { role: "review", hard: true }), "xhigh");
  assert.equal(effortFor("ultra", { efforts: ["low", "medium"] }, { role: "escalate", hard: true }), "medium", "falls to what the model has");
  assert.equal(effortFor("ultra", { efforts: [] }, { role: "draft" }), undefined, "no levels, none claimed");
  for (const level of ROUTER_LEVELS) for (const role of ["parent", "draft", "escalate", "review", "revise", "child"]) assert.ok(LEVELS[level].efforts[role], level + "/" + role);
});

test("depth guard: recursive pattern fan-out stops at MAX_DEPTH while policy keeps propagating for model routing", () => {
  const { root, efforts, ...limited } = choosePattern(HUGE, "ultra", "balanced", { depth: MAX_DEPTH });
  assert.deepEqual(
    limited,
    { pattern: "single", required: "frontier", reason: "hard-work", limit: "depth", wanted: "critique", rule: "ultra.critique-verifiable", policyVersion: LEVELS.ultra.version, critics: 0, gap: 1 },
  );
  assert.equal(root, "balanced", "no rule root: the parent stays where it is");
  assert.deepEqual(efforts.review, LEVELS.ultra.efforts.review);
  // v2.3: delegated work keeps its model routing at every depth, but workflows stop at the level's maxWorkflowDepth
  // (2 by default): a direct child (depth 1) may still run Cascade or Critique; its own children run Single.
  assert.equal(LEVELS.ultra.maxWorkflowDepth, 2);
  assert.equal(choosePattern(HUGE, "ultra", "balanced", { depth: 1 }).pattern, "critique");
  assert.equal(choosePattern(NEEDS_FRONTIER, "balanced", "balanced", { depth: 1 }).pattern, "cascade");
  assert.deepEqual([choosePattern(HUGE, "ultra", "balanced", { depth: 2 }).pattern, choosePattern(HUGE, "ultra", "balanced", { depth: 2 }).limit], ["single", "depth"]);
  assert.equal(choosePattern(NEEDS_FRONTIER, "balanced", "balanced", { depth: 4 }).pattern, "single");
  // The policy itself: checked, increments depth and clamps at MAX_DEPTH so model routing never silently turns off.
  assert.equal(policyField({ level: "turbo", job: "x" }), null);
  assert.equal(policyField({ level: "lite", job: "" }), null);
  assert.deepEqual(childPolicy({ level: "lite", job: "j", depth: 0 }), { level: "lite", job: "j", depth: 1 });
  assert.deepEqual(childPolicy({ level: "lite", job: "j", depth: MAX_DEPTH }), { level: "lite", job: "j", depth: MAX_DEPTH }, "at MAX_DEPTH, clamps so model routing stays on");
  // jobWorkers still reports total bounded workers across saved runs for telemetry.
  const runs = [{ id: "j", router: { workers: [{}, {}] }, agents: [{ router: { workers: 3 } }] }, { id: "t", routerPolicy: { job: "j" }, router: { workers: [{}] } }, { id: "other", router: { workers: [{}] } }];
  assert.equal(jobWorkers(runs, "j"), 6);
});

test("the estimate counts every worker as overhead, can be negative, and unknown is never $0", () => {
  const price = new Pricer({ table: parseRateTable({ "big-1": { input_cost_per_token: 15e-6, output_cost_per_token: 75e-6 }, "mid-1": { input_cost_per_token: 3e-6, output_cost_per_token: 15e-6 } }) });
  const parentRow = { model: "mid-1", input: 1000, output: 100, cost: price.cost({ model: "mid-1", input: 1000, output: 100 }) };
  const reviewRow = { model: "big-1", input: 50_000, output: 5000, cost: price.cost({ model: "big-1", input: 50_000, output: 5000 }), agent: "sub-1" };
  const s = routerSaving([parentRow, reviewRow], { model: "big-1" }, { decisionCost: 0.001, price });
  assert.ok(s.savedUsd < 0, "heavy reviews cost more than they saved: " + s.savedUsd);
  assert.equal(s.overheadUsd, reviewRow.cost);
  assert.match(routerLabel({ level: "ultra", pattern: "critique", savedUsd: s.savedUsd }), /more \(est\.\)/);
  assert.equal(routerSaving([{ ...parentRow, cost: null }], { model: "big-1" }, { price }).savedUsd, null);
  // The ledger keeps the negative estimate (router only) and the summary adds it as it is.
  const call = decisionCall({ provider: "openrouter", model: "d", kind: "router", input: 10 }, { saving: { routedTokens: 1, savedTokens: 0, savedUsd: -0.5, job: "j" }, price });
  assert.equal(call.savedUsd, -0.5);
  assert.equal(call.job, "j");
  assert.equal(decisionSummary([call]).bySurface.router.routingSavedUsd, -0.5);
});

test("billing: a worker on another provider keeps its own billing kind and is counted once", () => {
  const run = { model: { provider: "claude", model: "mid-1" }, usage: undefined };
  recordCanvas(run, null, null, { type: "assistant.usage", data: { model: "mid-1", inputTokens: 100, outputTokens: 10 } });
  assert.equal(run.usage.billing, "plan");
  recordCanvas(run, null, null, { type: "assistant.usage", agentId: "sub-1", data: { model: "gpt-x", inputTokens: 200, outputTokens: 20, workerProvider: "openrouter", cost: 0.004 } });
  assert.equal(run.usage.billing, "plan", "the worker never relabels the turn");
  assert.equal(run.usage.input, 300, "tokens counted once");
  assert.equal(run.usage.workers.api.requests, 1);
  assert.equal(run.usage.workers.api.cost, 0.004);
  assert.equal(run.usage.requests.at(-1).agent, "sub-1");
  const state = { bots: [{ id: "b", name: "B" }], chats: [{ id: "c", botId: "b" }], runs: [{ ...run, id: "r", chatId: "c", time: Date.now(), status: "Completed" }] };
  const report = usageReport(state, { days: 1 });
  assert.equal(report.totals.billing.api.cost, 0.004, "the worker's API spend shows under api");
  assert.equal(report.totals.billing.plan.cost, 0, "and nothing of it under plan");
});

test("Link: a device can't hand a turn a router policy or a dispatch model", () => {
  const [, , options] = remoteArgs("send", ["c", "hi", { routerPolicy: { level: "ultra", job: "x" }, dispatchModel: { provider: "p", model: "m" }, notify: false }], { uploads: { ownFile: () => null } });
  assert.equal(options.routerPolicy, undefined);
  assert.equal(options.dispatchModel, undefined);
  assert.equal(options.notify, false, "other options pass as before");
});

// ── Through a real Workspace, fake providers ───────────────────────────────────────────────────

function setup(t, { answer, models, reply } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-router-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = { sent: [], opened: [] };
  const make = (id, config) => {
    const handlers = new Set();
    let tools = config?.tools?.definitions ?? [];
    let current = { model: config?.model, effort: config?.inference?.reasoningEffort };
    log.opened.push({ id, ...current, tools: tools.map((x) => x.name) });
    const session = {
      sessionId: id,
      rpc: { model: { switchTo: async (args) => {
        current = { model: args.modelId, effort: args.reasoningEffort };
        return { modelId: args.modelId };
      } }, permissions: { setMode: async ({ mode }) => ({ success: true, mode }) } },
      on: (fn) => (handlers.add(fn), () => handlers.delete(fn)),
      emit: (event) => handlers.forEach((fn) => fn(event)),
      setTools: async (next) => void (tools = next),
      tool: (name, args) => {
        const found = tools.find((x) => x.name === name);
        if (!found) throw new Error("no tool " + name + " in " + id);
        return Promise.resolve(found.handler(args)).then((out) => {
          if (out && typeof out === "object" && out.resultType === "failure") throw new Error(out.textResultForLlm);
          return out;
        });
      },
      abort: async () => {},
      disconnect: async () => {},
      async send({ prompt }) {
        const entry = { id, ...current, prompt };
        log.sent.push(entry);
        const messageId = id + ":" + log.sent.length;
        session.emit({ type: "user.message", id: messageId, data: { messageId } });
        const custom = reply ? await reply(entry, session) : undefined;
        const text = custom ?? (/Review the draft/.test(prompt) ? "No problems." : /drafted the answer below/.test(prompt) ? "revised answer" : "answer from " + config?.model);
        session.emit({ type: "assistant.usage", data: { model: config?.model, inputTokens: 100, outputTokens: 10 } });
        session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: text } });
        session.emit({ type: "session.idle", data: { mode: "interactive" } });
        return messageId;
      },
    };
    return session;
  };
  const client = async () => ({
    createSession: async (config) => make(config.sessionId, config),
    resumeSession: async (id, config) => make(id, config),
    deleteSession: async () => {},
    listModels: async () =>
      models ?? [
        { id: "small-1", name: "Small", supportedReasoningEfforts: ["minimal", "low", "medium", "high"] },
        { id: "mid-1", name: "Mid", supportedReasoningEfforts: ["low", "medium", "high"] },
        { id: "big-1", name: "Big", supportedReasoningEfforts: ["medium", "high", "xhigh"] },
        { id: "rev-1", name: "Rev", supportedReasoningEfforts: ["low", "medium", "high"] },
      ],
  });
  const ws = new Workspace(join(dir, "data"), client, () => {});
  ws.state.settings.model = { model: "mid-1", provider: "copilot" };
  const calls = [];
  ws.coordinator.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const out = typeof answer === "function" ? answer(body) : answer;
    return { ok: true, status: 200, json: async () => out };
  };
  ws.coordinator.decisionEndpoint = () => ({ url: "https://openrouter.ai/api/alpha/decisions", headers: { authorization: "Bearer " + KEY }, secrets: [KEY] });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  return { ws, log, calls, dir };
}
const pool = [
  { provider: "copilot", model: "small-1", tier: "fast" },
  { provider: "copilot", model: "mid-1", tier: "balanced" },
  { provider: "copilot", model: "big-1", tier: "frontier" },
  { provider: "copilot", model: "rev-1", tier: "reviewer" },
];
/** A decision model that scores each request by its words: "hard" needs frontier, "huge" is Critique work, else simple. */
const byWords = (body) => {
  if (body.questions.accept) return { answers: { accept: { noul: 0.1 } }, usage: { input_tokens: 50 } };
  const text = JSON.stringify(body.state ?? body);
  const s = /huge/.test(text) ? HUGE : /hard/.test(text) ? NEEDS_FRONTIER : SIMPLE;
  const choice = Object.entries(s.tierP).sort((a, b) => b[1] - a[1])[0][0];
  return {
    answers: { tier: { type: "choice", choice, probabilities: s.tierP }, reasoning: { noul: s.reasoning }, code: { noul: s.code }, debugging: { noul: s.debugging }, tools: { noul: s.tools }, complexity: { noul: s.complexity } },
    usage: { input_tokens: 200, output_tokens: 6 },
  };
};
const isWorker = (s) => /Subagent:/.test(s.prompt);

test('an owner can review rule changes and an exact one-off; untrusted fields do not confer approval', async t => {
  const { ws, log } = setup(t, { reply: async (entry, session) => {
    if (entry.id.includes('-sub-')) return 'done';
    const rule = { id: 'guard', model: 'big-1', defaultEffort: 'medium', allowedEfforts: ['medium', 'high'] };
    await session.tool('orchestration_rule_set', { rule });
    const stored = JSON.parse(await session.tool('orchestration_rules', { model: 'copilot/big-1', role: 'subagent' }));
    assert.equal(stored.preview.effort, 'medium');
    const args = { model: 'copilot/big-1', reasoning_effort: 'xhigh' };
    await session.tool('subagent_run', { async: false, tasks: [{ ...args, task: 'untrusted', human: true }, { ...args, task: 'one', confirm_override: true }] });
    await session.tool('subagent_run', { async: false, task: 'next', ...args });
    return 'checked';
  } });
  const prompts = [];
  ws.interactions.request = async (_chat, _task, view) => { prompts.push(view); return { action: 'approve' }; };
  const chat = ws.createChat('pip');
  await ws.send(chat, 'set and delegate');
  await settle(ws);
  const run = ws.state.runs.find(r => r.chatId === chat);
  assert.equal(run.status, 'Completed', run.detail);
  assert.equal(prompts.length, 2);
  assert.ok(prompts.every(view => view.orchestration && !view.remember));
  assert.match(prompts[1].detail, /copilot\/big-1.*xhigh/);
  assert.deepEqual(log.opened.filter(x => x.id.includes('-sub-')).map(x => x.effort).sort(), ['medium', 'medium', 'xhigh']);
  assert.equal(run.agents.filter(x => x.orchestration?.source === 'owner').length, 1);
  const [saved] = ws.state.settings.orchestrationRules;
  assert.equal(saved.by.kind, 'bot');
  assert.equal(saved.by.id, 'pip');
  ws.setPreferences({ orchestrationRules: [{ ...saved, by: { kind: 'bot', id: 'fake' } }] });
  assert.deepEqual(ws.state.settings.orchestrationRules[0], saved);
  ws.setPreferences({ orchestrationRules: [{ ...saved, defaultEffort: 'high' }] });
  assert.equal(ws.state.settings.orchestrationRules[0].by, undefined);
  assert.match(ws.instructionParts(ws.chat(chat), ws.bot('pip')).live.subagents, /guard/);
  assert.equal(ws.effectiveModel(ws.chat(chat)).model, 'mid-1');
});

test('agent rules cannot be changed in unattended turns or when the owner refused or edited concurrently', async t => {
  const { ws } = setup(t);
  const chat = ws.chat(ws.createChat('pip'));
  const bot = ws.bot('pip');
  const run = { id: 'test', chatId: chat.id };
  const task = { run };
  ws.active.set(chat.id, task);
  t.after(() => ws.active.delete(chat.id));
  const offered = () => ws.sessionTools(bot, chat, run, task).find(tool => tool.name === 'orchestration_rule_set');
  const write = offered();
  assert.ok(write);
  const rule = { id: 'guard', defaultEffort: 'medium' };
  ws.interactions.request = async () => ({ action: 'deny' });
  await assert.rejects(write.handler({ rule }), /declined/);
  ws.interactions.request = async () => { ws.setPreferences({ orchestrationRules: [{ ...rule, id: 'new' }] }); return { action: 'approve' }; };
  await assert.rejects(write.handler({ rule }), /changed/);
  for (const flag of ['taskId', 'workflowRunId', 'scheduleId', 'panelId', 'reaction', 'proactive', 'taskReviewId']) {
    run[flag] = 'job';
    assert.equal(offered(), undefined, flag);
    await assert.rejects(async () => write.handler({ rule }));
    delete run[flag];
  }
  assert.equal(ws.state.settings.orchestrationRules[0].id, 'new');
});

test('only an owner response can commit a proposed rule, even when the turn auto-approves tools', async t => {
  const { ws } = setup(t);
  const chat = ws.chat(ws.createChat('pip'));
  const bot = ws.bot('pip');
  const run = { id: 'job', chatId: chat.id, status: 'Working' };
  const task = { run };
  ws.active.set(chat.id, task);
  t.after(() => ws.active.delete(chat.id));
  const write = ws.sessionTools(bot, chat, run, task).find(tool => tool.name === 'orchestration_rule_set');
  const rule = { id: 'r', provider: 'copilot', model: 'big-1', defaultEffort: 'medium' };
  const pending = write.handler({ rule });
  await new Promise(resolve => setImmediate(resolve));
  const entry = [...ws.interactions.entries.values()].find(item => item.view.orchestration);
  assert.ok(entry?.view.ownerOnly);
  assert.throws(() => ws.interactions.respond(entry.view.id, { action: 'approve' }, false), /Only the owner/);
  assert.throws(() => ws.interactions.respond(entry.view.id, { action: 'approve' }, true, 'member'), /Only the owner/);
  assert.deepEqual(ws.state.settings.orchestrationRules, []);
  assert.throws(() => ws.interactions.respond(entry.view.id, { action: 'approve', reviewed: true }, true, 'owner'), /owner/);
  assert.throws(() => ws.interactions.respond(entry.view.id, { action: 'approve' }, true, 'owner', { local: true }), /review/);
  ws.interactions.respond(entry.view.id, { action: 'approve', reviewed: true }, true, 'owner', { local: true });
  await pending;
  assert.equal(ws.state.settings.orchestrationRules[0].id, 'r');
  const remove = write.handler({ removeId: 'r' });
  await new Promise(resolve => setImmediate(resolve));
  const next = [...ws.interactions.entries.values()].find(item => item.view.orchestration);
  ws.interactions.respond(next.view.id, { action: 'approve', reviewed: true }, true, 'owner', { device: 'owner-phone' });
  await remove;
  assert.deepEqual(ws.state.settings.orchestrationRules, []);
});

test('task model origin survives agent edits, pipeline stage and retry; fresh rules win at dispatch', async t => {
  const { ws, log } = setup(t, { reply: async (entry, session) => {
    if (!entry.prompt.includes('seed job')) return 'done';
    await session.tool('task_create', { title: 'policy fixture', assignee: 'scout', status: 'later', model: 'copilot/big-1', reasoning_effort: 'xhigh', work_type: 'lint' });
    return 'created';
  } });
  const chat = ws.createChat('pip');
  await ws.send(chat, 'seed job');
  await settle(ws);
  const saved = ws.state.tasks.find(t => t.title === 'policy fixture');
  assert.ok(saved);
  const rule = { id: 'stage', role: 'pipeline', workType: 'build', allowedEfforts: ['medium'], defaultEffort: 'medium' };
  ws.setPreferences({ orchestrationRules: [rule] });
  const target = ws.createChat('scout');
  const send = () => ws.send(target, 'run stage', { taskId: saved.id, pipelineStageId: 'build', ...ws.tasks.dispatchOptions(saved) });
  await send();
  await settle(ws);
  const first = ws.state.runs.find(r => r.chatId === target);
  assert.equal(first.orchestration.effort, 'medium');
  assert.equal(log.sent.at(-1).effort, 'medium');
  assert.equal(saved.model.reasoningEffort, 'xhigh');
  ws.setPreferences({ orchestrationRules: [{ ...rule, allowedEfforts: ['high'], defaultEffort: 'high' }] });
  await ws.retry(first.id);
  await settle(ws);
  assert.equal(log.sent.at(-1).effort, 'high');
  assert.equal(ws.state.runs.find(r => r.chatId === target).pipelineStageId, 'build');
  const owner = ws.tasks.save({ title: 'human', botId: 'scout', status: 'later', model: saved.model });
  const pinned = ws.tasks.get(owner);
  await ws.send(target, 'human stage', { taskId: owner, pipelineStageId: 'build', ...ws.tasks.dispatchOptions(pinned) });
  await settle(ws);
  assert.equal(log.sent.at(-1).effort, 'xhigh');
  assert.equal(ws.state.runs.find(r => r.chatId === target).orchestration.source, 'owner');
});

test("router off: nothing inherits, no decision call, subagents and tasks run as before", async (t) => {
  const { ws, calls, log } = setup(t, {
    answer: byWords,
    reply: async (entry, session) => {
      if (/Subagent:|Task:/.test(entry.prompt) || entry.id.includes("-sub-")) return "child done";
      if (/please delegate/.test(entry.prompt)) {
        await session.tool("subagent_run", { async: false, task: "a hard child job" });
        await session.tool("task_create", { title: "follow-up", assignee: "scout", status: "later" });
        return "delegated";
      }
    },
  });
  const chat = ws.createChat("pip");
  await ws.send(chat, "please delegate");
  await settle(ws);
  assert.equal(calls.length, 0);
  const run = ws.state.runs.find((r) => r.chatId === chat);
  assert.equal(run.routerPolicy, undefined);
  assert.ok(!run.agents?.some((a) => a.router));
  assert.equal(ws.state.tasks.find((x) => x.title === "follow-up").routerPolicy, undefined);
  assert.ok(log.sent.filter(isWorker).every((s) => s.model === "mid-1"), "the child runs on the parent's model");
});

test("routed parent → subagent: the child inherits the job, picks its own model and effort, its Critique drafter/reviser can write while reviewers stay read-only, and nested pre-work rolls up into one Workers row", async (t) => {
  const { ws, log } = setup(t, {
    answer: byWords,
    reply: async (entry, session) => {
      if (/please delegate/.test(entry.prompt)) {
        const out = JSON.parse(await session.tool("subagent_run", { async: false, tasks: [{ task: "rename one variable" }, { task: "a huge migration of the storage layer" }] }));
        return "delegated: " + out.results.map((r) => r.status).join(",");
      }
    },
  });
  await ws.setRouter({ enabled: true, pool });
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, routerChoice("ultra"));
  await ws.send(chat, "please delegate");
  await settle(ws);
  const run = ws.state.runs.find((r) => r.chatId === chat && r.router);
  assert.deepEqual({ level: run.routerPolicy.level, depth: run.routerPolicy.depth }, { level: "ultra", depth: 0 });
  assert.equal(run.routerPolicy.job, run.id, "the routed turn begins the job");
  const children = run.agents.filter((a) => a.router);
  assert.equal(children.length, 2, "both children were planned by the router");
  const simple = children.find((a) => a.name === "Subagent 1");
  const huge = children.find((a) => a.name === "Subagent 2");
  assert.equal(simple.router.pattern, "single", "simple child stays Single");
  assert.equal(simple.router.depth, 1);
  assert.equal(huge.router.pattern, "critique", "a huge child runs Critique");
  assert.ok(huge.router.workers >= 3, "draft, reviews (and maybe revise) ran for it");
  // Nested Critique workers are tagged with the parent subagent's id; reviewers stay strictly read-only
  // while the drafter/reviser inherit workspace write capability.
  const preWork = run.agents.filter((a) => /^Router · /.test(a.name));
  assert.ok(preWork.length >= 3);
  for (const p of preWork) assert.equal(p.parentAgentId, huge.id, "nested Router pre-work links to its parent subagent");
  const reviewAgents = preWork.filter((a) => /^Router · Review /.test(a.name));
  assert.equal(reviewAgents.length, 2, "two parallel reviewers ran");
  const reviewOpened = log.opened.filter((o) => reviewAgents.some((p) => o.id.includes(p.id)));
  assert.equal(reviewOpened.length, 2);
  for (const o of reviewOpened) assert.ok(!o.tools.some((name) => ["todo_add", "todo_update", "task_create", "memory_save"].includes(name)), "Critique reviewers stay read-only: " + o.tools.join(","));
  const childPrompt = log.sent.find((s) => /a huge migration/.test(s.prompt) && /Subagent: Subagent 2/.test(s.prompt));
  assert.match(childPrompt.prompt, /local edits and checks were run under this chat's permissions/);
  // Workers list deduplicates nested pre-work into the parent subagent's single row (2 rows total, not 5+).
  const rows = ws.snapshot().childWork.filter((r) => r.chatId === chat);
  assert.equal(rows.length, 2, "only one Workers row per subagent task (no duplicate Router · Draft/Review rows)");
  // The bot's own default is untouched.
  assert.equal(ws.bot("pip").model, undefined);
});

test('a task redirect is the root the Router plans against, without changing the chat pin', async t => {
  const { ws, log } = setup(t, { answer: byWords });
  await ws.setRouter({ enabled: true, pool });
  const chat = ws.createChat('pip');
  await ws.setModel('chat', chat, routerChoice('ultra'));
  ws.setPreferences({ orchestrationRules: [{ id: 'redirect', role: 'task', preferredModel: 'copilot/rev-1', defaultEffort: 'medium' }] });
  const planLegs = ws.router.planLegs.bind(ws.router);
  let planned;
  ws.router.planLegs = (...args) => {
    planned = args.at(-1).h.router.choice;
    return planLegs(...args);
  };
  await ws.send(chat, 'a huge migration of the storage layer', { taskId: 'a-task' });
  await settle(ws);
  const run = ws.state.runs.find(r => r.chatId === chat && r.router);
  assert.equal(run.status, 'Completed', run.detail);
  assert.equal(log.sent[0].model, 'rev-1');
  assert.equal(planned?.model, 'rev-1');
  assert.equal(planned.reasoningEffort, 'medium');
  assert.equal(run.route.find(s => s.kind === 'decision').chose, 'rev-1');
  assert.deepEqual(ws.chat(chat).model, routerChoice('ultra'));
  assert.notEqual(ws.chat(chat).router.choice.model, 'rev-1');
});

test('Router workers, including tool-less legs, obey role constraints without moving the root', async t => {
  const { ws, log } = setup(t, { answer: byWords, reply: async (entry, session) => {
    if (/send a team/.test(entry.prompt)) {
      await session.tool('subagent_run', { task: 'a huge migration of the storage layer', work_type: 'code', async: false });
      return 'done';
    }
    if (/Review the draft/.test(entry.prompt)) return 'Fix the branch.';
  } });
  await ws.setRouter({ enabled: true, pool });
  const chat = ws.createChat('pip');
  await ws.setModel('chat', chat, routerChoice('ultra'));
  ws.setPreferences({ orchestrationRules: [
    { id: 'worker', allowedEfforts: ['medium'], defaultEffort: 'medium' },
    { id: 'auditor', role: 'review', workType: 'code', allowedEfforts: ['high'], defaultEffort: 'high' },
  ] });
  await ws.send(chat, 'send a team');
  await settle(ws);
  const run = ws.state.runs.find(r => r.chatId === chat && r.router);
  const nested = run.agents.filter(a => a.parentAgentId);
  assert.ok(nested.length >= 3);
  for (const worker of nested) {
    const expected = worker.name.includes('Review') ? 'high' : 'medium';
    assert.equal(worker.orchestration.effort, expected, worker.name);
    assert.equal(log.sent.find(row => row.id.includes(worker.id)).effort, expected);
  }
  assert.equal(run.orchestration, undefined);
  assert.deepEqual(ws.chat(chat).model, routerChoice('ultra'));
  const record = { workers: [], parent: { model: 'mid-1', provider: 'copilot' } };
  const choice = { model: 'rev-1', provider: 'copilot', reasoningEffort: 'high' };
  await ws.router.leg(ws.chat(chat), run, {}, { selection: choice, role: 'judge', prompt: 'judge me', record, maxTokens: 50 });
  assert.equal(record.workers[0].orchestration.effort, 'medium');
  assert.equal(log.sent.at(-1).effort, 'medium');
  assert.equal(choice.reasoningEffort, 'high');
});

test("explicit choices win: a dispatch's model and effort, then the owner's subagent default; a model can't fake an effort", async (t) => {
  const seen = [];
  const { ws } = setup(t, {
    answer: byWords,
    reply: async (entry, session) => {
      if (/please delegate/.test(entry.prompt)) {
        seen.push(JSON.parse(await session.tool("subagent_run", { async: false, task: "a hard job", model: "copilot/small-1", reasoning_effort: "high" })));
        await assert.rejects(session.tool("subagent_run", { task: "x", model: "copilot/mid-1", reasoning_effort: "xhigh" }), /thinking level is unavailable/);
        await assert.rejects(session.tool("subagent_run", { task: "x", pattern: "sometimes" }), /single, cascade or critique/);
        return "ok";
      }
    },
  });
  await ws.setRouter({ enabled: true, pool });
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, routerChoice("balanced"));
  await ws.send(chat, "please delegate");
  await settle(ws);
  const run = ws.state.runs.find((r) => r.chatId === chat && r.router);
  const child = run.agents.find((a) => a.router?.reason === "dispatch-choice");
  assert.ok(child, "the dispatch's choice is traced as such");
  assert.equal(child.model, "copilot/small-1");
  assert.equal(child.reasoningEffort, "high");
  assert.equal(seen[0].status, "Done");
});

test("routed parent → established teammate: per-ask model and effort, own warm session, teammate's defaults untouched", async (t) => {
  const { ws, log } = setup(t, {
    answer: byWords,
    reply: async (entry, session) => {
      if (entry.id.includes("-team-")) return "teammate answer on " + entry.model;
      if (/ask scout/.test(entry.prompt)) {
        const a = JSON.parse(await session.tool("ask_teammate", { teammate: "Scout", message: "a hard question about the scheduler" }));
        const b = JSON.parse(await session.tool("ask_teammate", { teammate: "Scout", message: "another hard question about the scheduler" }));
        return a.reply + " | " + b.reply;
      }
    },
  });
  await ws.setRouter({ enabled: true, pool });
  ws.bot("scout").model = undefined;
  const before = JSON.stringify(ws.bot("scout"));
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, routerChoice("balanced"));
  // The teammate had a warm session on its own default model in this chat already.
  ws.chat(chat).helpers = { scout: { established: true, sessionProvider: "copilot" } };
  await ws.send(chat, "ask scout");
  await settle(ws);
  const run = ws.state.runs.find((r) => r.chatId === chat && r.router);
  const asks = run.teamwork.filter((a) => a.router);
  assert.equal(asks.length, 2);
  assert.equal(asks[0].router.level, "balanced");
  const teamSends = log.sent.filter((s) => s.id.includes("-team-scout"));
  assert.ok(teamSends.every((s) => s.model === "big-1"), "both asks ran on the router's frontier pick: " + teamSends.map((s) => s.model));
  assert.ok(teamSends.every((s) => /-m-[0-9a-f]{12}$/.test(s.id)), "in a session of its own for that model, never the default one");
  assert.equal(new Set(teamSends.map((s) => s.id)).size, 1, "the second ask reused the warm routed session");
  const holder = ws.chat(chat).helpers.scout;
  assert.equal(holder.established, true, "the teammate's own session record is unchanged");
  assert.equal(Object.keys(holder.routes ?? {}).length, 1);
  assert.equal(JSON.stringify(ws.bot("scout")), before, "the teammate bot is unchanged");
});

test("established teammate with a default model still gets routed per ask; dedicated reviewer specialist keeps its review model", async (t) => {
  const { ws, log } = setup(t, {
    answer: byWords,
    reply: async (entry, session) => {
      if (entry.id.includes("-team-")) return "ok";
      if (/ask team/.test(entry.prompt)) {
        await session.tool("ask_teammate", { teammate: "Scout", message: "a simple lookup of one constant" });
        await session.tool("ask_teammate", { teammate: "Reviewer", message: "a simple lookup of one constant" });
        return "done";
      }
    },
  });
  await ws.setRouter({ enabled: true, pool });
  // Established non-reviewer bot has a frontier default model: routed simple ask should still pick the cheap fast model.
  await ws.setModel("bot", "scout", { provider: "copilot", model: "big-1" });
  // Dedicated reviewer bot with a deliberate review model keeps its model unless overridden.
  ws.state.bots.push({ id: "reviewer", name: "Reviewer", role: "Code reviewer", instructions: "Review carefully.", model: { provider: "copilot", model: "big-1" } });
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, routerChoice("lite"));
  await ws.send(chat, "ask team");
  await settle(ws);
  const run = ws.state.runs.find((r) => r.chatId === chat && r.router);
  const scoutAsk = run.teamwork.find((a) => a.botId === "scout");
  const revAsk = run.teamwork.find((a) => a.botId === "reviewer");
  assert.ok(scoutAsk?.router);
  assert.equal(revAsk?.router?.reason, "specialist-model");
  assert.ok(log.sent.filter((s) => s.id.includes("-team-scout")).every((s) => s.model === "small-1"), "established coding bot was routed to fast model for simple work");
  assert.ok(log.sent.filter((s) => s.id.includes("-team-reviewer")).every((s) => s.model === "big-1"), "specialist reviewer kept its configured review model");
  assert.deepEqual(ws.bot("scout").model, { provider: "copilot", model: "big-1" }, "scout's own default model was not mutated");
});

test("routed parent → task → pipeline stage: the policy persists on the task, survives a restart and runs the stage routed; a task model wins", async (t) => {
  const { ws, log, dir } = setup(t, {
    answer: byWords,
    reply: async (entry, session) => {
      if (/make tasks/.test(entry.prompt)) {
        await session.tool("task_create", { title: "hard follow-up", details: "a hard fix in the scheduler", assignee: "scout", status: "later" });
        await session.tool("task_create", { title: "pinned follow-up", details: "a hard fix", assignee: "scout", status: "later", model: "copilot/small-1", reasoning_effort: "low" });
        return "made";
      }
    },
  });
  await ws.setRouter({ enabled: true, pool });
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, routerChoice("lite"));
  await ws.send(chat, "make tasks");
  await settle(ws);
  const parentRun = ws.state.runs.find((r) => r.chatId === chat && r.router);
  const routed = ws.state.tasks.find((x) => x.title === "hard follow-up");
  const pinned = ws.state.tasks.find((x) => x.title === "pinned follow-up");
  assert.deepEqual(routed.routerPolicy, { level: "lite", job: parentRun.id, depth: 1 });
  assert.deepEqual(pinned.model, { provider: "copilot", model: "small-1", reasoningEffort: "low" });
  // Restart: the policy is saved with the task.
  ws.save();
  ws.close();
  const ws2 = new Workspace(join(dir, "data"), async () => ({
    createSession: async (config) => ({ ...fakeSession(config, log) }),
    resumeSession: async (id, config) => ({ ...fakeSession({ ...config, sessionId: id }, log) }),
    deleteSession: async () => {},
    listModels: async () => [
      { id: "small-1", name: "Small", supportedReasoningEfforts: ["minimal", "low", "medium", "high"] },
      { id: "mid-1", name: "Mid", supportedReasoningEfforts: ["low", "medium", "high"] },
      { id: "big-1", name: "Big", supportedReasoningEfforts: ["medium", "high", "xhigh"] },
      { id: "rev-1", name: "Rev", supportedReasoningEfforts: ["low", "medium", "high"] },
    ],
  }), () => {});
  t.after(() => ws2.close());
  ws2.coordinator.fetch = ws.coordinator.fetch;
  ws2.coordinator.decisionEndpoint = ws.coordinator.decisionEndpoint;
  const again = ws2.state.tasks.find((x) => x.title === "hard follow-up");
  assert.deepEqual(again.routerPolicy, routed.routerPolicy, "persisted");
  ws2.tasks.start(again.id);
  await settle(ws2);
  const taskRun = ws2.state.runs.find((r) => r.taskId === again.id);
  assert.equal(taskRun.routerPolicy.job, parentRun.id, "same job");
  assert.equal(taskRun.router.level, "lite");
  assert.equal(taskRun.router.inherited, true);
  assert.equal(ws2.bot("scout").model, undefined, "the bot's default is untouched");
  assert.equal(ws2.chat(taskRun.chatId).routerPolicy, undefined, "the inherited hold ended with the turn");
  // The pinned task runs on its own model and effort, not the router's, while staying linked to the job.
  const p2 = ws2.state.tasks.find((x) => x.title === "pinned follow-up");
  ws2.tasks.start(p2.id);
  await settle(ws2);
  const pinnedRun = ws2.state.runs.find((r) => r.taskId === p2.id);
  assert.equal(pinnedRun.router, undefined, "an explicit task model is not routed");
  assert.equal(pinnedRun.routerPolicy?.job, parentRun.id, "pinned task keeps job linkage");
  assert.equal(log.sent.find((s) => s.id.startsWith(pinnedRun.chatId))?.model, "small-1");
  // The whole job's usage, once (parent + routed task + pinned task).
  const job = jobUsage(ws2.state, parentRun.id);
  assert.equal(job.runs, 3);
  assert.ok(job.trace.some((x) => x.taskId === again.id && x.depth === 1));
  assert.equal(job.totals.turns, 3);
  // A pipeline stage of the routed task carries the policy in its turn; a pinned task carries both dispatchModel and job policy.
  assert.deepEqual(ws2.tasks.dispatchOptions(again), { routerPolicy: again.routerPolicy });
  assert.deepEqual(ws2.tasks.dispatchOptions(p2), { dispatchModel: p2.model, routerPolicy: p2.routerPolicy });
  await ws2.setRouter({ enabled: false });
  assert.deepEqual(ws2.tasks.dispatchOptions(again), {}, "router off: nothing is inherited");
});

function fakeSession(config, log) {
  const handlers = new Set();
  const session = {
    sessionId: config.sessionId,
    rpc: { model: { switchTo: async () => ({}) }, permissions: { setMode: async ({ mode }) => ({ success: true, mode }) } },
    on: (fn) => (handlers.add(fn), () => handlers.delete(fn)),
    emit: (event) => handlers.forEach((fn) => fn(event)),
    setTools: async () => {},
    abort: async () => {},
    disconnect: async () => {},
    async send({ prompt }) {
      log.sent.push({ id: config.sessionId, model: config.model, prompt });
      const messageId = config.sessionId + ":" + log.sent.length;
      session.emit({ type: "user.message", id: messageId, data: { messageId } });
      session.emit({ type: "assistant.usage", data: { model: config.model, inputTokens: 100, outputTokens: 10 } });
      session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: "done on " + config.model } });
      session.emit({ type: "session.idle", data: { mode: "interactive" } });
      return messageId;
    },
  };
  return session;
}

test("a routed session with 8+ tasks routes every task independently (even for bots with frontier defaults) with no artificial worker cap", async (t) => {
  const { ws, log } = setup(t, {
    answer: byWords,
    reply: async (entry, session) => {
      if (/spawn eight tasks/.test(entry.prompt)) {
        for (let i = 0; i < 8; i++) {
          const hard = i % 2 === 1;
          await session.tool("task_create", {
            title: (hard ? "hard" : "simple") + " task " + i,
            details: hard ? "a hard scheduler bug fix #" + i : "a simple rename #" + i,
            assignee: "scout",
            status: "later",
          });
        }
        return "created 8";
      }
    },
  });
  await ws.setRouter({ enabled: true, pool });
  // Established bot has a frontier default model: tasks from a routed session must still be routed per task.
  await ws.setModel("bot", "scout", { provider: "copilot", model: "big-1" });
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, routerChoice("lite"));
  await ws.send(chat, "spawn eight tasks");
  await settle(ws);
  const parentRun = ws.state.runs.find((r) => r.chatId === chat && r.router);
  const created = ws.state.tasks.filter((x) => x.title.includes("task "));
  assert.equal(created.length, 8);
  for (const item of created) {
    assert.deepEqual(item.routerPolicy, { level: "lite", job: parentRun.id, depth: 1 });
    ws.tasks.start(item.id);
    await settle(ws);
  }
  const simpleRuns = ws.state.runs.filter((r) => r.taskId && ws.state.tasks.find((x) => x.id === r.taskId)?.title.startsWith("simple"));
  const hardRuns = ws.state.runs.filter((r) => r.taskId && ws.state.tasks.find((x) => x.id === r.taskId)?.title.startsWith("hard"));
  assert.equal(simpleRuns.length, 4);
  assert.equal(hardRuns.length, 4);
  assert.ok(simpleRuns.every((r) => r.router?.parent?.model === "small-1"), "every simple task routed to small-1 instead of scout's frontier default");
  assert.ok(hardRuns.every((r) => r.router?.parent?.model === "big-1"), "every hard task picked big-1 directly without hitting a worker cap");
  assert.ok(ws.state.runs.every((r) => r.router?.limit !== "job-budget"), "no arbitrary job-budget cap stopped later tasks");
  assert.deepEqual(ws.bot("scout").model, { provider: "copilot", model: "big-1" }, "bot default untouched");
});

test("workspace router default does not override an inherited Lite job or a pinned task; explicit model + pattern runs preWork", async (t) => {
  const { ws, log } = setup(t, {
    answer: byWords,
    reply: async (entry, session) => {
      if (/make pinned and sub/.test(entry.prompt)) {
        await session.tool("subagent_run", { async: false, task: "a hard patch", model: "copilot/mid-1", pattern: "cascade" });
        await session.tool("task_create", { title: "lite child task", details: "a simple check", assignee: "scout", status: "later" });
        await session.tool("task_create", { title: "pinned child task", details: "a hard fix", assignee: "scout", status: "later", model: "copilot/small-1" });
        return "done";
      }
    },
  });
  await ws.setRouter({ enabled: true, pool });
  // Workspace default is Ultra router, while this chat explicitly runs Lite.
  await ws.setModel("global", null, routerChoice("ultra"));
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, routerChoice("lite"));
  await ws.send(chat, "make pinned and sub");
  await settle(ws);
  const parentRun = ws.state.runs.find((r) => r.chatId === chat && r.router);
  const sub = parentRun.agents.find((a) => a.router && a.name === "Subagent");
  assert.equal(sub.router.pattern, "cascade", "explicit model + explicit pattern still ran Cascade preWork");
  assert.ok(parentRun.agents.some((a) => /^Router · /.test(a.name)), "preWork worker actually executed");
  const liteTask = ws.state.tasks.find((x) => x.title === "lite child task");
  const pinnedTask = ws.state.tasks.find((x) => x.title === "pinned child task");
  ws.tasks.start(liteTask.id);
  await settle(ws);
  ws.tasks.start(pinnedTask.id);
  await settle(ws);
  const liteRun = ws.state.runs.find((r) => r.taskId === liteTask.id);
  const pinnedRun = ws.state.runs.find((r) => r.taskId === pinnedTask.id);
  assert.equal(liteRun.router.level, "lite", "inherited Lite policy was not overwritten by workspace Ultra default");
  assert.equal(pinnedRun.router, undefined, "pinned task did not run router even with workspace router default");
  assert.equal(log.sent.filter((s) => s.prompt.includes("pinned child task")).at(-1)?.model, "small-1");
});

test("API parent + API worker on another provider never double-counts charged cost", () => {
  const run = { model: { provider: "openrouter", model: "mid-1" }, usage: undefined };
  recordCanvas(run, null, null, { type: "assistant.usage", data: { model: "claude-sonnet-4-5", inputTokens: 1_000_000, outputTokens: 0 } });
  recordCanvas(run, null, null, { type: "assistant.usage", agentId: "sub-1", data: { model: "gpt-4o-mini", inputTokens: 1_000_000, outputTokens: 0, workerProvider: "openai", cost: 0.15 } });
  const state = { bots: [{ id: "b", name: "B" }], chats: [{ id: "c", botId: "b" }], runs: [{ ...run, id: "r", chatId: "c", time: Date.now(), status: "Completed" }] };
  const report = usageReport(state, { days: 1 });
  const parentOwn = run.usage.cost;
  const workerOwn = run.usage.workers.api.cost;
  assert.equal(Math.round((parentOwn + workerOwn) * 1e6) / 1e6, Math.round(report.totals.cost * 1e6) / 1e6, "total cost equals parent + worker once");
  assert.ok(parentOwn < run.usage.apiCost, "parent own cost excludes cross-provider worker apiCost");
});

test("ordinary teammate ask without model override works even if catalog lookup fails", async (t) => {
  const { ws } = setup(t, {
    answer: byWords,
    reply: async (entry, session) => {
      if (entry.id.includes("-team-")) return "teammate ok";
      if (/ask scout plain/.test(entry.prompt)) {
        const res = JSON.parse(await session.tool("ask_teammate", { teammate: "Scout", message: "quick check" }));
        return res.reply;
      }
    },
  });
  const chat = ws.createChat("pip");
  ws.models = async () => { throw new Error("catalog offline"); };
  await ws.send(chat, "ask scout plain");
  await settle(ws);
  const reply = ws.chat(chat).messages.findLast((m) => m.role === "assistant");
  assert.equal(reply.text, "teammate ok");
});

test("Fusion parity: plugins and long prompts (>4KB) still run Cascade; the root runs first and no pre-turn worker is opened", async (t) => {
  const { ws, log } = setup(t, { answer: byWords });
  await ws.setRouter({ enabled: true, pool });
  // Simulate a bot with an active plugin attached (keep other plugin hooks intact).
  ws.plugins = Object.assign(Object.create(Object.getPrototypeOf(ws.plugins)), ws.plugins, { hasFor: () => true });
  const chat = ws.createChat("pip");
  ws.chat(chat).approval = "all";
  await ws.setModel("chat", chat, routerChoice("balanced"));
  const spawned = [];
  const origOpen = ws.openSession.bind(ws);
  ws.openSession = async (view, bot, run, task) => {
    if (view?.subagent) spawned.push({ label: view.title, readOnly: !!view.readOnlyWorker, model: view.model?.model, at: log.sent.length });
    return origOpen(view, bot, run, task);
  };
  // Prompt over 4KB (old MAX_MESSAGE) with plugins enabled: must still run Cascade.
  await ws.send(chat, "hard bug fix " + "x".repeat(5000));
  await settle(ws);
  const cascadeRun = ws.state.runs.find((r) => r.chatId === chat);
  assert.equal(cascadeRun.router.held, undefined, "neither plugins nor 5KB prompt held Cascade back");
  assert.equal(cascadeRun.router.pattern, "cascade");
  assert.ok(spawned.every((s) => s.at >= 1 && s.readOnly === false), "only a writable repair, and only after the root's turn");
  const parentPrompt = log.sent.at(0)?.prompt ?? "";
  assert.doesNotMatch(parentPrompt, /Subagent:/, "the root's turn is the first one sent");
  assert.doesNotMatch(parentPrompt, /Botkins Router: cascade/, "no worker result note: the root is the one doing the work");
});

/** Frontier chat work that is neither long nor verifiable (a design question): Single, so a move of the root is weighed. */
const HARD_CHAT = { tierP: { fast: 0.02, balanced: 0.08, frontier: 0.9 }, reasoning: 0.8, code: 0.2, debugging: 0.1, tools: 0.1, complexity: 0.7 };
const hardChat = (body) =>
  /hard problem/.test(JSON.stringify(body.state ?? body))
    ? {
        answers: { tier: { type: "choice", choice: "frontier", probabilities: HARD_CHAT.tierP }, reasoning: { noul: HARD_CHAT.reasoning }, code: { noul: HARD_CHAT.code }, debugging: { noul: HARD_CHAT.debugging }, tools: { noul: HARD_CHAT.tools }, complexity: { noul: HARD_CHAT.complexity } },
        usage: { input_tokens: 200, output_tokens: 6 },
      }
    : byWords(body);

test("Fusion parity: a switch that pays moves the root, context window filters candidates & shows conservative router limit, and routed chats include balanced router guidance", async (t) => {
  const { ws } = setup(t, { answer: hardChat });
  const origModels = ws.providers.models.bind(ws.providers);
  ws.providers.models = async () =>
    (await origModels()).map((m) => ({
      ...m,
      contextWindow: m.id === "small-1" ? 32_000 : m.id === "mid-1" ? 128_000 : 200_000,
    }));
  await ws.setRouter({ enabled: true, pool });
  // Virtual router catalog entry exposes the conservative (smallest) pool contextWindow.
  const catalog = await ws.models();
  const routerModel = catalog.find((m) => m.provider === "botkins-router");
  assert.equal(routerModel.contextWindow, 32_000);

  // Routed chat gets concise balanced builder + orchestrator guidance; non-routed chat does not.
  const routedChat = ws.createChat("pip");
  const plainChat = ws.createChat("pip");
  await ws.setModel("chat", routedChat, routerChoice("lite"));
  const routedInstr = ws.instructionsFor(ws.chat(routedChat), ws.bot("pip"));
  const plainInstr = ws.instructionsFor(ws.chat(plainChat), ws.bot("pip"));
  assert.match(routedInstr, /## Botkins Router/);
  assert.match(routedInstr, /builder and an orchestrator/i);
  assert.match(routedInstr, /Do not dispatch trivial work/i);
  assert.doesNotMatch(plainInstr, /## Botkins Router/);

  // Keep-by-default (v2.3): no streak counter. A hard turn moves the root only when the switch pays. These test
  // models have no price, so a long context keeps the root (re-billing it blindly is never assumed to pay) ...
  await ws.send(routedChat, "simple greeting");
  await settle(ws);
  assert.equal(ws.chat(routedChat).router.tier, "fast");
  ws.chat(routedChat).context = { current: 20_000 };
  // Longer than keep.shortFollowUp, so the decision call runs (a short one would keep the plan: keep-plan).
  const longer = " Here is the full stack trace, the failing test and what I tried so far.".repeat(5);
  await ws.send(routedChat, "first hard problem." + longer);
  await settle(ws);
  assert.equal(ws.chat(routedChat).router.tier, "fast", "a long unpriced context keeps the sticky root warm");
  const kept = ws.state.runs.find((r) => r.chatId === routedChat);
  assert.equal(kept.router.kept.wanted, "frontier");
  assert.equal(kept.router.kept.unpriced, true);
  // ... and a short one moves it at once, with no second turn needed.
  ws.chat(routedChat).context = { current: 2_000 };
  await ws.send(routedChat, "second hard problem." + longer);
  await settle(ws);
  assert.equal(ws.chat(routedChat).router.tier, "frontier", "a cheap switch promoted the sticky root");
  assert.equal(ws.state.runs.find((r) => r.chatId === routedChat).router.boundary, "switch-pays");

  // Context window filtering: a sticky small-1 model breaks when active context exceeds 32k.
  ws.chat(routedChat).router = { choice: { provider: "copilot", model: "small-1" }, tier: "fast", level: "lite", boundary: 0 };
  ws.chat(routedChat).context = { current: 40_000 };
  await ws.send(routedChat, "simple follow-up in huge thread");
  await settle(ws);
  assert.notEqual(ws.chat(routedChat).router.choice.model, "small-1", "model whose context window is too small is skipped");
});

test("an attachment's needs filter a dispatched child's model: a picture never goes to a text-only model", async (t) => {
  const { ws, log } = setup(t, {
    answer: byWords,
    models: [
      { id: "small-1", name: "Small", capabilities: { supports: { vision: false, tool_calls: true } } },
      { id: "mid-1", name: "Mid", capabilities: { supports: { vision: false, tool_calls: true } } },
      { id: "see-1", name: "See", capabilities: { supports: { vision: true, tool_calls: true } } },
      { id: "big-1", name: "Big", capabilities: { supports: { vision: true, tool_calls: true } } },
    ],
    reply: async (entry, session) => {
      if (/look at it/.test(entry.prompt) && !/Subagent:/.test(entry.prompt)) {
        await session.tool("subagent_run", { async: false, task: "describe the picture briefly" });
        return "ok";
      }
    },
  });
  await ws.setRouter({ enabled: true, pool: [{ provider: "copilot", model: "small-1", tier: "fast" }, { provider: "copilot", model: "see-1", tier: "fast" }, { provider: "copilot", model: "mid-1", tier: "balanced" }, { provider: "copilot", model: "big-1", tier: "frontier" }] });
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, routerChoice("lite"));
  const pics = mkdtempSync(join(tmpdir(), "botkins-router-pic-"));
  t.after(() => rmSync(pics, { recursive: true, force: true }));
  const picture = join(pics, "screen.png");
  writeFileSync(picture, "png");
  await ws.send(chat, "look at it", { attachments: [picture] });
  await settle(ws);
  const child = log.sent.find((s) => /describe the picture/.test(s.prompt) && /Subagent:/.test(s.prompt));
  assert.ok(child);
  assert.ok(["see-1", "big-1"].includes(child.model), "a vision model took the child: " + child.model);
});

// ── router-multi-role: the engine with one model in several tiers ──────────────────────────────

/** A Router on a stub workspace whose workers only record what they were asked to run. */
function cascadeRig(pool, catalog) {
  const providers = new Map(["claude", "codex", "copilot"].map((id) => [id, { id, name: id, capabilities: {} }]));
  const env = { catalog, providers: { byId: providers, for: (c) => providers.get(c.provider), isEnabled: () => true }, holds: null, price: { cost: () => 1 } };
  const router = new Router({ state: { settings: { router: pool, decisionModel: null } }, saveSoon() {} });
  router.judgeWork = async () => ({ accepted: false, score: 1, notes: "" });
  const ran = [];
  const run1 = async (c, _body, role) => (ran.push({ model: c.entry.model, role, effort: effortFor("balanced", c.offered, { role }) }), "answer from " + c.entry.model);
  run1.live = () => true;
  run1.run = { route: [] };
  const record = () => ({ workers: [], spend: { input: 0, output: 0 } });
  return { router, env, ran, run1, record };
}

test("router-multi-role: Cascade never escalates from a model to the same model at the same effort", async () => {
  const flat = [{ provider: "claude", id: "big-1", name: "Big", available: true }];
  const solo = { enabled: true, pool: [{ provider: "claude", model: "big-1", tier: "balanced", roles: ["balanced", "frontier"] }] };
  const a = cascadeRig(solo, flat);
  const rec = a.record();
  const out = await a.router.cascade(solo, a.env, { chosen: { pattern: "cascade", required: "frontier" }, ctx: "do it", prompt: "do it", level: "balanced", run1: a.run1, record: rec });
  assert.equal(out, null, "nothing to escalate to: the parent answers alone");
  assert.equal(a.ran.length, 0, "no pointless draft and no same-model escalation");
  assert.equal(rec.pattern, "single");
  assert.equal(rec.fallback, "no-distinct-escalation");

  // The same model asked for more reasoning is a real escalation.
  const efforts = [{ provider: "claude", id: "big-1", name: "Big", available: true, efforts: ["low", "medium", "high"] }];
  const b = cascadeRig(solo, efforts);
  await b.router.cascade(solo, b.env, { chosen: { pattern: "cascade", required: "frontier" }, ctx: "x", prompt: "x", level: "balanced", run1: b.run1, record: b.record() });
  assert.deepEqual(b.ran.map((r) => [r.model, r.role]), [["big-1", "draft"], ["big-1", "escalate"]]);
  assert.ok(["low", "minimal", "medium", "high"].indexOf(b.ran[1].effort) > ["low", "minimal", "medium", "high"].indexOf(b.ran[0].effort), "the escalation asks for more effort");

  // With another frontier model in the pool, that one takes over.
  const two = { enabled: true, pool: [...solo.pool, { provider: "codex", model: "gpt-big", tier: "frontier" }] };
  const c = cascadeRig(two, [...flat, { provider: "codex", id: "gpt-big", name: "GPT Big", available: true }]);
  await c.router.cascade(two, c.env, { chosen: { pattern: "cascade", required: "frontier" }, ctx: "x", prompt: "x", level: "balanced", run1: c.run1, record: c.record() });
  assert.deepEqual(c.ran.map((r) => [r.model, r.role]), [["big-1", "draft"], ["gpt-big", "escalate"]]);
});

test("router-multi-role: a sticky model that is also Frontier meets frontier work, so the turn stays Single on it", () => {
  const pool = { enabled: true, pool: [{ provider: "claude", model: "big-1", tier: "balanced", roles: ["balanced", "frontier"] }, { provider: "claude", model: "mid-1", tier: "balanced" }] };
  const router = new Router({ state: { settings: { router: pool } } });
  const on = (model) => ({ router: { choice: { provider: "claude", model }, tier: "balanced", level: "balanced", boundary: 0 } });
  assert.equal(router.stickyTier(on("big-1")), "frontier");
  assert.equal(choosePattern(NEEDS_FRONTIER, "balanced", router.stickyTier(on("big-1"))).pattern, "single", "no escalation from Big to Big");
  assert.equal(router.stickyTier(on("mid-1")), "balanced", "a single-role model keeps the tier it was picked for");
  assert.equal(choosePattern(NEEDS_FRONTIER, "balanced", router.stickyTier(on("mid-1"))).pattern, "cascade");
});
