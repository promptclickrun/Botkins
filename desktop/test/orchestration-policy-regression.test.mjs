// Independent black-box regressions for provider-aware delegated-work choices. These tests observe
// the model and effort that real Workspace dispatch paths hand to provider stubs, and the traces
// they persist. No fixture imports implementation helpers from the orchestration policy.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { ModelProvider, ProviderSession, Providers } from "../desktop/providers/index.mjs";
import { routerChoice } from "../desktop/router.mjs";

const ASTRA = "gpt-6-astra";
const MINI = "gpt-6-astra-mini";
const OPUS = "claude-opus-5-5";
const NO_EFFORT = "plain-cobalt";
const DECISION_KEY = "sk-or-secret-regression-0123456789";

const catalog = (provider) => ({
  codex: [
    { id: ASTRA, name: "Astra", efforts: ["low", "high", "xhigh", "max"], available: true, tools: true },
    { id: MINI, name: "Astra Mini", efforts: ["low", "medium"], available: true, tools: true },
    { id: NO_EFFORT, name: "Cobalt", efforts: [], available: true, tools: true },
  ],
  claude: [{ id: OPUS, name: "Opus 5.5", efforts: ["high", "max"], available: true, tools: true }],
})[provider];

const baseRules = () => [
  { id: "test-astra", model: ASTRA, defaultEffort: "high", allowedEfforts: ["high", "xhigh"] },
  { id: "test-mini", model: MINI, defaultEffort: "low", allowedEfforts: ["low", "medium"] },
  { id: "test-opus", model: OPUS, defaultEffort: "high", allowedEfforts: ["high"] },
  { id: "test-no-effort", model: NO_EFFORT, defaultEffort: "xhigh", allowedEfforts: ["xhigh"] },
];

function scratch(t) {
  const root = process.env.BOTKINS_TEST_TMPDIR ?? tmpdir();
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "botkins-orchestration-regression-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const selected = (spec) => ({
  provider: spec.model.provider,
  model: spec.model.model,
  effort: spec.model.reasoningEffort,
});

function spoken(toolResult) {
  if (!toolResult || typeof toolResult !== "object" || toolResult.resultType !== "failure") return toolResult;
  throw new Error(toolResult.textResultForLlm);
}

class CaptureProvider extends ModelProvider {
  constructor(id) {
    super();
    this.id = id;
    this.name = id;
    this.opened = [];
    this.turns = [];
    this.scripts = new Map();
  }

  async status() {
    return { installed: true, connected: true, signIn: null, signOut: false };
  }

  async models() {
    return catalog(this.id).map((model) => ({ ...model, provider: this.id }));
  }

  script(sessionId, callback) {
    this.scripts.set(sessionId, callback);
  }

  async openSession(spec) {
    this.opened.push({ sessionId: spec.sessionId, spec, selection: selected(spec) });
    const provider = this;
    return new class extends ProviderSession {
      id = spec.sessionId;
      async send({ prompt }) {
        const callback = provider.scripts.get(spec.sessionId);
        provider.turns.push({ sessionId: spec.sessionId, prompt, spec, selection: selected(spec) });
        const text = callback ? await callback(spec, prompt) : `answered on ${provider.id}/${spec.model.model}`;
        return { text: text ?? "done" };
      }
      async currentModel() {
        return { model: spec.model.model, ...(spec.model.reasoningEffort && { reasoningEffort: spec.model.reasoningEffort }) };
      }
    }();
  }

  async deleteSession() {}
  async releaseSession() {}
  async suspend() {}
}

function providers() {
  const codex = new CaptureProvider("codex");
  const claude = new CaptureProvider("claude");
  return { codex, claude, registry: new Providers([codex, claude]) };
}

async function callTool(spec, name, args) {
  const tool = spec.tools.find((entry) => entry.name === name);
  assert.ok(tool, `missing ${name}`);
  const result = spoken(await tool.handler(args));
  if (typeof result !== "string") return result;
  try {
    return JSON.parse(result);
  } catch {
    return result;
  }
}

async function fixture(t, rules = baseRules()) {
  const dir = scratch(t);
  const captured = providers();
  const ws = new Workspace(join(dir, "data"), captured.registry, () => {});
  t.after(() => ws.close());
  ws.setPreferences({ harness: "provider", orchestrationRules: rules });
  await ws.setModel("global", null, { provider: "claude", model: OPUS, reasoningEffort: "max" });
  return { ...captured, ws, dir };
}

const settle = async (ws) => {
  for (let i = 0; i < 80; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    await Promise.all([...ws.active.values()].map((entry) => entry.done?.catch(() => {})));
  }
};

