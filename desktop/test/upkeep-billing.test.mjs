// Who paid for background upkeep (#1347): the provider that served each run decides, through the real
// runnerFor and harness, and a run without one is never shown as API-key spend.
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readPersistedWorkspace, Workspace } from "./starter.mjs";
import { ModelProvider, Providers } from "../desktop/providers/index.mjs";
import { CopilotProvider } from "../desktop/providers/copilot/index.mjs";
import { normalizeRunModel, servedRunModel } from "../desktop/run-model.mjs";
import { runCost, usageReport } from "../desktop/usage.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";

const MODEL = { copilot: "gemini-4-neon", codex: "gpt-6-luna", claude: "claude-opus-5-5", openrouter: "vendor/model-1" };
const PASS = { id: "dream", tools: "none" };

/** A workspace whose plans and key provider run in the Copilot harness, over a fake SDK client. */
function setup(t, { usage = {}, reply = async () => ({ data: { content: '{"candidates":[]}' } }) } = {}) {
  const fake = fakeClient(async (_id, _options, session) => {
    session.emit({ type: "assistant.usage", data: { inputTokens: 1000, outputTokens: 100, ...usage } });
    return reply(session);
  });
  const copilot = new CopilotProvider({ connect: fake.client });
  const plain = (id, extra) => Object.assign(new ModelProvider(), { id, name: id, ...extra });
  const dir = join(tempDir(t), "data");
  const ws = new Workspace(dir, new Providers([copilot, plain("codex"), plain("claude"), plain("openrouter", { apiFor: () => "completions" })]), () => {});
  Object.assign(ws.state.settings, { harness: "copilot", harnessPicked: true });
  ws.state.settings.pricing = { overrides: Object.fromEntries(Object.values(MODEL).map((id) => [id, { input: 1, output: 2 }])) };
  ws.prices.apply(ws.state.settings.pricing.overrides);
  t.after(() => { ws.upkeep.close(); copilot.stop(); return ws.harness.stop(); });
  const ask = async (model) => (await ws.upkeep.runPassModel({ botId: null, pass: PASS, model }, { prompt: "Fixture" })).run;
  return { ws, dir, ask };
}

test("each upkeep run is billed as the provider that served it", async (t) => {
  const { ws, ask } = setup(t);
  for (const [provider, billing] of [["codex", "plan"], ["claude", "plan"], ["openrouter", "api"]]) {
    const run = await ask({ provider, model: MODEL[provider] });
    assert.deepEqual(run.model, { provider, model: MODEL[provider], harness: "copilot" });
    assert.equal(run.usage.billing, billing, provider);
    assert.ok(run.usage.apiCost > 0, "the API price stays visible");
    assert.equal(runCost(run), billing === "api" ? run.usage.apiCost : null, provider + ": only a key is charged");
  }
  const report = usageReport(ws.state, { days: 1 });
  assert.equal(report.totals.billing.plan.turns, 2);
  assert.equal(report.totals.billing.api.turns, 1);
  assert.equal(report.totals.billing.unknown, undefined);
});

test("upkeep on GitHub Copilot is billed in credits, also when a bare model id chose it", async (t) => {
  const { ask } = setup(t, { usage: { copilotUsage: { totalNanoAiu: 2e9 } } });
  for (const model of [{ provider: "copilot", model: MODEL.copilot }, { model: MODEL.copilot }, MODEL.copilot]) {
    const run = await ask(model);
    assert.equal(run.model.provider, "copilot");
    assert.equal(run.usage.billing, "credits");
    assert.equal(run.usage.aiCredits, 2);
    assert.equal(runCost(run), 0.02);
  }
});

test("upkeep that fails over to another provider's model is billed as that provider", async (t) => {
  const { ws, ask } = setup(t);
  const tier = { tier: "balanced" };
  ws.state.settings.router = { enabled: true, preferPlan: false, pool: [{ provider: "openrouter", model: MODEL.openrouter, ...tier }, { provider: "codex", model: MODEL.codex, ...tier }] };
  const router = { provider: "botkins-router", model: "router", reasoningEffort: "balanced" };
  const first = await ask(router);
  assert.equal(first.model.provider, "openrouter");
  assert.equal(first.usage.billing, "api");
  ws.holds.record("quota", { provider: "openrouter", model: MODEL.openrouter }, { reason: "Fixture" });
  const second = await ask(router);
  assert.deepEqual(second.model, { provider: "codex", model: MODEL.codex, harness: "copilot" });
  assert.equal(second.usage.billing, "plan");
  assert.equal(runCost(second), null);
});

