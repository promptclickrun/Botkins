// A model runs out of quota or its provider signs out: the hold ledger remembers it (6 hours, or
// 24 hours then 30 days) across restarts, and the turn goes on once on the backup model when one is
// set and can do what the turn uses (desktop/providers/failover.mjs, desktop/workspace.mjs retryHeld).
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { ModelProvider, ProviderSession, Providers } from "../desktop/providers/index.mjs";
import {
  ModelHolds,
  QUOTA_HOLD_MS,
  SIGNED_OUT_HOLD_MS,
  SIGNED_OUT_STRETCH_MS,
  capabilityParity,
  hasImages,
  holdKindOf,
  normalizeBackup,
  turnNeeds,
} from "../desktop/providers/failover.mjs";

const HOUR = 60 * 60 * 1000;
const temp = (t, prefix = "botkins-failover-") => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// ── What went wrong ─────────────────────────────────────────────────────────────────────────────

test("quota and rate limits are 'quota', sign-outs are 'signed_out', and nothing else is either", () => {
  for (const error of [
    Object.assign(new Error("Request failed"), { status: 429 }),
    new Error("429 Too Many Requests"),
    new Error("You exceeded your current quota, please check your plan and billing details."),
    new Error("Rate limit reached for gpt-x in organization"),
    new Error("You've hit your usage limit. Try again later."),
    Object.assign(new Error("x"), { data: { errorType: "rate_limit", statusCode: 429 } }),
    Object.assign(new Error("x"), { code: "insufficient_quota" }),
    new Error("RESOURCE_EXHAUSTED: quota"),
  ]) assert.equal(holdKindOf(error), "quota", error.message);
  for (const error of [
    Object.assign(new Error("Request failed"), { status: 401 }),
    new Error("Claude isn't signed in. Open Settings › Model providers and sign in to Claude."),
    new Error("authentication_error: invalid x-api-key"),
    new Error("Your refresh token has expired"),
    new Error("The OAuth token was revoked"),
    Object.assign(new Error("x"), { data: { errorType: "authentication_error" } }),
  ]) assert.equal(holdKindOf(error), "signed_out", error.message);
  for (const error of [new Error("Provider finish_reason: content_filter"), new Error("session disconnected"), new Error("ECONNRESET"), new Error("Provider stopped with: MAX_TOKENS")])
    assert.equal(holdKindOf(error), null, error.message);
});

test("a rate limit never counts as a sign-out, even with sign-in words in it", () => {
  assert.equal(holdKindOf(Object.assign(new Error("401-like: unauthorized burst"), { status: 429 })), "quota");
  assert.equal(holdKindOf(new Error("Too many requests while signed in; rate limit")), "quota");
});

// ── The ledger ──────────────────────────────────────────────────────────────────────────────────

test("a quota holds the model 6 hours; a sign-out holds the provider 24 hours, then 30 days on a repeat", (t) => {
  let now = 1_000_000;
  const file = join(temp(t), "model-holds.json");
  const holds = new ModelHolds(file, { now: () => now });
  const quota = holds.record("quota", { provider: "codex", model: "gpt" });
  assert.equal(quota.until - quota.since, QUOTA_HOLD_MS);
  assert.equal(QUOTA_HOLD_MS, 6 * HOUR);
  assert.ok(holds.heldFor({ provider: "codex", model: "gpt" }));
  assert.equal(holds.heldFor({ provider: "codex", model: "other" }), null, "a quota holds one model");

  const first = holds.record("signed_out", { provider: "claude", model: "opus" });
  assert.equal(first.until - first.since, SIGNED_OUT_HOLD_MS);
  assert.equal(SIGNED_OUT_HOLD_MS, 24 * HOUR);
  assert.ok(holds.heldFor({ provider: "claude", model: "sonnet" }), "a sign-out holds the whole provider");
  now += SIGNED_OUT_HOLD_MS + 1;
  assert.equal(holds.heldFor({ provider: "claude", model: "opus" }), null);
  const again = holds.record("signed_out", { provider: "claude", model: "opus" });
  assert.equal(again.until - again.since, SIGNED_OUT_STRETCH_MS);
  assert.equal(SIGNED_OUT_STRETCH_MS, 30 * 24 * HOUR);
  assert.equal(again.stretched, true);
});