const traceModel = (trace) => typeof trace.model === "string"
  ? trace.model
  : trace.model?.provider && trace.model?.model
    ? `${trace.model.provider}/${trace.model.model}`
    : trace.model;

const traceEffort = (trace) => trace.effort ?? trace.reasoningEffort;
const traceCore = (trace) => ({ model: traceModel(trace), effort: traceEffort(trace), ruleIds: trace.ruleIds, source: trace.source });
const childTrace = (run, label) => run.agents.find((entry) => entry.name === label)?.orchestration;
const turnFor = (provider, body) => provider.turns.find((turn) => turn.prompt.includes(body));

function assertActual(provider, body, expected) {
  const turn = turnFor(provider, body);
  assert.ok(turn, `${provider.id} did not receive ${body}`);
  assert.deepEqual(turn.selection, expected, body);
  return turn;
}

function routerAnswers(body) {
  if (body.questions?.accept) return { answers: { accept: { noul: 0.2 } }, usage: { input_tokens: 40 } };
  const simple = { fast: 0.9, balanced: 0.08, frontier: 0.02 };
  return {
    answers: {
      tier: { type: "choice", choice: "fast", probabilities: simple },
      reasoning: { noul: 0.1 },
      code: { noul: 0.1 },
      debugging: { noul: 0.05 },
      tools: { noul: 0.2 },
      complexity: { noul: 0.1 },
    },
    usage: { input_tokens: 120, output_tokens: 5 },
  };
}

function enableRouter(ws) {
  ws.state.settings.decisionModel = { provider: "openrouter", model: "decision-fixture" };
  ws.coordinator.decisionEndpoint = () => ({ url: "https://decision.invalid/v1", headers: { authorization: `Bearer ${DECISION_KEY}` }, secrets: [DECISION_KEY] });
  ws.coordinator.fetch = async (_url, init) => ({ ok: true, status: 200, json: async () => routerAnswers(JSON.parse(init.body)) });
}

test("rules persist across restart, remain visible, and never mutate the main chat or direct-turn model", async (t) => {
  const { ws, dir, claude, codex } = await fixture(t);
  const main = ws.mainChat("pip");
  const direct = { provider: "claude", model: OPUS, reasoningEffort: "max" };
  await ws.setModel("chat", main, direct);
  const globalBefore = structuredClone(ws.state.settings.model);
  await ws.send(main, "direct main turn");

  const directTurn = claude.turns.find((entry) => entry.sessionId === main && entry.prompt.includes("direct main turn"));
  assert.ok(directTurn);
  assert.deepEqual(directTurn.selection, { provider: "claude", model: OPUS, effort: "max" });
  assert.deepEqual(ws.chat(main).model, direct);
  assert.deepEqual(ws.state.settings.model, globalBefore);
  assert.equal(ws.state.runs.find((run) => run.chatId === main).orchestration, undefined, "direct chat has no delegation policy trace");
  const visible = JSON.stringify({ instructions: directTurn.spec.instructions, context: directTurn.spec.context });
  assert.match(visible, /test-astra/);
  assert.match(visible, /gpt-6-astra/);

  ws.save();
  ws.close();
  const restartedProviders = providers();
  const again = new Workspace(join(dir, "data"), restartedProviders.registry, () => {});
  t.after(() => again.close());
  assert.deepEqual(again.state.settings.orchestrationRules, baseRules());
  assert.deepEqual(again.chat(main).model, direct);
  assert.deepEqual(again.state.settings.model, globalBefore);

  const delegated = again.createChat("pip");
  await again.setModel("chat", delegated, direct);
  restartedProviders.claude.script(delegated, async (spec) => {
    await callTool(spec, "subagent_run", {
      async: false,
      task: "restart policy child",
      label: "Restart child",
      model: `codex/${ASTRA}`,
    });
    return "delegated after restart";
  });
  await again.send(delegated, "run after restart");
  assertActual(restartedProviders.codex, "restart policy child", { provider: "codex", model: ASTRA, effort: "high" });
  const run = again.state.runs.find((entry) => entry.chatId === delegated);
  assert.deepEqual(traceCore(childTrace(run, "Restart child")), {
    model: `codex/${ASTRA}`,
    effort: "high",
    ruleIds: ["test-astra"],
    source: "rule",
  });
});