test("recordApiUsage bills the provider that answered, and unknown when nobody names one", async (t) => {
  const { ws } = setup(t);
  const record = async (id, model, usage) => {
    let run;
    ws.upkeep.registerPass({ id, scopes: ["owner"], model, run: async (ctx) => { ({ run } = ctx.recordApiUsage({ inputTokens: 1000, outputTokens: 100, ...usage })); return null; } });
    const result = await ws.upkeep.runPass(id, { force: true });
    assert.equal(result.ok, true);
    return run;
  };
  const moved = await record("moved", { provider: "openrouter", model: MODEL.openrouter }, { provider: "codex", model: MODEL.codex });
  assert.deepEqual(moved.model, { provider: "codex", model: MODEL.codex });
  assert.equal(moved.usage.billing, "plan");
  const bare = await record("bare", { model: MODEL.codex }, { model: MODEL.codex, cost: 0.5 });
  assert.equal(bare.usage.billing, "unknown");
  assert.equal(runCost(bare), null, "nothing is shown as billed");
  assert.ok(bare.usage.apiCost > 0);
});

const importRuns = (state) => state.runs.filter((run) => run.upkeep === "memory-import");
const summary = (text = "- I use Linux workstations.") => ({ mode: "summary", text });

test("a memory import's run reaches Usage billed as the provider that served it, and survives a restart", async (t) => {
  const usage = {};
  const { ws, dir } = setup(t, { usage });
  const served = [["codex", "plan"], ["claude", "plan"], ["openrouter", "api"], ["copilot", "credits"]];
  for (const [provider, billing] of served) {
    if (provider === "copilot") usage.copilotUsage = { totalNanoAiu: 2e9 };
    ws.state.settings.upkeepModel = { provider, model: MODEL[provider] };
    await ws.memoryImport.parse("pip", summary());
    const run = importRuns(ws.state).at(-1);
    assert.equal(run.status, "Done");
    assert.deepEqual(run.model, { provider, model: MODEL[provider], harness: "copilot" });
    assert.equal(run.usage.billing, billing, provider);
    assert.equal(run.usage.input, 1000);
    assert.equal(run.usage.output, 100);
    assert.equal(run.usage.apiCost, 0.0012, "the API price stays visible");
    assert.equal(runCost(run), { plan: null, api: 0.0012, credits: 0.02 }[billing]);
  }
  assert.equal(ws.upkeep.dailySpendUsd("pip"), 0.0048, "each run is counted once in the bot's day");
  ws.close();
  const reopened = new Workspace(dir, fakeClient().client, () => {});
  t.after(() => reopened.close());
  for (const state of [reopened.state, readPersistedWorkspace(dir)]) {
    assert.equal(importRuns(state).length, served.length, "one run per import");
    const { totals } = usageReport(state, { days: 1 });
    assert.equal(totals.turns, served.length);
    assert.equal(totals.input, 4000);
    assert.equal(totals.output, 400);
    assert.deepEqual(Object.fromEntries(Object.entries(totals.billing).map(([kind, { turns }]) => [kind, turns])), { plan: 2, api: 1, credits: 1 });
  }
});

test("an import that fails or is cancelled after using tokens is recorded once", async (t) => {
  let settle;
  const { ws } = setup(t, { reply: () => settle() });
  ws.state.settings.upkeepModel = { provider: "openrouter", model: MODEL.openrouter };
  settle = async () => { throw new Error("Fixture failure quoting the prompt"); };
  await assert.rejects(ws.memoryImport.parse("pip", summary()), /Fixture failure/);
  const operationId = "11111111-2222-4333-8444-555555555555";
  settle = async () => { ws.memoryImport.cancel("pip", operationId); return { data: { content: "" } }; };
  await assert.rejects(ws.memoryImport.parse("pip", { ...summary(), operationId }));
  const [failed, stopped, ...more] = importRuns(ws.state);
  assert.equal(more.length, 0);
  assert.deepEqual([failed.status, stopped.status], ["Failed", "Stopped"]);
  assert.doesNotMatch(JSON.stringify(failed), /quoting/, "a provider's words can hold the import, so they are not kept");
  for (const run of [failed, stopped]) assert.equal(runCost(run), 0.0012);
  assert.equal(usageReport(ws.state, { days: 1 }).totals.turns, 2);
});

