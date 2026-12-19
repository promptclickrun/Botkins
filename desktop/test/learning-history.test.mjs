// Quiet learning history and the person's Undo (desktop/hill-climber.mjs history/undoChange, gated by
// desktop/learning-policy.mjs): opt in once, a correction is kept for the next session with no learning notice,
// the history explains it with expandable details, and Undo takes back only what was learned, never a later edit.
// Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Workspace, starterBots } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { readProfile, writeProfile } from "../desktop/bot-profile-files.mjs";

let n = 0;
const rid = (label = "req") => label + "-" + String(++n).padStart(6, "0");

function open(t, { existing = false } = {}) {
  const dir = join(tempDir(t), "data");
  mkdirSync(dir, { recursive: true });
  const chats = existing ? [{ id: "c-old", botId: "pip", title: "t", time: 0, messages: [] }] : [];
  writeFileSync(join(dir, "workspace.json"), JSON.stringify({ bots: starterBots, chats, runs: [], settings: { autoSummarize: 0, ...(existing && { onboarded: true }) } }));
  const ws = new Workspace(dir, fakeClient().client, () => {}, { learningPolicy: { enabled: true } });
  ws.hillClimber.schedule = () => {};
  ws.hillClimber.runRetro = async () => {};
  const posted = [];
  const post = ws.board.post.bind(ws.board);
  ws.board.post = (botId, item) => (posted.push(item), post(botId, item));
  t.after(() => ws.close());
  return { ws, hc: ws.hillClimber, posted };
}

/** Runs one retro whose model is `body` calling the real unattended tools. */
async function withRetro(hc, ws, botId, body) {
  let failure;
  hc.runRetro = async (id, plan) => {
    const tools = Object.fromEntries(hc.tools(ws.bot(id), null, null, null, { retro: plan, live: () => hc.running.has(id) }).map((tool) => [tool.name, tool]));
    const call = (name, args = {}) => JSON.parse(tools[name].handler(args));
    try {
      await body(call, plan.job);
    } catch (error) {
      failure = error;
    }
  };
  const job = await hc.retro(botId, { mode: "full", reasons: ["test"], through: Date.now() });
  if (failure) throw failure;
  assert.equal(hc.state(botId).lastRetro.status, "done", hc.state(botId).lastRetro.error);
  return job;
}

const correction = (ws) => {
  const chat = { id: "c-" + rid("chat"), botId: "pip", title: "t", time: 0, messages: [] };
  ws.state.chats.push(chat);
  const run = { id: rid("run"), chatId: chat.id, status: "Completed", steps: [], usage: { input: 1200, output: 80 } };
  chat.messages.push({ role: "user", text: "No, I told you to use metric units.", runId: run.id, time: Date.now() });
  return ws.hillClimber.record({ chat, run });
};

test("opt in once, a correction is kept for the next session with zero learning notices, and history explains it", async (t) => {
  const { ws, hc, posted } = open(t);
  assert.equal(ws.learningPolicy.set({ requestId: rid("setup"), setup: "yes", botId: "pip" }).applied, true);
  assert.equal(correction(ws), "pip", "collected once the owner said yes");
  const before = readProfile(ws, "pip", "USER.md");
  await withRetro(hc, ws, "pip", (call, job) => {
    job.usage = { input: 3400, output: 210, cacheRead: 900, cost: 0.004 };
    call("profile_write", { file: "USER.md", text: before + "- Use metric units.\n" });
    call("hill_log", { target: "USER.md", change: "- Use metric units.", why: "You corrected units twice", evidence: "2 corrections in 2 chats", watch: "metric", undo: "remove the line" });
    call("memory_save", { text: "Prefers Celsius" });
    call("hill_log", { target: "memory", change: "Prefers Celsius", why: "said so" });
    assert.deepEqual(Object.keys(call("hill_propose", { title: "Share a units skill", body: "Other bots convert units too." })).sort(), ["kept", "proposed"]);
  });

  // Honored by the next session: the file every session reads has it. Nothing was posted to Today.
  assert.match(readProfile(ws, "pip", "USER.md"), /- Use metric units\./);
  assert.deepEqual(posted, [], "no Feed report, no Idea, no sharing suggestion");
  const quiet = ws.learningPolicy.view().receipts.filter((r) => r.kind === "quiet-update").map((r) => r.update).sort();
  assert.deepEqual(quiet, ["idea", "report"]);
  assert.ok(!JSON.stringify(ws.learningPolicy.view().receipts).includes("metric"), "receipts stay content-free");

  const view = hc.view("pip");
  const [mem, user] = view.history;
  assert.equal(user.change, "- Use metric units.");
  assert.equal(user.why, "You corrected units twice");
  assert.equal(user.evidence, "2 corrections in 2 chats");
  assert.equal(user.status, "watching");
  assert.ok(user.before && user.after && user.reason, "before and after measurements are there to expand");
  assert.deepEqual(user.usage && [user.usage.input, user.usage.output, user.usage.cacheRead, user.usage.cost], [3400, 210, 900, 0.004]);
  assert.equal(user.canUndo, true);
  assert.equal(mem.canUndo, true);
  assert.equal(view.proposals.length, 1);
  assert.equal(view.proposals[0].title, "Share a units skill");
  assert.ok(!("skillHash" in user) && !("profileIdentity" in user));

  // Show learning updates on: the next report is posted as before.
  ws.learningPolicy.set({ requestId: rid("show"), showUpdates: true });
  const agents = readProfile(ws, "pip", "AGENTS.md");
  await withRetro(hc, ws, "pip", (call) => {
    call("profile_write", { file: "AGENTS.md", text: agents + "- Show both units in tables.\n" });
    call("hill_log", { target: "AGENTS.md", change: "- Show both units in tables.", why: "said so" });
  });
  assert.deepEqual(posted.map((p) => p.kind), ["feed"]);
});