test("non-router parallel subagents keep per-worker provider/model/effort choices and clamp agent requests", async (t) => {
  const { ws, codex, claude } = await fixture(t);
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, { provider: "claude", model: OPUS, reasoningEffort: "max" });
  const bodies = [
    "parallel astra max",
    "parallel astra xhigh",
    "parallel astra default",
    "parallel mini different model",
    "parallel opus cross provider",
  ];
  claude.script(chat, async (spec) => {
    const output = await callTool(spec, "subagent_run", {
      async: false,
      tasks: [
        { task: bodies[0], label: "A max", model: `codex/${ASTRA}`, reasoning_effort: "max" },
        { task: bodies[1], label: "B allowed", model: `codex/${ASTRA}`, reasoning_effort: "xhigh" },
        { task: bodies[2], label: "C default", model: `codex/${ASTRA}` },
        { task: bodies[3], label: "D mini", model: `codex/${MINI}`, reasoning_effort: "medium" },
        { task: bodies[4], label: "E opus", model: `claude/${OPUS}`, reasoning_effort: "max" },
      ],
    });
    assert.equal(output.results.length, 5);
    return "parallel complete";
  });

  await ws.send(chat, "run parallel regressions");
  assertActual(codex, bodies[0], { provider: "codex", model: ASTRA, effort: "high" });
  assertActual(codex, bodies[1], { provider: "codex", model: ASTRA, effort: "xhigh" });
  assertActual(codex, bodies[2], { provider: "codex", model: ASTRA, effort: "high" });
  assertActual(codex, bodies[3], { provider: "codex", model: MINI, effort: "medium" });
  assertActual(claude, bodies[4], { provider: "claude", model: OPUS, effort: "high" });

  const run = ws.state.runs.find((entry) => entry.chatId === chat);
  assert.deepEqual([run.agents.filter((entry) => entry.orchestration).length, run.agents.length], [5, 5]);
  assert.deepEqual(
    ["A max", "B allowed", "C default", "D mini", "E opus"].map((label) => [traceModel(childTrace(run, label)), traceEffort(childTrace(run, label)), childTrace(run, label).source]),
    [
      [`codex/${ASTRA}`, "high", "rule"],
      [`codex/${ASTRA}`, "xhigh", "agent"],
      [`codex/${ASTRA}`, "high", "rule"],
      [`codex/${MINI}`, "medium", "agent"],
      [`claude/${OPUS}`, "high", "rule"],
    ],
  );
  assert.ok(childTrace(run, "A max").fallback, "the clamped max request is traced");
  assert.ok(childTrace(run, "E opus").fallback, "the clamped cross-provider request is traced");
  assert.deepEqual(ws.chat(chat).model, { provider: "claude", model: OPUS, reasoningEffort: "max" }, "the direct chat pin is unchanged");
});

test("specific scoped rules, later ties, unsupported effort, and unavailable preferences resolve safely", async (t) => {
  const rules = [
    { id: "test-provider", provider: "codex", defaultEffort: "medium", allowedEfforts: ["medium"] },
    { id: "test-family", family: "GPT-6-ASTRA", defaultEffort: "high", allowedEfforts: ["high"] },
    { id: "test-verify-first", model: ASTRA, role: "subagent", workType: "verify", defaultEffort: "high", allowedEfforts: ["high", "xhigh"] },
    { id: "test-verify-later", model: ASTRA, role: "subagent", workType: "verify", botId: "pip", defaultEffort: "xhigh", allowedEfforts: ["high", "xhigh"] },
    { id: "test-no-effort", model: NO_EFFORT, defaultEffort: "xhigh", allowedEfforts: ["xhigh"] },
    { id: "test-off-provider", model: MINI, role: "subagent", preferredModel: `claude/${OPUS}`, defaultEffort: "low", allowedEfforts: ["low", "medium"] },
  ];
  const { ws, codex, claude } = await fixture(t, rules);
  await ws.setModel("subagents", null, { provider: "codex", model: MINI, reasoningEffort: "low" });
  await ws.setProviderEnabled("claude", false);
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, { provider: "codex", model: MINI, reasoningEffort: "low" });
  codex.script(chat, async (spec) => {
    const output = await callTool(spec, "subagent_run", {
      async: false,
      tasks: [
        { task: "later scoped default", label: "Scoped default", model: `codex/${ASTRA}`, work_type: "verify" },
        { task: "allowed agent choice", label: "Agent choice", model: `codex/${ASTRA}`, reasoning_effort: "high", work_type: "verify" },
        { task: "model without reasoning support", label: "No effort", model: `codex/${NO_EFFORT}`, reasoning_effort: "xhigh" },
        { task: "disabled preferred provider", label: "Unavailable" },
      ],
    });
    assert.equal(output.results.length, 4);
    return "resolved";
  });

  await ws.send(chat, "resolve precedence regressions");
  assertActual(codex, "later scoped default", { provider: "codex", model: ASTRA, effort: "xhigh" });
  assertActual(codex, "allowed agent choice", { provider: "codex", model: ASTRA, effort: "high" });
  assertActual(codex, "model without reasoning support", { provider: "codex", model: NO_EFFORT, effort: undefined });
  assertActual(codex, "disabled preferred provider", { provider: "codex", model: MINI, effort: "low" });
  assert.equal(turnFor(claude, "disabled preferred provider"), undefined, "disabled provider never receives a session");

  const run = ws.state.runs.find((entry) => entry.chatId === chat);
  assert.deepEqual(childTrace(run, "Scoped default").ruleIds, ["test-provider", "test-family", "test-verify-first", "test-verify-later"]);
  assert.equal(traceEffort(childTrace(run, "Scoped default")), "xhigh");
  assert.equal(traceEffort(childTrace(run, "Agent choice")), "high");
  assert.equal(traceEffort(childTrace(run, "No effort")), undefined);
  assert.ok(childTrace(run, "No effort").fallback, "dropping unsupported effort is traced");
  assert.ok(childTrace(run, "Unavailable").fallback, "disabled preferred model is traced");
  assert.deepEqual(childTrace(run, "Unavailable").ruleIds, ["test-provider", "test-family", "test-off-provider"]);
});