test("an import cancelled before its prompt is sent records nothing", async (t) => {
  const { ws } = setup(t);
  ws.state.settings.upkeepModel = { provider: "codex", model: MODEL.codex };
  await assert.rejects(ws.memoryImport.askExtractionModel("pip", { prompt: "Fixture", signal: AbortSignal.abort() }), /cancelled/);
  assert.equal(importRuns(ws.state).length, 0);
});

test("an import cut off by closing Botkins is saved with the tokens it had used", async (t) => {
  let started, release;
  const running = new Promise((resolve) => (started = resolve));
  const { ws, dir } = setup(t, { reply: () => new Promise((resolve) => { release = () => resolve({ data: { content: "" } }); started(); }) });
  ws.state.settings.upkeepModel = { provider: "openrouter", model: MODEL.openrouter };
  const parsing = assert.rejects(ws.memoryImport.parse("pip", summary()));
  await running;
  ws.close();
  release();
  await parsing;
  assert.equal(importRuns(ws.state).length, 1, "the late reply does not record it again");
  const [run, ...more] = importRuns(readPersistedWorkspace(dir));
  assert.equal(more.length, 0);
  assert.equal(run.status, "Stopped");
  assert.equal(run.usage.apiCost, 0.0012);
});

const upkeepRuns = (state) => state.runs.filter((run) => run.upkeep === "fixture");

/** Starts a real upkeep pass and resolves once its model has used tokens and is still answering. */
async function passInFlight(t) {
  let started, settle;
  const running = new Promise((resolve) => (started = resolve));
  let session;
  const fixture = setup(t, { reply: (live) => new Promise((resolve, reject) => { session = live; settle = { resolve, reject }; started(); }) });
  const model = { provider: "openrouter", model: MODEL.openrouter };
  fixture.ws.upkeep.registerPass({ id: "fixture", scopes: ["owner"], model, run: async (ctx) => { await ctx.askModel({ prompt: "Fixture" }); return null; } });
  const pass = fixture.ws.upkeep.runPass("fixture", { force: true });
  await running;
  return { ...fixture, pass, session, settle };
}

test("an upkeep pass cut off by closing Botkins is saved once with the tokens it had used", async (t) => {
  for (const late of ["reply", "error"]) {
    const { ws, dir, pass, settle } = await passInFlight(t);
    ws.close();
    if (late === "reply") settle.resolve({ data: { content: "{}" } });
    else settle.reject(new Error("Fixture failure"));
    assert.equal((await pass).status, "stopped");
    assert.equal(upkeepRuns(ws.state).length, 1, `a late ${late} does not record it again`);
    assert.equal(ws.upkeep.dailySpendUsd(null), 0.0012, `a late ${late} does not count its spend again`);
    const reopened = new Workspace(dir, fakeClient().client, () => {});
    t.after(() => reopened.close());
    assert.equal(reopened.upkeep.dailySpendUsd(null), 0.0012);
    for (const state of [reopened.state, readPersistedWorkspace(dir)]) {
      assert.equal(upkeepRuns(state).length, 1, "there after a restart");
      const [run] = upkeepRuns(state);
      assert.deepEqual([run.status, run.ending, run.reason], ["Stopped", "stopped", "cancelled"]);
      assert.deepEqual([run.usage.input, run.usage.output, run.usage.billing, run.usage.apiCost], [1000, 100, "api", 0.0012]);
      assert.equal(usageReport(state, { days: 1 }).totals.turns, 1);
    }
  }
});

