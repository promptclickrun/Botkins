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
/** Every write names the revision it was made against (P0 contract). */
const policySet = (ws, change) => ws.learningPolicy.set({ expectedRevision: ws.learningPolicy.view().revision, ...change });


let n = 0;
const rid = (label = "req") => label + "-" + String(++n).padStart(6, "0");

function open(t, { existing = false, enabled = true } = {}) {
  const dir = join(tempDir(t), "data");
  mkdirSync(dir, { recursive: true });
  const chats = existing ? [{ id: "c-old", botId: "pip", title: "t", time: 0, messages: [] }] : [];
  writeFileSync(join(dir, "workspace.json"), JSON.stringify({ bots: starterBots, chats, runs: [], settings: { autoSummarize: 0, ...(existing && { onboarded: true }) } }));
  const ws = new Workspace(dir, fakeClient().client, () => {}, { learningPolicy: { enabled } });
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

const correction = (ws, bot = "pip", chatId = "c-" + rid("chat"), text = "No, I told you to use metric units.") => {
  let chat = ws.state.chats.find((c) => c.id === chatId);
  if (!chat) {
    chat = { id: chatId, botId: bot, title: "t", time: 0, messages: [] };
    ws.state.chats.push(chat);
  }
  const run = { id: rid("run"), chatId: chat.id, status: "Completed", steps: [], usage: { input: 1200, output: 80 } };
  chat.messages.push({ role: "user", text, runId: run.id, time: Date.now() });
  // Admitted when the turn starts, as Workspace.send does (494a5b42): only admitted private owner turns are recorded.
  ws.hillClimber.admit(chat, run);
  return ws.hillClimber.record({ chat, run });
};

test("opt in once, a correction is kept for the next session with zero learning notices, and history explains it", async (t) => {
  const { ws, hc, posted } = open(t);
  assert.equal(ws.learningPolicy.set({ expectedRevision: ws.learningPolicy.record.revision, requestId: rid("setup"), setup: "yes", botId: "pip" }).applied, true);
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
  ws.learningPolicy.set({ expectedRevision: ws.learningPolicy.record.revision, requestId: rid("show"), showUpdates: true });
  const agents = readProfile(ws, "pip", "AGENTS.md");
  await withRetro(hc, ws, "pip", (call) => {
    call("profile_write", { file: "AGENTS.md", text: agents + "- Show both units in tables.\n" });
    call("hill_log", { target: "AGENTS.md", change: "- Show both units in tables.", why: "said so" });
  });
  assert.deepEqual(posted.map((p) => p.kind), ["feed"]);
});

test("Undo after a later edit takes back only the learned line, is retry-safe, and refuses what was changed since", async (t) => {
  const { ws, hc } = open(t);
  ws.learningPolicy.set({ expectedRevision: ws.learningPolicy.record.revision, requestId: rid("setup"), setup: "yes", botId: "pip" });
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
  ws.learningPolicy.set({ expectedRevision: ws.learningPolicy.record.revision, requestId: rid("off"), learn: false });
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
  ws.learningPolicy.set({ expectedRevision: ws.learningPolicy.record.revision, requestId: rid("setup"), setup: "yes", botId: "pip" });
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

test("Undo never removes an owner's memory that a review only re-logged, and takes back exactly the line it added", async (t) => {
  const { ws, hc } = open(t);
  ws.learningPolicy.set({ expectedRevision: ws.learningPolicy.record.revision, requestId: rid("setup"), setup: "yes", botId: "pip" });
  ws.memory.write("pip", "- Has a dog named Biscuit\n- Prefers Celsius\n- Works nights");
  await withRetro(hc, ws, "pip", (call) => {
    assert.equal(call("memory_save", { text: "Prefers Celsius" }).note, "Already remembered.");
    call("hill_log", { target: "memory", change: "Prefers Celsius", why: "said so" });
  });
  const [relogged] = hc.view("pip").history;
  assert.equal(relogged.canUndo, false);
  assert.match(relogged.undoNote, /can't confirm/);
  assert.throws(() => hc.set("pip", { undo: relogged.id }), /can't confirm/);
  assert.equal(ws.memory.read("pip"), "- Has a dog named Biscuit\n- Prefers Celsius\n- Works nights\n", "the owner's memory stays");
  hc.decide("pip", relogged.id, "kept", "test");

  await withRetro(hc, ws, "pip", (call) => {
    call("memory_save", { text: "Uses a standing desk" });
    call("hill_log", { target: "memory", change: "Uses a standing desk", why: "said so" });
  });
  ws.memory.save("pip", "Likes oolong");
  const [added] = hc.view("pip").history;
  assert.equal(added.canUndo, true);
  hc.set("pip", { undo: added.id });
  assert.equal(ws.memory.read("pip"), "- Has a dog named Biscuit\n- Prefers Celsius\n- Works nights\n- Likes oolong\n", "only the learned line went");
  assert.throws(() => hc.set("pip", { undo: "c" + Date.now().toString(36) + "dead" }), /isn't in the history/, "a stale id is refused");

  // The person copied the learned line by hand: ambiguous, refused.
  await withRetro(hc, ws, "pip", (call) => {
    call("memory_save", { text: "Bikes to work" });
    call("hill_log", { target: "memory", change: "Bikes to work", why: "said so" });
  });
  ws.memory.write("pip", ws.memory.read("pip") + "* Bikes to work");
  const [copied] = hc.view("pip").history;
  assert.throws(() => hc.set("pip", { undo: copied.id }), /changed again since/);
});

test("profile Undo refuses a legacy entry and a line that duplicated the person's own", async (t) => {
  const { ws, hc } = open(t);
  ws.learningPolicy.set({ expectedRevision: ws.learningPolicy.record.revision, requestId: rid("setup"), setup: "yes", botId: "pip" });
  const legacy = hc.log("pip", { target: "TOOLS.md", change: "- The printer is upstairs.", why: "older build" });
  writeProfile(ws, "pip", { file: "TOOLS.md", text: "- The printer is upstairs.\n" });
  assert.equal(hc.view("pip").history.find((h) => h.id === legacy.id).canUndo, false);
  assert.throws(() => hc.set("pip", { undo: legacy.id }), /can't confirm/);
  assert.equal(readProfile(ws, "pip", "TOOLS.md"), "- The printer is upstairs.\n");

  const before = readProfile(ws, "pip", "USER.md");
  writeProfile(ws, "pip", { file: "USER.md", text: before + "- Use metric units.\n", expectedText: before });
  await withRetro(hc, ws, "pip", (call) => {
    const text = readProfile(ws, "pip", "USER.md");
    call("profile_read", { file: "USER.md" });
    call("profile_write", { file: "USER.md", text: text + "- Use metric units.\n" });
    call("hill_log", { target: "USER.md", change: "- Use metric units.", why: "again" });
  });
  const [dup] = hc.view("pip").history;
  assert.equal(dup.canUndo, false);
  assert.throws(() => hc.set("pip", { undo: dup.id }));
});

test("with the rollout off there is no history and no Undo, even for a learned line", async (t) => {
  const { ws, hc } = open(t, { enabled: false });
  ws.memory.write("pip", "- Prefers Celsius");
  const change = hc.log("pip", { target: "memory", change: "Prefers Celsius", why: "said so" });
  const view = hc.view("pip");
  assert.equal(view.history, undefined);
  assert.equal(view.proposals, undefined);
  assert.throws(() => hc.set("pip", { undo: change.id }), /isn't available on this computer yet/);
  assert.equal(ws.memory.read("pip"), "- Prefers Celsius\n");
});

test("quiet: a real repair thread and an eligible sharing suggestion go to private history, never the board", async (t) => {
  const { ws, hc, posted } = open(t);
  ws.learningPolicy.set({ expectedRevision: ws.learningPolicy.record.revision, requestId: rid("setup"), setup: "yes", botId: "pip" });
  // Two plain corrections in one chat within the hour open a repair (openRepair, no model). A stated rule
  // ("I told you to…") is a lesson instead and opens none (494a5b42 hill-climber record).
  const chatId = "c-repair";
  const plain = "No, that's wrong.";
  correction(ws, "pip", chatId, plain);
  correction(ws, "pip", chatId, plain);
  assert.equal(hc.view("pip").openRepairs.length, 1);
  // The same pattern on another owner bot makes the kept skill eligible to share.
  correction(ws, "scout", undefined, plain);
  const pattern = hc.pending("pip")[0].key;
  assert.equal(hc.pending("scout")[0].key, pattern);
  const skill = { name: "unit-check", description: "Use when converting units.", instructions: "1. Convert.\n2. Label the unit.\n3. Check the total." };
  await withRetro(hc, ws, "pip", (call) => {
    call("skill_write", skill);
    call("hill_log", { target: "skill:unit-check", change: "Added unit-check", why: "Repeated unit mistakes", pattern });
  });
  const change = hc.ledger("pip", Infinity).at(-1);
  await withRetro(hc, ws, "pip", (call) => call("hill_verdict", { id: change.id, verdict: "kept" }));
  assert.deepEqual(posted, [], "no Feed item, no Idea, nothing shared");
  assert.equal(ws.integrations.skills().some((s) => s.name === "unit-check" && s.origin === "botkins"), false);
  const view = hc.view("pip");
  // Under the policy no sharing suggestion is made at all: comparing bots' evidence needs its own permission
  // (494a5b42 maybePromote), and Show updates never grants it.
  assert.equal(view.proposals.filter((p) => p.kind === "share").length, 0);
  assert.equal(view.repairs.length, 1);
  const quiet = ws.learningPolicy.view().receipts.filter((r) => r.kind === "quiet-update").map((r) => r.update);
  assert.ok(quiet.includes("repair") && !quiet.includes("share"), JSON.stringify(quiet));
  assert.ok(!JSON.stringify(ws.learningPolicy.view().receipts).includes("unit-check"), "receipts stay content-free");
});

test("Undo never deletes an owner's memory a review forgot and saved again, and still takes back a genuine addition", async (t) => {
  const { ws, hc } = open(t);
  policySet(ws, { requestId: rid("setup"), setup: "yes", botId: "pip" });
  ws.memory.write("pip", "- Prefers Celsius\n- Has a dog");
  const old = hc.log("pip", { target: "memory", change: "Prefers Celsius", why: "recorded already" });
  hc.decide("pip", old.id, "kept", "test");
  await withRetro(hc, ws, "pip", (call) => {
    call("memory_forget", { text: "Prefers Celsius" });
    call("memory_save", { text: "Prefers Celsius" });
    call("hill_log", { target: "memory", change: "Prefers Celsius", why: "moved it" });
  });
  assert.equal(ws.memory.read("pip"), "- Has a dog\n- Prefers Celsius\n", "the review only moved the owner's line");
  const [moved] = hc.view("pip").history;
  assert.equal(moved.change, "Prefers Celsius");
  assert.equal(moved.canUndo, false);
  assert.throws(() => hc.set("pip", { undo: moved.id }), /can't confirm/);
  assert.equal(ws.memory.read("pip"), "- Has a dog\n- Prefers Celsius\n");
  // A genuine addition by a later review stays undoable.
  hc.decide("pip", moved.id, "kept", "test");
  await withRetro(hc, ws, "pip", (call) => {
    call("memory_save", { text: "Walks at noon" });
    call("hill_log", { target: "memory", change: "Walks at noon", why: "said so" });
  });
  const [added] = hc.view("pip").history;
  assert.equal(added.canUndo, true);
  hc.set("pip", { undo: added.id });
  assert.equal(ws.memory.read("pip"), "- Has a dog\n- Prefers Celsius\n");
});