test("a person-pinned task may override owner rules while the same model pin from an agent remains constrained", async (t) => {
  const { ws, claude } = await fixture(t);
  const model = { provider: "claude", model: OPUS, reasoningEffort: "max" };
  const ownerId = ws.tasks.save({ title: "Owner override", botId: "scout", status: "later", model }, "person");
  ws.tasks.start(ownerId);
  await settle(ws);
  const ownerRun = ws.state.runs.find((run) => run.taskId === ownerId);
  assert.equal(ws.tasks.get(ownerId).createdBy, "person");
  assert.deepEqual(ownerRun.dispatchModel, model);
  assert.equal(ownerRun.orchestration?.source, "owner");
  assert.equal(ownerRun.orchestration?.effort, "max");
  assertActual(claude, "Owner override", { provider: "claude", model: OPUS, effort: "max" });

  const creator = ws.createChat("pip");
  await ws.setModel("chat", creator, model);
  let agentTaskId;
  claude.script(creator, async (spec) => {
    if (agentTaskId) return "task already made";
    const made = await callTool(spec, "task_create", {
      title: "Agent constrained pin",
      bot: "Scout",
      status: "later",
      model: `claude/${OPUS}`,
      reasoning_effort: "max",
    });
    agentTaskId = made.id;
    return "task made";
  });
  await ws.send(creator, "make an agent task");
  assert.equal(ws.tasks.get(agentTaskId).createdBy, "pip", "a task tool call cannot claim owner provenance");
  ws.tasks.start(agentTaskId);
  await settle(ws);
  const agentRun = ws.state.runs.find((run) => run.taskId === agentTaskId);
  assert.ok(agentRun, "the agent-created task started");
  assert.notEqual(agentRun.orchestration?.source, "owner");
  assert.equal(agentRun.orchestration?.effort, "high");
  assert.ok(agentRun.orchestration?.fallback);
  assertActual(claude, "Agent constrained pin", { provider: "claude", model: OPUS, effort: "high" });
  assert.deepEqual(ws.bot("scout").model, undefined, "task dispatch never writes the assignee's model");
});