test("tokens a stopped pass reports while Botkins is still closing are kept on its one run", async (t) => {
  const { ws, dir, pass, session, settle } = await passInFlight(t);
  // The app stops upkeep and saves, then waits for the providers before it closes the workspace.
  ws.upkeep.close();
  ws.flushSave();
  assert.equal(upkeepRuns(readPersistedWorkspace(dir)).length, 1, "already saved, in case the wait is cut short");
  session.emit({ type: "assistant.usage", data: { inputTokens: 500, outputTokens: 50 } });
  settle.reject(new Error("Fixture abort"));
  await pass;
  ws.close();
  const [run, ...more] = upkeepRuns(readPersistedWorkspace(dir));
  assert.equal(more.length, 0);
  assert.equal(run.status, "Stopped");
  assert.deepEqual([run.usage.input, run.usage.output, run.usage.apiCost], [1500, 150, 0.0018]);
  assert.equal(ws.upkeep.dailySpendUsd(null), 0.0018);
});

test("an upkeep pass closed before its prompt is sent gains no usage", async (t) => {
  const { ws, dir } = setup(t);
  const runnerFor = ws.runnerFor.bind(ws);
  let opening, open;
  const waiting = new Promise((resolve) => (opening = resolve));
  ws.runnerFor = async (model) => { opening(); await new Promise((resolve) => (open = resolve)); return runnerFor(model); };
  ws.upkeep.registerPass({ id: "fixture", scopes: ["owner"], model: { provider: "openrouter", model: MODEL.openrouter }, run: async (ctx) => { await ctx.askModel({ prompt: "Fixture" }); return null; } });
  const pass = ws.upkeep.runPass("fixture", { force: true });
  await waiting;
  ws.close();
  open();
  assert.equal((await pass).status, "stopped");
  assert.equal(upkeepRuns(readPersistedWorkspace(dir)).length, 0);
  for (const run of upkeepRuns(ws.state)) assert.equal(runCost(run) || run.usage.input || run.usage.output, 0);
  assert.equal(ws.upkeep.dailySpendUsd(null), 0);
});

test("a run that can't be saved does not keep Botkins from closing", async (t) => {
  const { ws, pass, settle } = await passInFlight(t);
  ws.upkeep.saveState = () => { throw Object.assign(new Error("Fixture disk full"), { code: "ENOSPC" }); };
  ws.close();
  assert.equal(ws.sqlite.closed, true);
  settle.resolve({ data: { content: "{}" } });
  assert.equal((await pass).status, "stopped");
});

test("a harness's connection name is never taken for a provider", () => {
  const hosted = { model: { model: "m", source: "botkins-claude" } };
  assert.deepEqual(servedRunModel({ hosted, via: "botkins", choice: { provider: "claude", model: "m" } }, "m"), { provider: "claude", model: "m", harness: "botkins" });
  assert.equal(servedRunModel({ hosted, via: "botkins" }, { model: "m" }).provider, undefined);
  assert.equal(normalizeRunModel({ provider: "botkins-router", model: "router" }).provider, undefined, "the router serves nothing itself");
});

test("stored upkeep runs with no provider are repaired when the workspace opens, and stay repaired", async (t) => {
  const { ws, dir } = setup(t);
  const time = Date.now() - 1000;
  const usage = { model: MODEL.codex, input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, billing: "api", apiCost: 0.0012, priced: true, cost: 0.0012, requestCount: 1 };
  const stored = (id, model) => ({ id, botId: "pip", upkeep: "dream", trigger: "upkeep", title: "Upkeep: dream", model, time, finished: time, status: "Done", usage: { ...usage } });
  ws.state.runs.push(stored("upkeep-old", { model: MODEL.codex }), stored("upkeep-key", { model: MODEL.openrouter, provider: "openrouter" }));
  ws.save();
  const reopened = new Workspace(dir, fakeClient().client, () => {});
  t.after(() => reopened.upkeep.close());
  for (const runs of [reopened.state.runs, readPersistedWorkspace(dir).runs]) {
    const old = runs.find((run) => run.id === "upkeep-old");
    assert.equal(old.usage.billing, "unknown");
    assert.equal(old.usage.cost, undefined);
    assert.equal(old.usage.apiCost, 0.0012);
    assert.equal(runs.find((run) => run.id === "upkeep-key").usage.cost, 0.0012, "a real key keeps its charge");
  }
  const api = usageReport(reopened.state, { days: 1, billing: "api" });
  assert.equal(api.totals.turns, 1);
  assert.equal(api.totals.billing.unknown, undefined);
  assert.equal(usageReport(reopened.state, { days: 1, billing: "unknown" }).totals.cost, 0);
});