test("Undo after a later edit takes back only the learned line, is retry-safe, and refuses what was changed since", async (t) => {
  const { ws, hc } = open(t);
  ws.learningPolicy.set({ requestId: rid("setup"), setup: "yes", botId: "pip" });
  const before = readProfile(ws, "pip", "USER.md");
  await withRetro(hc, ws, "pip", (call) => {
    call("profile_write", { file: "USER.md", text: before + "- Use metric units.\n" });
    call("hill_log", { target: "USER.md", change: "- Use metric units.", why: "You corrected units twice" });
    call("memory_save", { text: "Prefers Celsius" });
    call("hill_log", { target: "memory", change: "Prefers Celsius", why: "said so" });
  });
  const [mem, user] = hc.view("pip").history;

  // The person edits the same file afterwards; Undo keeps their line.
  const learned = readProfile(ws, "pip", "USER.md");
  writeProfile(ws, "pip", { file: "USER.md", text: learned + "- Call me Sam.\n", expectedText: learned });
  // History stays reviewable and Undo works with learning off.
  ws.learningPolicy.set({ requestId: rid("off"), learn: false });
  const after = hc.set("pip", { undo: user.id });
  assert.equal(readProfile(ws, "pip", "USER.md"), before + "- Call me Sam.\n");
  const row = after.history.find((h) => h.id === user.id);
  assert.deepEqual([row.status, row.byYou, row.canUndo], ["reverted", true, false]);
  // A retry (a second tap, a phone resending) changes nothing and doesn't fail.
  hc.set("pip", { undo: user.id });
  assert.equal(readProfile(ws, "pip", "USER.md"), before + "- Call me Sam.\n");

  // The person reworded the learned memory: Undo refuses rather than overwrite it.
  const edited = ws.memory.read("pip").replace("Prefers Celsius", "Prefers Celsius, except for ovens");
  ws.memory.write("pip", edited);
  assert.equal(hc.view("pip").history.find((h) => h.id === mem.id).canUndo, false);
  assert.throws(() => hc.set("pip", { undo: mem.id }), /changed again since/);
  assert.equal(ws.memory.read("pip"), edited.trim() + "\n");
  assert.throws(() => hc.set("pip", { undo: mem.id, report: false }), /on its own/);
  assert.throws(() => hc.set("pip", { undo: "c-missing" }), /isn't in the history/);
});

test("Undo restores a learned skill only when nobody edited it since, and never during a review", async (t) => {
  const { ws, hc } = open(t);
  ws.learningPolicy.set({ requestId: rid("setup"), setup: "yes", botId: "pip" });
  const skill = { name: "unit-check", description: "Use when converting units.", instructions: "1. Convert.\n2. Label the unit.\n3. Check the total." };
  await withRetro(hc, ws, "pip", (call) => {
    call("skill_write", skill);
    call("hill_log", { target: "skill:unit-check", change: "Added unit-check", why: "Repeated unit mistakes" });
  });
  const has = () => (ws.bot("pip").learnedSkills ?? []).some((s) => s.name === "unit-check");
  assert.ok(has());
  const [row] = hc.view("pip").history;
  assert.equal(row.canUndo, true);

  hc.running.set("pip", {});
  assert.throws(() => hc.set("pip", { undo: row.id }), /reviewing chats right now/);
  hc.running.delete("pip");

  const saved = ws.bot("pip").learnedSkills.find((s) => s.name === "unit-check");
  ws.integrations.saveLearnedSkill(ws.bot("pip"), { ...saved, instructions: saved.instructions + "\n4. Round last." });
  assert.equal(hc.view("pip").history[0].canUndo, false);
  assert.throws(() => hc.set("pip", { undo: row.id }), /changed again since/);
  assert.ok(has(), "the edited skill stays");

  ws.integrations.saveLearnedSkill(ws.bot("pip"), saved);
  hc.set("pip", { undo: row.id });
  assert.equal(has(), false, "the skill the review created is gone");
});