test("project access gates teammate dispatch; an enabled teammate gets the matching cross-provider rule", async (t) => {
  const rules = [
    ...baseRules(),
    { id: "scout-teammate", role: "teammate", botId: "scout", preferredModel: `codex/${ASTRA}`, defaultEffort: "high", allowedEfforts: ["high", "xhigh"] },
  ];
  const { ws, codex, claude } = await fixture(t, rules);
  ws.setPreferences({ access: { allBots: false } });
  const projectId = ws.projects.create({ name: "Policy regression" });
  ws.access.setBotAccess("pip", { projects: [projectId] });
  ws.access.setBotAccess("scout", { projects: [] });
  const chat = ws.createChat("pip");
  ws.projects.setChatProject(chat, projectId);
  await ws.setModel("chat", chat, { provider: "claude", model: OPUS, reasoningEffort: "max" });
  let denied;
  claude.script(chat, async (spec) => {
    try {
      await callTool(spec, "ask_teammate", { teammate: "Scout", message: "project teammate policy" });
    } catch (error) {
      denied = error.message;
    }
    return "asked";
  });

  await ws.send(chat, "ask while disabled");
  assert.ok(denied, "Scout without project access is refused");
  assert.equal(turnFor(codex, "project teammate policy"), undefined);
  const blockedRun = ws.state.runs.find((run) => run.chatId === chat);
  assert.equal(Boolean(blockedRun.teamwork?.some((entry) => entry.orchestration)), false);

  ws.access.setBotAccess("scout", { projects: [projectId] });
  await ws.send(chat, "ask after grant");
  assertActual(codex, "project teammate policy", { provider: "codex", model: ASTRA, effort: "high" });
  const enabledRun = ws.state.runs.findLast((run) => run.chatId === chat && run.teamwork?.length);
  assert.ok(enabledRun?.teamwork, "the granted teammate ask is recorded");
  const ask = enabledRun.teamwork.find((entry) => entry.botId === "scout" && entry.orchestration);
  assert.ok(ask);
  assert.equal(traceModel(ask.orchestration), `codex/${ASTRA}`);
  assert.equal(traceEffort(ask.orchestration), "high");
  assert.deepEqual([...ask.orchestration.ruleIds].sort(), ["test-opus", "scout-teammate", "test-astra"].sort());
});

test("a pipeline stage applies stage-role and workType rules at the actual provider boundary", async (t) => {
  const rules = [
    ...baseRules(),
    { id: "stage-verify", role: "pipeline", workType: "verify", botId: "scout", preferredModel: `codex/${MINI}`, defaultEffort: "medium", allowedEfforts: ["medium"] },
  ];
  const { ws, codex } = await fixture(t, rules);
  const pipeline = ws.pipelines.save({
    name: "Provider policy stage",
    stages: [
      { name: "Verify", mappedStatus: "working", entryAction: { kind: "run", actor: "assignee", prompt: "Verify." }, exitGate: { kind: "auto" } },
    ],
  });
  const taskId = ws.tasks.save({ title: "Pipeline policy", botId: "scout", status: "later", pipelineId: pipeline.id });
  ws.tasks.start(taskId);
  await settle(ws);

  const turn = assertActual(codex, "Stage 1 of 1: Verify", { provider: "codex", model: MINI, effort: "medium" });
  assert.ok(turn.prompt.includes("Pipeline policy"));
  const run = ws.state.runs.find((entry) => entry.taskId === taskId);
  assert.equal(traceModel(run.orchestration), `codex/${MINI}`);
  assert.equal(traceEffort(run.orchestration), "medium");
  assert.deepEqual([...run.orchestration.ruleIds].sort(), ["test-opus", "stage-verify", "test-mini"].sort());
});

test("routed delegated work uses policy choices while the router-selected parent chat stays unchanged", async (t) => {
  const { ws, codex } = await fixture(t, [
    { id: "routed-astra", model: ASTRA, role: "subagent", defaultEffort: "high", allowedEfforts: ["high", "xhigh"] },
  ]);
  enableRouter(ws);
  await ws.setRouter({
    enabled: true,
    pool: [
      { provider: "codex", model: ASTRA, tier: "fast" },
      { provider: "codex", model: MINI, tier: "balanced" },
      { provider: "claude", model: OPUS, tier: "frontier" },
      { provider: "claude", model: OPUS, tier: "reviewer" },
    ],
  });
  const chat = ws.createChat("pip");
  const router = routerChoice("lite");
  await ws.setModel("chat", chat, router);
  codex.script(chat, async (spec) => {
    await callTool(spec, "subagent_run", { async: false, task: "router child policy", label: "Routed child" });
    return "routed parent complete";
  });

  await ws.send(chat, "route a simple child");
  await settle(ws);
  const parentTurn = codex.turns.find((entry) => entry.sessionId === chat && entry.prompt.includes("route a simple child"));
  assert.ok(parentTurn);
  assert.equal(parentTurn.selection.model, ASTRA);
  assert.notEqual(parentTurn.selection.effort, "high", "the rule is not a global model default for the direct parent");
  assert.deepEqual(ws.chat(chat).model, router);

  const childTurn = assertActual(codex, "router child policy", { provider: "codex", model: ASTRA, effort: "high" });
  assert.notEqual(childTurn.sessionId, chat);
  const run = ws.state.runs.find((entry) => entry.chatId === chat);
  const trace = childTrace(run, "Routed child");
  assert.equal(traceModel(trace), `codex/${ASTRA}`);
  assert.equal(traceEffort(trace), "high");
  assert.deepEqual(trace.ruleIds, ["routed-astra"]);
  assert.equal(run.orchestration, undefined, "the direct routed parent is not rewritten by delegation rules");
});