test("a good turn or a sign-in in between starts a sign-out at 24 hours again", (t) => {
  let now = 0;
  const holds = new ModelHolds(join(temp(t), "h.json"), { now: () => now });
  holds.record("signed_out", { provider: "claude", model: "opus" });
  holds.succeeded({ provider: "claude", model: "opus" });
  assert.equal(holds.record("signed_out", { provider: "claude", model: "opus" }).until - now, SIGNED_OUT_HOLD_MS);
  holds.signedIn("claude");
  now += 1000;
  assert.equal(holds.record("signed_out", { provider: "claude", model: "opus" }).until - now, SIGNED_OUT_HOLD_MS);
});

test("repeated rate limits never escalate into a sign-out hold", (t) => {
  const holds = new ModelHolds(join(temp(t), "h.json"));
  for (let i = 0; i < 5; i++) holds.record("quota", { provider: "codex", model: "gpt" });
  const list = holds.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].kind, "quota");
  assert.equal(list[0].strikes, 5);
  assert.ok(list[0].until - list[0].since <= QUOTA_HOLD_MS);
});

test("holds are written atomically and read again after a restart, each kind apart", (t) => {
  let now = 5_000;
  const dir = temp(t);
  const file = join(dir, "model-holds.json");
  const holds = new ModelHolds(file, { now: () => now });
  holds.record("quota", { provider: "codex", model: "gpt" });
  holds.record("signed_out", { provider: "claude", model: "opus" });
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".tmp")), [], "no temp file left behind");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(saved.holds.map((h) => h.kind).sort(), ["quota", "signed_out"]);

  const restarted = new ModelHolds(file, { now: () => now });
  assert.equal(restarted.heldFor({ provider: "codex", model: "gpt" })?.kind, "quota");
  assert.equal(restarted.heldFor({ provider: "claude", model: "x" })?.kind, "signed_out");
  now += QUOTA_HOLD_MS + 1;
  const later = new ModelHolds(file, { now: () => now });
  assert.equal(later.heldFor({ provider: "codex", model: "gpt" }), null, "a quota hold ends");
  assert.ok(later.heldFor({ provider: "claude", model: "x" }), "the sign-out still holds");
});

test("a damaged ledger reads as empty, and clear() removes one hold by its key", (t) => {
  const file = join(temp(t), "model-holds.json");
  writeFileSync(file, "{not json");
  const holds = new ModelHolds(file);
  assert.deepEqual(holds.list(), []);
  holds.record("quota", { provider: "codex", model: "gpt" });
  holds.record("quota", { provider: "codex", model: "mini" });
  assert.equal(holds.clear("model:codex/gpt").length, 1);
  assert.throws(() => holds.clear("model:codex/gpt"), /no hold/);
  assert.ok(existsSync(file));
});

// ── Capability parity and the backup's thinking level ───────────────────────────────────────────

test("parity compares only what the turn uses", () => {
  const plain = { id: "small", name: "Small", available: true, tools: true, vision: false };
  // The turn has tools and files but no pictures: a backup without vision is fine.
  assert.equal(capabilityParity(turnNeeds({ tools: ["wiki_read"], images: false }), plain).ok, true);
  // Unused global tools differ: no browser in this turn, so a provider without tool support for it doesn't matter.
  assert.equal(capabilityParity(turnNeeds({ tools: ["memory_read"] }), plain, { capabilities: {} }).ok, true);
});

test("parity refuses with a sentence that names what is missing", () => {
  const blind = { id: "small", name: "Small", available: true, tools: true, vision: false };
  const refused = capabilityParity(turnNeeds({ tools: ["x"], images: true }), blind);
  assert.equal(refused.ok, false);
  assert.match(refused.message, /^Small can't stand in: this turn needs pictures\.$/);

  const noTools = { id: "chatty", name: "Chatty", available: true, tools: false };
  const needs = turnNeeds({ tools: ["browser_click", "computer_act"], mcpServers: ["github"] });
  const message = capabilityParity(needs, noTools).message;
  assert.match(message, /tool calls/);
  assert.match(message, /the MCP servers github/);
  assert.match(message, /browser control/);
  assert.match(message, /computer control/);

  assert.match(capabilityParity(turnNeeds({}), { id: "x", name: "X", available: false }).message, /isn't available/);
  assert.match(capabilityParity(turnNeeds({ files: true }), { id: "x", name: "X", available: true }, { capabilities: { files: false } }).message, /this chat's files/);
});

test("pictures are found in a turn's attachments by type or extension, and a folder is not one", () => {
  assert.equal(hasImages([{ path: "/a/b.PNG" }]), true);
  assert.equal(hasImages([{ path: "/a/b", mime: "image/heic" }]), true);
  assert.equal(hasImages([{ path: "/a/pics.png", kind: "directory" }]), false);
  assert.equal(hasImages([{ path: "/a/notes.md" }]), false);
  assert.equal(hasImages(undefined), false);
});

test("the backup gets only a thinking level and fast mode its own catalog offers", () => {
  const offered = { id: "opus", provider: "claude", efforts: ["low", "high"], fastModes: { fast: "opus-fast" } };
  assert.deepEqual(normalizeBackup({ model: "opus", provider: "claude" }, offered, { reasoningEffort: "xhigh", fastMode: "ultrafast" }), { model: "opus", provider: "claude" },
    "the first model's levels the backup lacks are left out");
  assert.deepEqual(normalizeBackup({ model: "opus", provider: "claude" }, offered, { reasoningEffort: "high", fastMode: "fast" }), { model: "opus", provider: "claude", reasoningEffort: "high", fastMode: "fast" });
  assert.deepEqual(normalizeBackup({ model: "opus", provider: "claude", reasoningEffort: "low" }, offered, { reasoningEffort: "high" }), { model: "opus", provider: "claude", reasoningEffort: "low" },
    "the backup's own saved level wins");
  assert.deepEqual(normalizeBackup({ model: "opus", provider: "claude", reasoningEffort: "max" }, { ...offered, efforts: [] }), { model: "opus", provider: "claude" },
    "a model that manages thinking itself gets none");
});

// ── Turns ───────────────────────────────────────────────────────────────────────────────────────

class Limited extends ModelProvider {
  constructor(id, { fail = 0, error = () => Object.assign(new Error("429 Too Many Requests"), { status: 429 }), models } = {}) {
    super();
    Object.assign(this, { id, name: id, fail, error, prompts: [], specs: [] });
    this.list = models ?? [{ id: "m1", name: id + " One", available: true, tools: true, vision: true, efforts: ["low", "high"] }];
  }
  async status() { return { installed: true, connected: true, signIn: null, signOut: false }; }
  async models() { return this.list.map((m) => ({ ...m, provider: this.id, efforts: m.efforts ?? [] })); }
  async openSession(spec) {
    const provider = this;
    provider.specs.push(spec);
    return new class extends ProviderSession {
      id = spec.sessionId;
      async send({ prompt }) {
        provider.prompts.push(prompt);
        if (provider.fail > 0) {
          provider.fail--;
          throw provider.error();
        }
        return { text: provider.id + " answered" };
      }
      async currentModel() { return { model: spec.model.model, ...(spec.model.reasoningEffort && { reasoningEffort: spec.model.reasoningEffort }) }; }
    }();
  }
  async deleteSession() {}
}

function setup(t, providers, dir = temp(t)) {
  const ws = new Workspace(dir, new Providers(providers), () => {});
  ws.setPreferences({ harness: "provider" });
  return { ws, dir };
}

test("with no backup set nothing switches: a rate-limited turn ends with the provider's words, and the hold is kept", async (t) => {
  const a = new Limited("copilot", { fail: 1 });
  const b = new Limited("claude");
  const { ws } = setup(t, [a, b]);
  await ws.setModel("global", null, { provider: "copilot", model: "m1" });
  const id = ws.createChat("pip");
  await ws.send(id, "Hello");
  const run = ws.state.runs[0];
  assert.equal(run.status, "Needs you");
  assert.match(run.detail, /429/);
  assert.equal(b.prompts.length, 0);
  assert.equal(ws.holds.list()[0]?.kind, "quota");
});

test("a rate-limited turn goes on once on the backup model, says so, and the chat keeps its own model", async (t) => {
  const a = new Limited("copilot", { fail: 1 });
  const b = new Limited("claude");
  const { ws } = setup(t, [a, b]);
  await ws.setModel("global", null, { provider: "copilot", model: "m1", reasoningEffort: "high" });
  await ws.setModel("backup", null, { provider: "claude", model: "m1" });
  const id = ws.createChat("pip");
  await ws.send(id, "Merge the PR");
  const run = ws.state.runs[0];
  assert.equal(run.status, "Completed");
  assert.equal(ws.chat(id).messages.at(-1).text, "claude answered");
  const note = ws.chat(id).messages.find((m) => m.role === "command" && m.runId === run.id);
  assert.match(note?.text ?? "", /^copilot One has reached its usage limit \(Botkins tries it again in 6 hours\), so claude One is answering instead\.$/);
  assert.deepEqual(run.fallbacks, [{ botId: ws.chat(id).botId, from: "copilot One", to: "claude One", reason: "quota" }]);
  assert.ok(run.steps.some((step) => step.id.startsWith("botkins-note-failover-")));
  // The same handoff is in the turn's route, for its tag and inspector.
  const failover = run.route?.find((step) => step.kind === "failover");
  assert.equal(failover?.from, "copilot One");
  assert.equal(failover?.to, "claude One");
  assert.equal(failover?.reason, "quota");
  assert.equal(failover?.status, "done");
  assert.equal(b.prompts[0], a.prompts[0], "the backup answers the request as it was");
  assert.equal(b.specs[0].model.reasoningEffort, "high", "a level the backup offers is carried over");

  // The next turn doesn't hit the held model at all: it goes straight to the backup.
  await ws.send(id, "Next");
  assert.equal(a.prompts.length, 1);
  assert.equal(b.prompts.length, 2);
});

test('delegated retries use the destination policy, never the primary effort or a redirect back to it', async t => {
  const primary = new Limited('copilot', { fail: 1 });
  const backup = new Limited('claude');
  const { ws } = setup(t, [primary, backup]);
  t.after(() => ws.close());
  await ws.setModel('global', null, { provider: 'copilot', model: 'm1', reasoningEffort: 'high' });
  await ws.setModel('backup', null, { provider: 'claude', model: 'm1' });
  const id = ws.createChat('pip');
  ws.setPreferences({ orchestrationRules: [
    { id: 'preferred', role: 'task', preferredModel: 'copilot/m1' },
    { id: 'retry', role: 'task', provider: 'claude', defaultEffort: 'low', allowedEfforts: ['low'] },
  ] });
  await ws.send(id, 'first task', { taskId: 'task' });
  assert.equal(ws.state.runs[0].status, 'Completed', ws.state.runs[0].detail);
  assert.equal(primary.specs[0].model.reasoningEffort, 'high');
  assert.equal(backup.specs[0].model.reasoningEffort, 'low');
  assert.equal(ws.state.runs[0].orchestration.model, 'claude/m1');
  assert.match(ws.state.runs[0].orchestration.fallback, /retry/);
  ws.setPreferences({ orchestrationRules: [{ id: 'other', role: 'task', provider: 'copilot', defaultEffort: 'high' }] });
  await ws.send(id, 'second task', { taskId: 'task' });
  assert.equal(backup.specs.length, 2);
  assert.equal(backup.specs[1].model.reasoningEffort, undefined);
  assert.equal(ws.state.runs[0].orchestration.model, 'claude/m1');
  assert.equal(ws.effectiveModel(ws.chat(id)).provider, 'copilot');
});

test('a rule edit while a worker waits prevents a stale model from starting', async t => {
  const primary = new Limited('copilot');
  const { ws } = setup(t, [primary]);
  t.after(() => ws.close());
  await ws.setModel('global', null, { provider: 'copilot', model: 'm1', reasoningEffort: 'high' });
  const id = ws.createChat('pip');
  const chat = ws.chat(id), run = { id: 'job', chatId: id, agents: [] }, task = { run };
  ws.active.set(id, task);
  const acquire = ws.agentWork.acquire.bind(ws.agentWork);
  ws.agentWork.acquire = async (...args) => {
    await acquire(...args);
    ws.setPreferences({ orchestrationRules: [{ id: 'limit', allowedEfforts: ['low'], defaultEffort: 'low' }] });
  };
  try {
    const result = JSON.parse(await ws.subagents.runTool(chat, ws.bot('pip'), run, task, { async: false, task: 'waiting', model: 'copilot/m1', reasoning_effort: 'high' }));
    assert.equal(primary.specs.length, 0, 'do not silently start on a now-disallowed choice');
    assert.equal(result.status, 'Failed');
    assert.match(result.error, /rules changed|policy changed/i);
  } finally { ws.active.delete(id); }
});

test("a held dispatch uses the destination's compatible backup before sending once, without changing the bot", async t => {
  const primary = new Limited("copilot"), backup = new Limited("claude");
  const { ws } = setup(t, [primary, backup]);
  t.after(() => ws.close());
  const choice = { provider: "copilot", model: "m1" };
  await ws.setModel("global", null, choice);
  await ws.setModel("backup", null, { provider: "claude", model: "m1" });
  ws.holds.record("quota", choice);
  const peer = { profileId: "owner", serverId: "left", serverKey: "left-key", name: "Laptop",
    targetId: "right", targetKey: "right-key", targetName: "Studio", verify: async () => {} };
  const body = { id: crypto.randomUUID(), sourceBotId: "pip", sourceBotName: "Pip", targetBotId: "scout", message: "Check the build", createdAt: Date.now() };
  await ws.hostDispatch.receive(peer, "submit", body);
  const [task] = ws.hostDispatch.live.values();
  await task.done;
  assert.deepEqual(await ws.hostDispatch.receive(peer, "submit", body), { status: "answered", reply: "claude answered" });
  assert.equal(primary.specs.length, 0);
  assert.deepEqual(backup.prompts, [body.message]);
  assert.equal(backup.specs[0].temporary, true);
  assert.ok(backup.specs[0].tools.some(tool => tool.name === "task_list"));
  assert.equal(ws.effectiveModel(ws.chat(task.run.chatId)).provider, "copilot");
  assert.equal(ws.state.runs.length, 0);
});

test("a level the backup doesn't offer is stripped, and the engine's default applies", async (t) => {
  const a = new Limited("copilot", { fail: 1, models: [{ id: "m1", name: "A", available: true, tools: true, efforts: ["xhigh"] }] });
  const b = new Limited("claude", { models: [{ id: "m1", name: "B", available: true, tools: true, efforts: ["low"] }] });
  const { ws } = setup(t, [a, b]);
  await ws.setModel("global", null, { provider: "copilot", model: "m1", reasoningEffort: "xhigh" });
  await ws.setModel("backup", null, { provider: "claude", model: "m1" });
  await ws.send(ws.createChat("pip"), "Hi");
  assert.equal(ws.state.runs[0].status, "Completed");
  assert.equal(b.specs[0].model.reasoningEffort, undefined);
});

test("a bot's own backup wins over Settings' Backup model", async (t) => {
  const a = new Limited("copilot", { fail: 1 });
  const b = new Limited("claude");
  const c = new Limited("codex");
  const { ws } = setup(t, [a, b, c]);
  await ws.setModel("global", null, { provider: "copilot", model: "m1" });
  await ws.setModel("backup", null, { provider: "claude", model: "m1" });
  const id = ws.createChat("pip");
  await ws.setModel("botBackup", ws.chat(id).botId, { provider: "codex", model: "m1" });
  await ws.send(id, "Hi");
  assert.equal(c.prompts.length, 1);
  assert.equal(b.prompts.length, 0);
  await ws.setModel("botBackup", ws.chat(id).botId, null);
  assert.equal(ws.bot(ws.chat(id).botId).backupModel, undefined);
});

test("a backup that can't see the turn's pictures is refused with a clear reason, never silently", async (t) => {
  const a = new Limited("copilot", { fail: 1 });
  const b = new Limited("claude", { models: [{ id: "m1", name: "claude One", available: true, tools: true, vision: false }] });
  const { ws } = setup(t, [a, b]);
  await ws.setModel("global", null, { provider: "copilot", model: "m1" });
  await ws.setModel("backup", null, { provider: "claude", model: "m1" });
  const id = ws.createChat("pip");
  const image = join(ws.dir, "shot.png");
  writeFileSync(image, "png");
  await ws.send(id, "What's in this?", { attachments: [{ path: image, name: "shot.png" }] });
  const run = ws.state.runs[0];
  assert.equal(run.status, "Needs you");
  assert.match(run.detail, /^copilot One has reached its usage limit \(Botkins tries it again in 6 hours\)\. claude One can't stand in: this turn needs pictures\.$/);
  assert.equal(b.prompts.length, 0);
});

test("a backup that can't call tools is refused when the turn has tools", async (t) => {
  const a = new Limited("copilot", { fail: 1 });
  const b = new Limited("claude", { models: [{ id: "m1", name: "claude One", available: true, tools: false }] });
  const { ws } = setup(t, [a, b]);
  await ws.setModel("global", null, { provider: "copilot", model: "m1" });
  await ws.setModel("backup", null, { provider: "claude", model: "m1" });
  await ws.send(ws.createChat("pip"), "Hi");
  assert.match(ws.state.runs[0].detail, /needs tool calls/);
});

test("a sign-out holds the provider and the turn goes on the backup; a held backup is never used", async (t) => {
  const signedOut = () => Object.assign(new Error("authentication_error: token expired"), { status: 401 });
  const a = new Limited("copilot", { fail: 1, error: signedOut });
  const b = new Limited("claude");
  const { ws } = setup(t, [a, b]);
  await ws.setModel("global", null, { provider: "copilot", model: "m1" });
  await ws.setModel("backup", null, { provider: "claude", model: "m1" });
  ws.holds.record("quota", { provider: "claude", model: "m1" });
  await ws.send(ws.createChat("pip"), "Hi");
  const run = ws.state.runs[0];
  assert.equal(run.status, "Needs you");
  assert.match(run.detail, /isn't signed in .*The backup model, claude One, is temporarily rate limited too \(Botkins tries it again within a minute\)\./);
  assert.equal(b.prompts.length, 0);
  assert.equal(ws.holds.heldFor({ provider: "copilot", model: "m1" })?.kind, "signed_out");
});

test("a backup that fails too ends the turn naming both, after one switch", async (t) => {
  const a = new Limited("copilot", { fail: 1 });
  const b = new Limited("claude", { fail: 1 });
  const { ws } = setup(t, [a, b]);
  await ws.setModel("global", null, { provider: "copilot", model: "m1" });
  await ws.setModel("backup", null, { provider: "claude", model: "m1" });
  await ws.send(ws.createChat("pip"), "Hi");
  const run = ws.state.runs[0];
  assert.equal(run.status, "Needs you");
  assert.match(run.detail, /copilot One has reached its usage limit, and claude One couldn't answer either/);
  assert.equal(a.prompts.length + b.prompts.length, 2);
});

test("holds survive a restart: the next turn after it goes straight to the backup", async (t) => {
  const a = new Limited("copilot", { fail: 1 });
  const b = new Limited("claude");
  const { ws, dir } = setup(t, [a, b]);
  await ws.setModel("global", null, { provider: "copilot", model: "m1" });
  await ws.setModel("backup", null, { provider: "claude", model: "m1" });
  const id = ws.createChat("pip");
  await ws.send(id, "Hi");
  await ws.close?.();

  const a2 = new Limited("copilot");
  const b2 = new Limited("claude");
  const { ws: again } = setup(t, [a2, b2], dir);
  assert.equal(again.holds.list()[0]?.kind, "quota");
  await again.send(id, "After the restart");
  assert.equal(a2.prompts.length, 0, "the exhausted model isn't hit again");
  assert.equal(b2.prompts.length, 1);
});

test("a routine's unattended turn fails over the same way", async (t) => {
  const a = new Limited("copilot", { fail: 1 });
  const b = new Limited("claude");
  const { ws } = setup(t, [a, b]);
  await ws.setModel("global", null, { provider: "copilot", model: "m1" });
  await ws.setModel("backup", null, { provider: "claude", model: "m1" });
  const id = ws.createChat("pip");
  await ws.send(id, "Morning summary", { scheduleId: "r1", notify: false });
  const run = ws.state.runs.find((r) => r.scheduleId === "r1") ?? ws.state.runs[0];
  assert.equal(run.status, "Completed");
  assert.equal(run.fallbacks?.[0]?.reason, "quota");
  assert.equal(b.prompts.length, 1);
});

test("a content filter still goes its own way, and a held model is skipped as its fallback", async (t) => {
  const a = new Limited("copilot", { fail: 1, error: () => new Error("Provider finish_reason: content_filter") });
  const b = new Limited("claude");
  const c = new Limited("codex");
  const { ws } = setup(t, [a, b, c]);
  await ws.setModel("global", null, { provider: "claude", model: "m1" });
  await ws.setModel("backup", null, { provider: "codex", model: "m1" });
  ws.holds.record("quota", { provider: "claude", model: "m1" });
  const id = ws.createChat("pip");
  await ws.setModel("chat", id, { provider: "copilot", model: "m1" });
  await ws.send(id, "Hi");
  const run = ws.state.runs[0];
  assert.equal(run.status, "Completed");
  assert.equal(run.fallbacks[0].reason, "content_filter");
  assert.equal(c.prompts.length, 1, "the held default was skipped for the backup");
  assert.equal(b.prompts.length, 0);
  assert.equal(ws.holds.list().length, 1, "a content filter puts nothing on hold");
});

test("a good turn ends its model's hold", async (t) => {
  const a = new Limited("copilot");
  const b = new Limited("claude");
  const { ws } = setup(t, [a, b]);
  await ws.setModel("global", null, { provider: "copilot", model: "m1" });
  ws.holds.record("signed_out", { provider: "copilot", model: "m1" });
  // No backup: the held model is asked anyway, and it answers.
  await ws.send(ws.createChat("pip"), "Hi");
  assert.equal(ws.state.runs[0].status, "Completed");
  assert.deepEqual(ws.holds.list(), []);
});

test("banked reset clears active codex quota holds only when outcome is reset, preserving signed_out and other providers' holds", async (t) => {
  let outcome = "nothingToReset";
  const codex = new Limited("codex");
  codex.consumeResetCredit = async () => ({ outcome });
  const claude = new Limited("claude");
  const { ws, dir } = setup(t, [codex, claude]);

  // Record a mix of holds: two codex quota holds, one codex signed_out hold, and one claude quota hold.
  ws.holds.record("quota", { provider: "codex", model: "m1" });
  ws.holds.record("quota", { provider: "codex", model: "m2" });
  ws.holds.record("signed_out", { provider: "codex", model: "m1" });
  ws.holds.record("quota", { provider: "claude", model: "m1" });

  let refreshed = 0;
  const refreshUsage = async (id) => {
    refreshed++;
    return { provider: id, name: "ChatGPT", limits: [], resetCredits: { availableCount: outcome === "reset" ? 1 : 2 } };
  };

  // Non-reset outcomes keep quota holds intact while still refreshing usage.
  for (const nonReset of ["nothingToReset", "noCredit", "alreadyRedeemed"]) {
    outcome = nonReset;
    const res = await ws.consumeProviderResetCredit("codex", { idempotencyKey: "k-" + nonReset }, { refreshUsage });
    assert.equal(res.outcome, nonReset);
    assert.equal(ws.holds.list().filter((h) => h.provider === "codex" && h.kind === "quota").length, 2);
  }
  assert.equal(refreshed, 3);

  // Outcome "reset" clears all codex quota holds, persists, and leaves codex signed_out + claude quota intact.
  outcome = "reset";
  const done = await ws.consumeProviderResetCredit("codex", { idempotencyKey: "k-reset" }, { refreshUsage });
  assert.equal(done.outcome, "reset");
  assert.equal(done.usage?.resetCredits?.availableCount, 1);
  assert.equal(refreshed, 4);

  const remaining = ws.holds.list().map((h) => [h.provider, h.kind]).sort();
  assert.deepEqual(remaining, [
    ["claude", "quota"],
    ["codex", "signed_out"],
  ]);

  // Reloading from disk confirms cleared holds were persisted.
  const reloaded = new ModelHolds(join(dir, "model-holds.json"));
  assert.deepEqual(
    reloaded.list().map((h) => [h.provider, h.kind]).sort(),
    [
      ["claude", "quota"],
      ["codex", "signed_out"],
    ],
  );

  // Non-supporting providers are rejected cleanly.
  await assert.rejects(ws.consumeProviderResetCredit("claude"), /doesn't support banked resets/);
});

test("Claude billing failures are not plan holds, and a rejection without a reset only backs off briefly", (t) => {
  const billing = Object.assign(new Error("You've hit your usage limit"), { code: "billing_error" });
  assert.equal(holdKindOf(billing, "claude"), null);
  assert.equal(holdKindOf(new Error("429: out of credits"), "claude"), null);
  assert.equal(holdKindOf(new Error("429: out of credits"), "copilot"), "quota");
  assert.equal(holdKindOf(new Error("429 Too Many Requests"), "claude"), "quota");
  const file = join(temp(t), "model-holds.json");
  const choice = { provider: "claude", model: "opus" };
  const now = Date.now();
  const holds = new ModelHolds(file, { now: () => now });
  const transient = holds.record("quota", choice, { reason: "429 Too Many Requests" });
  assert.equal(transient.until, now + 60_000);
  const resetAt = now + 2 * HOUR;
  const other = { ...choice, model: "sonnet" };
  holds.record("quota", other, { resetAt });
  const old = JSON.parse(readFileSync(file));
  old.holds[0].until = now + 6 * HOUR;
  writeFileSync(file, JSON.stringify(old));
  const reloaded = new ModelHolds(file, { now: () => now + 61_000 });
  assert.equal(reloaded.heldFor(choice), null);
  assert.equal(reloaded.heldFor(other).until, resetAt);
});

test("an extra usage error with a backup configured does not put Claude on hold or switch the next turn", async (t) => {
  const claude = new Limited("claude", { fail: 1, error: () => new Error("Extra usage limit reached. Out of credits.") });
  const backup = new Limited("copilot");
  const { ws } = setup(t, [claude, backup]);
  await ws.setModel("global", null, { provider: "claude", model: "m1" });
  await ws.setModel("backup", null, { provider: "copilot", model: "m1" });
  const id = ws.createChat("pip");
  await ws.send(id, "Hello");
  assert.deepEqual(ws.holds.list(), []);
  assert.match(ws.state.runs[0].detail, /Extra usage/);
  await ws.send(id, "Again");
  assert.equal(ws.chat(id).messages.at(-1).text, "claude answered");
  assert.equal(backup.prompts.length, 0);
});
