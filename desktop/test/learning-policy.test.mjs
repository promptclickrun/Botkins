// The computer's learning policy (desktop/learning-policy.mjs, "learning-policy-v1"): owner consent with
// skipped/no/yes/legacy kept apart, quiet updates, per-agent opt-outs, idempotent and conditional writes,
// migration without invented consent, restart, shutdown mid-write and older clients. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Workspace, starterBots } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { LearningPolicy, hostAllows, normalizeRecord, validateChange } from "../desktop/learning-policy.mjs";
import { learningPolicyCases, runLearningPolicyCase } from "./fixtures/learning-policy-cases.mjs";
import { writeAtomic } from "../desktop/atomic-write.mjs";
import { TEAM_METHODS, authorize, defaultTeam, filterParts } from "../desktop/link/team.mjs";
import { baseParts } from "../desktop/link/parts.mjs";
import { REMOTE_METHODS } from "../desktop/link/methods.mjs";

let n = 0;
const rid = (label = "req") => label + "-" + String(++n).padStart(6, "0");

/** A workspace folder seeded as a fresh install (no chats, not onboarded) or an existing one. */
function seed(dir, { existing = false, settings = {}, bots = starterBots } = {}) {
  mkdirSync(dir, { recursive: true });
  const chats = existing ? [{ id: "c-old", botId: "pip", title: "t", time: 0, messages: [] }] : [];
  writeFileSync(join(dir, "workspace.json"), JSON.stringify({ bots, chats, runs: [], settings: { autoSummarize: 0, ...(existing && { onboarded: true }), ...settings } }));
}
function open(t, dir, { enabled = true, write } = {}) {
  const ws = new Workspace(dir, fakeClient().client, () => {}, { learningPolicy: { enabled, ...(write && { write }) } });
  ws.hillClimber.schedule = () => {};
  ws.hillClimber.runRetro = async () => {};
  t.after(() => ws.close());
  return ws;
}
/** A write against the current revision, unless the change names its own. */
const put = (ws, change) => ws.learningPolicy.set({ expectedRevision: ws.learningPolicy.record?.revision ?? 0, ...change });
const policyFile = (dir) => join(dir, "learning", "policy.json");
const onDisk = (dir) => JSON.parse(readFileSync(policyFile(dir), "utf8"));

/** A finished owner turn carrying a correction, as the Hill Climber records it. */
function correction(ws, bot = "pip") {
  const chat = { id: "c-" + rid("chat"), botId: bot, title: "t", time: 0, messages: [] };
  ws.state.chats.push(chat);
  const run = { id: rid("run"), chatId: chat.id, status: "Completed", steps: [] };
  chat.messages.push({ role: "user", text: "No, I told you to use metric units.", runId: run.id, time: Date.now() });
  ws.hillClimber.admit(chat, run);
  return ws.hillClimber.record({ chat, run });
}

test("disabled by default: inert, no file, earlier Hill Climber behavior", (t) => {
  const dir = join(tempDir(t), "data");
  seed(dir);
  const ws = open(t, dir, { enabled: false });
  assert.deepEqual(ws.learningPolicy.view(), { v: 1, available: false });
  assert.throws(() => put(ws, { requestId: rid(), learn: true }), /aren't available/);
  assert.equal(existsSync(policyFile(dir)), false);
  assert.equal(ws.hillClimber.enabled("pip"), true);
  assert.equal(ws.learningPolicy.allows("pip"), null);
});

test("new install: unset keeps learning off with nothing collected, and the first answer applies once", (t) => {
  const dir = join(tempDir(t), "data");
  seed(dir);
  const ws = open(t, dir);
  let view = ws.learningPolicy.view();
  assert.equal(view.consent.state, "unset");
  assert.equal(view.needsAnswer, true);
  assert.equal(view.on, false);
  assert.equal(view.showUpdates, false);
  assert.equal(ws.state.settings.selfImprovement, false, "older clients read the effective switch");
  assert.equal(correction(ws), null, "no collection before an answer");
  assert.equal(ws.hillClimber.signals("pip").length, 0);

  // The owner's first agent was opted out from an earlier edit; Yes applies to it too.
  put(ws, { requestId: rid(), agent: { botId: "pip", on: false } });
  assert.equal(ws.bot("pip").learning?.on, false);
  const yes = rid("setup");
  const answered = put(ws, { requestId: yes, setup: "yes", botId: "pip" });
  assert.equal(answered.applied, true);
  view = answered.view;
  assert.equal(view.consent.state, "yes");
  assert.equal(view.consent.source, "setup");
  assert.equal(view.needsAnswer, false);
  assert.equal(view.on, true);
  assert.equal(ws.bot("pip").learning?.on, undefined);
  assert.equal(ws.state.settings.selfImprovement, true);
  assert.equal(view.showUpdates, false, "quiet by default after Yes");
  // Future owner agents learn by default.
  const added = ws.addBot({ name: "Wren", role: "Helper", instructions: "Help." });
  assert.equal(ws.learningPolicy.allows(added), true);

  // A retry of the same request changes nothing; the same id with another change is refused.
  const revision = view.revision;
  const retry = put(ws, { requestId: yes, setup: "yes", botId: "pip" });
  assert.deepEqual([retry.applied, retry.reason, retry.view.revision], [false, "retry", revision]);
  assert.throws(() => put(ws, { requestId: yes, setup: "no" }), /different change/);
  // Another device that shows the wizard later (or lost its request id) never repeats the question.
  const other = put(ws, { requestId: rid("phone"), setup: "no" });
  assert.deepEqual([other.applied, other.reason, other.view.consent.state, other.view.revision], [false, "answered", "yes", revision]);
});

test("skip and no are recorded apart from each other and from yes", (t) => {
  for (const [answer, state] of [["skip", "skipped"], ["no", "no"]]) {
    const dir = join(tempDir(t), "data-" + answer);
    seed(dir);
    const ws = open(t, dir);
    const { view } = put(ws, { requestId: rid(), setup: answer });
    assert.equal(view.consent.state, state);
    assert.equal(view.needsAnswer, false);
    assert.equal(view.on, false);
    assert.equal(ws.learningPolicy.allows("pip"), false);
    assert.equal(view.receipts[0].kind, "setup");
    assert.equal(view.receipts[0].to, state);
    // Settings can change it later.
    assert.equal(put(ws, { requestId: rid(), learn: true }).view.consent.state, "yes");
  }
});

test("upgrade keeps the effective switch and opt-outs as legacy, quiet, without inventing a Yes", (t) => {
  for (const [settings, on] of [[{}, true], [{ selfImprovement: true }, true], [{ selfImprovement: false }, false]]) {
    const dir = join(tempDir(t), "data-" + JSON.stringify(settings).replace(/\W/g, ""));
    const bots = starterBots.map((b) => (b.id === "scout" ? { ...b, learning: { on: false, report: true } } : b));
    seed(dir, { existing: true, settings, bots });
    const ws = open(t, dir);
    const view = ws.learningPolicy.view();
    assert.equal(view.consent.state, "legacy", "an absent value is never an explicit Yes");
    assert.equal(view.consent.source, "migration");
    assert.equal(view.needsAnswer, false, "existing users are not asked to repeat setup");
    assert.equal(view.on, on);
    assert.equal(view.showUpdates, false, "routine reporting defaults to quiet");
    assert.equal(ws.state.settings.selfImprovement, on);
    assert.equal(ws.learningPolicy.allows("pip"), on);
    assert.equal(ws.learningPolicy.allows("scout"), false, "per-agent opt-out preserved");
    assert.equal(view.receipts.filter((r) => r.kind === "migrate").length, 1);
  }
});

test("restart keeps the record and never migrates twice", (t) => {
  const dir = join(tempDir(t), "data");
  seed(dir, { existing: true });
  const first = open(t, dir);
  put(first, { requestId: rid(), showUpdates: true });
  const before = first.learningPolicy.view();
  first.save();
  first.close();
  const again = open(t, dir);
  const after = again.learningPolicy.view();
  assert.equal(after.revision, before.revision);
  assert.equal(after.showUpdates, true);
  assert.equal(after.consent.state, "legacy");
  assert.equal(onDisk(dir).receipts.filter((r) => r.kind === "migrate").length, 1);
});

test("shutdown mid-write leaves the previous record, and a retry after restart applies once", (t) => {
  const dir = join(tempDir(t), "data");
  seed(dir);
  let crash = false;
  // The process dies after the temp file is written and before the rename.
  const write = (file, data) => {
    if (!crash) return writeAtomic(file, data);
    writeFileSync(file + ".999.dead.tmp", String(data).slice(0, 40));
    throw new Error("killed");
  };
  const ws = open(t, dir, { write });
  const answer = rid("setup");
  crash = true;
  assert.throws(() => put(ws, { requestId: answer, setup: "yes" }), /killed/);
  assert.equal(ws.learningPolicy.view().consent.state, "unset", "memory keeps the last committed record");
  assert.equal(onDisk(dir).consent.state, "unset");
  ws.close();
  const restarted = open(t, dir);
  assert.equal(restarted.learningPolicy.view().needsAnswer, true, "an interrupted setup is asked again, not assumed");
  const result = put(restarted, { requestId: answer, setup: "yes" });
  assert.equal(result.applied, true);
  assert.equal(put(restarted, { requestId: answer, setup: "yes" }).reason, "retry");
  assert.equal(onDisk(dir).receipts.filter((r) => r.kind === "setup").length, 1);
  assert.ok(readdirSync(join(dir, "learning")).some((f) => f.endsWith(".tmp")), "the leftover temp file is ignored");
});

test("the projection is rewritten from the record at start and never read back as consent", (t) => {
  const dir = join(tempDir(t), "data");
  seed(dir, { existing: true, settings: { selfImprovement: true } });
  const ws = open(t, dir);
  put(ws, { requestId: rid(), learn: false });
  put(ws, { requestId: rid(), agent: { botId: "scout", on: false } });
  // A crash after the record's commit and before the workspace saved the projection,
  // or a rollback build's stale full-form save: the workspace says on, the record says off.
  ws.state.settings.selfImprovement = true;
  delete ws.bot("scout").learning;
  ws.save();
  ws.close();
  const again = open(t, dir);
  const view = again.learningPolicy.view();
  assert.equal(view.consent.state, "no", "a newer No is never reversed by the projection");
  assert.equal(again.state.settings.selfImprovement, false);
  assert.equal(again.bot("scout").learning?.on, false, "the opt-out survives a lost workspace write");
  assert.equal(again.learningPolicy.allows("scout"), false);
  assert.equal(view.receipts.some((r) => r.kind === "learn" && r.to === "yes"), false);
});

test("older clients: learning fields are never consent, opt-out or visibility (legacyEdit)", (t) => {
  const dir = join(tempDir(t), "data");
  seed(dir);
  const ws = open(t, dir);
  put(ws, { requestId: rid(), learn: false });
  // A stale full-form save carries the old on: the rest applies, the No stays.
  ws.setPreferences({ selfImprovement: true, readAloud: true });
  assert.equal(ws.state.settings.readAloud, true);
  assert.equal(ws.learningPolicy.view().consent.state, "no");
  assert.equal(ws.state.settings.selfImprovement, false);
  // A lone switch from an older app is refused with a plain upgrade message; a matching value is a no-op.
  assert.throws(() => ws.setPreferences({ selfImprovement: true }), /Update Botkins/);
  ws.setPreferences({ selfImprovement: false });
  const handlers = { setBotLearning: (botId, patch) => ws.hillClimber.set(botId, ws.learningPolicy.legacyPatch("setBotLearning", patch, botId)) };
  assert.throws(() => handlers.setBotLearning("pip", { on: false }), /Update Botkins/);
  assert.throws(() => handlers.setBotLearning("pip", { report: true }), /Update Botkins/);
  handlers.setBotLearning("pip", { on: false, maxChanges: 2 });
  assert.equal(ws.learningPolicy.allows("pip"), false);
  assert.deepEqual(ws.learningPolicy.view().agents.find((a) => a.id === "pip"), { id: "pip", on: true, learning: false }, "no opt-out from a form save");
  assert.equal(ws.bot("pip").learning?.maxChanges, 2);
  assert.equal(ws.learningPolicy.view().receipts.filter((r) => r.kind === "agent").length, 0);
});

test("request ids: nested intents hash apart, retries match, reference spellings are accepted", (t) => {
  const dir = join(tempDir(t), "data");
  seed(dir);
  const ws = open(t, dir);
  put(ws, { requestId: "k1", agent: { botId: "pip", on: false } });
  assert.equal(put(ws, { requestId: "k1", agent: { on: false, botId: "pip" } }).reason, "retry", "key order doesn't matter");
  assert.throws(() => put(ws, { requestId: "k1", agent: { botId: "scout", on: false } }), /different change/);
  assert.throws(() => put(ws, { requestId: "k1", agent: { botId: "pip", on: true } }), /different change/);
  assert.equal(ws.learningPolicy.view().agents.find((a) => a.id === "scout").on, true, "scout untouched");
  const skipped = put(ws, { requestId: "k2", setup: "skipped" });
  assert.equal(skipped.view.consent.state, "skipped");
  assert.equal(put(ws, { requestId: "k2", setup: "skip" }).reason, "retry", "skip and skipped are one intent");
});

test("owner scope: an agent a member made never learns and can't be switched on", (t) => {
  const dir = join(tempDir(t), "data");
  const bots = [...starterBots, { id: "mbot", name: "Member bot", role: "r", instructions: "i", createdBy: "m_1" }];
  seed(dir, { existing: true, bots });
  const ws = open(t, dir);
  put(ws, { requestId: rid(), learn: true });
  assert.equal(ws.learningPolicy.allows("pip"), true);
  assert.equal(ws.learningPolicy.allows("mbot"), false);
  assert.equal(ws.hillClimber.enabled("mbot"), false);
  assert.equal(ws.bot("mbot").learning?.on, false, "a rollback build keeps it off too");
  assert.equal(ws.learningPolicy.view().agents.some((a) => a.id === "mbot"), false);
  assert.throws(() => put(ws, { requestId: rid(), agent: { botId: "mbot", on: true } }), /owner's agents/);
  assert.throws(() => put(ws, { requestId: rid(), setup: "yes", botId: "mbot" }), /owner's agents/);
  assert.equal(ws.learningPolicy.showsUpdates("mbot"), false);
});

test("concurrent writes: conditional writes conflict, independent fields both apply", (t) => {
  const dir = join(tempDir(t), "data");
  seed(dir);
  const ws = open(t, dir);
  const { revision } = ws.learningPolicy.view();
  // Desktop and phone both read revision r, then write.
  const desktop = put(ws, { requestId: rid("desk"), expectedRevision: revision, learn: true });
  const phone = put(ws, { requestId: rid("phone"), expectedRevision: revision, learn: false });
  assert.equal(desktop.applied, true);
  assert.deepEqual([phone.applied, phone.reason, phone.view.consent.state], [false, "conflict", "yes"]);
  // Writes made against the current revision change only the fields they name.
  put(ws, { requestId: rid("desk"), showUpdates: true });
  put(ws, { requestId: rid("phone"), agent: { botId: "scout", on: false } });
  const view = ws.learningPolicy.view();
  assert.equal(view.on, true);
  assert.equal(view.showUpdates, true);
  assert.deepEqual(view.agents.find((a) => a.id === "scout"), { id: "scout", on: false, learning: false });
  assert.equal(view.revision, revision + 3);
});

test("host off wins, per-agent opt-out goes through the policy, and reports alone never enable learning", (t) => {
  const dir = join(tempDir(t), "data");
  seed(dir);
  const ws = open(t, dir);
  put(ws, { requestId: rid(), showUpdates: true });
  assert.equal(ws.learningPolicy.view().on, false, "Show learning updates alone cannot turn learning on");
  assert.equal(ws.hillClimber.enabled("pip"), false);
  put(ws, { requestId: rid(), learn: true });
  assert.equal(ws.hillClimber.enabled("pip"), true);
  ws.hillClimber.set("pip", { on: false });
  assert.equal(ws.hillClimber.enabled("pip"), false);
  assert.equal(ws.learningPolicy.view().receipts[0].kind, "agent");
  ws.hillClimber.set("pip", { on: true });
  put(ws, { requestId: rid(), learn: false });
  assert.equal(ws.bot("pip").learning?.on, undefined, "the agent stays on");
  assert.equal(ws.hillClimber.enabled("pip"), false, "but the computer's off wins");
  assert.throws(() => put(ws, { requestId: rid(), agent: { botId: "nobody", on: true } }), /Unknown bot/);
});

test("opt out mid-review: no late write and no catch-up of earlier turns", async (t) => {
  const dir = join(tempDir(t), "data");
  seed(dir);
  const ws = open(t, dir);
  const hc = ws.hillClimber;
  put(ws, { requestId: rid(), learn: true });
  assert.equal(correction(ws), "pip");
  assert.ok(hc.pending("pip").length, "a correction waits for review");
  // The review starts, then the owner turns learning off while it runs.
  let job;
  hc.runRetro = async (botId, plan) => {
    job = plan.job;
    assert.equal(hc.current(botId, job), true);
    put(ws, { requestId: rid(), learn: false });
    job.changes.push({ id: "c1", target: "memory", change: "Use metric units" });
  };
  await hc.retro("pip", { mode: "full", reasons: ["test"], through: Date.now() });
  assert.equal(hc.state("pip").lastRetro.status, "failed");
  assert.match(hc.state("pip").lastRetro.error ?? "", /switched off/);
  assert.equal(hc.ledger("pip", Infinity).length, 0, "nothing written after the opt-out");
  // Off: nothing collected. Back on: the old job stays stale and earlier turns are not caught up.
  assert.equal(correction(ws), null);
  put(ws, { requestId: rid(), learn: true });
  assert.equal(hc.current("pip", job), false);
  assert.equal(hc.pending("pip").length, 0);
  assert.ok(hc.signals("pip").length >= 1, "history stays reviewable");
});

test("quiet by default: learning reports and sharing ideas go to history, not the Feed", (t) => {
  const dir = join(tempDir(t), "data");
  seed(dir);
  const ws = open(t, dir);
  put(ws, { requestId: rid(), learn: true });
  const posted = [];
  ws.board = { post: (botId, item) => (posted.push(item), item) };
  const job = { changes: [{ id: "chg1", target: "memory", change: "Use metric units" }], verdicts: [], writes: [] };
  assert.equal(ws.hillClimber.report("pip", job), null);
  assert.equal(posted.length, 0);
  const quiet = ws.learningPolicy.view().receipts[0];
  assert.deepEqual([quiet.kind, quiet.update, quiet.count, quiet.changeIds], ["quiet-update", "report", 1, ["chg1"]]);
  assert.doesNotMatch(JSON.stringify(ws.learningPolicy.view()), /metric/, "receipts are content-free");
  assert.equal(ws.hillClimber.maybePromote("pip", { target: "skill:units", pattern: "x" }), null);
  put(ws, { requestId: rid(), showUpdates: true });
  ws.hillClimber.report("pip", job);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].kind, "feed");
});

test("proactive training follows the learning policy", (t) => {
  const dir = join(tempDir(t), "data");
  seed(dir);
  const ws = open(t, dir);
  assert.equal(ws.proactive.learningOff("pip"), true);
  put(ws, { requestId: rid(), learn: true });
  assert.equal(ws.proactive.learningOff("pip"), false);
});

test("scope: owner-only on the Link, and validation refuses unknown or mixed changes", () => {
  assert.equal(TEAM_METHODS.learningPolicy, "owner");
  assert.equal(TEAM_METHODS.setLearningPolicy, "owner");
  assert.ok(REMOTE_METHODS.has("learningPolicy") && REMOTE_METHODS.has("setLearningPolicy"));
  assert.throws(() => validateChange({ expectedRevision: 0, requestId: "has space", learn: true }), /request id/);
  assert.throws(() => validateChange({ expectedRevision: 0, requestId: "x".repeat(201), learn: true }), /request id/);
  assert.throws(() => validateChange({ expectedRevision: 0, requestId: rid(), setup: "yes", learn: true }), /on its own/);
  assert.throws(() => validateChange({ expectedRevision: 0, requestId: rid(), member: "m1", learn: true }), /Unknown/);
  assert.throws(() => validateChange({ expectedRevision: 0, requestId: rid(), agent: { botId: "pip", on: true, member: "x" } }), /agent is/);
  assert.throws(() => validateChange({ requestId: rid(), expectedRevision: 0 }), /Give what to change/);
  assert.throws(() => validateChange({ requestId: rid(), learn: true }), /expectedRevision/);
  assert.equal(normalizeRecord({ v: 2 }), null, "a newer record is never misread");
  assert.equal(hostAllows({ consent: { state: "legacy" } }), false, "legacy without a recorded on stays off");
});

/** The host policy over a plain synthetic workspace, restartable from its folder. */
function hostAdapter(t, bots = ["b1", "b2"]) {
  const dir = join(tempDir(t), "policy");
  const ws = { dir, loadedInUse: false, state: { settings: {}, chats: [], bots: [...bots.map((id) => ({ id, name: id })), { id: "mb", name: "mb", createdBy: "m_1" }] }, save() {} };
  let policy = new LearningPolicy(ws, { enabled: true });
  return {
    view: () => policy.view(),
    set: (change) => policy.set(change),
    restart: () => {
      policy = new LearningPolicy(ws, { enabled: true });
    },
  };
}

for (const kase of learningPolicyCases(["b1", "b2"], "mb")) {
  test("shared case (host, with restart): " + kase.name, async (t) => {
    await runLearningPolicyCase(hostAdapter(t), kase, assert);
  });
}

test("beyond retention a reused request id is a new request: held to what it touches, never to an old change", (t) => {
  const host = hostAdapter(t);
  host.set({ requestId: "A", expectedRevision: 0, agent: { botId: "b1", on: false } });
  for (let i = 0; i < 205; i++) host.set({ requestId: "t" + i, expectedRevision: 1 + i, showUpdates: i % 2 === 0 });
  host.restart();
  // The same id for b1 again from before its change: b1 moved after revision 0, so it conflicts.
  const stale = host.set({ requestId: "A", expectedRevision: 0, agent: { botId: "b1", on: true } });
  assert.deepEqual([stale.applied, stale.reason], [false, "conflict"]);
  // The same id for b2, which nothing changed since revision 1: a new request, and it applies.
  const fresh = host.set({ requestId: "A", expectedRevision: 1, agent: { botId: "b2", on: false } });
  assert.equal(fresh.applied, true);
  assert.deepEqual(host.view().agents.filter((a) => a.id !== "mb").map((a) => a.on), [false, false]);
});

test("an existing record that can't be used is kept byte for byte, holds learning and writes, and says why", (t) => {
  const cases = [
    ["unsupported", JSON.stringify({ v: 2, revision: 9, consent: { state: "no" }, optedOut: ["scout"] })],
    ["malformed", "{ \"v\": 1, \"revision\": "],
    ["malformed", JSON.stringify({ v: 1, revision: "nine", epoch: 0, consent: { state: "no" }, showUpdates: false, optedOut: [], requests: [], receipts: [] })],
    ["unreadable", null],
  ];
  for (const [i, [reason, bytes]] of cases.entries()) {
    const dir = join(tempDir(t), "data-" + i);
    // A stale ON projection from before the newer No: it must never come back as legacy on.
    seed(dir, { existing: true, settings: { selfImprovement: true } });
    mkdirSync(join(dir, "learning"), { recursive: true });
    if (bytes === null) mkdirSync(policyFile(dir)); // a directory where the file should be: EISDIR, not ENOENT
    else writeFileSync(policyFile(dir), bytes);
    for (let start = 0; start < 2; start++) {
      const ws = open(t, dir);
      const view = ws.learningPolicy.view();
      assert.equal(view.available, false, reason);
      assert.equal(view.recovery.reason, reason);
      assert.match(view.recovery.message, /Learning is paused/);
      assert.equal(ws.learningPolicy.allows("pip"), false);
      assert.equal(ws.hillClimber.enabled("pip"), false);
      assert.equal(ws.hillClimber.hostOn, false);
      assert.equal(ws.state.settings.selfImprovement, false, "older paths see off");
      assert.equal(correction(ws), null, "nothing collected");
      assert.throws(() => ws.learningPolicy.set({ requestId: rid(), expectedRevision: 0, learn: true }), /Learning is paused/);
      assert.equal(ws.learningPolicy.quietUpdate("pip", { kind: "report" }), null);
      if (bytes !== null) assert.equal(readFileSync(policyFile(dir), "utf8"), bytes, "original bytes preserved");
      ws.close();
    }
  }
  // Control: an absent record on an existing install is the one case that migrates.
  const dir = join(tempDir(t), "data-absent");
  seed(dir, { existing: true, settings: { selfImprovement: true } });
  const ws = open(t, dir);
  assert.deepEqual([ws.learningPolicy.view().consent.state, ws.learningPolicy.view().on, ws.learningPolicy.view().revision], ["legacy", true, 0]);
});

test("Link: owner phone and desktop only; a gadget, a browser and a member are refused", () => {
  for (const method of ["learningPolicy", "setLearningPolicy"]) {
    const args = method === "setLearningPolicy" ? [{ requestId: "k1", expectedRevision: 0, learn: true }] : [];
    assert.equal(authorize({ kind: "owner" }, defaultTeam(), method, args), "", "owner phone or computer");
    assert.match(authorize({ kind: "owner" }, defaultTeam(), method, args, { gadget: true }), /phone or computer/);
    assert.match(authorize({ kind: "owner" }, defaultTeam(), method, args, { browser: true }), /browser extension/);
    assert.notEqual(authorize({ kind: "member", memberId: "m1" }, defaultTeam(), method, args), "");
  }
  assert.match(authorize({ kind: "owner" }, defaultTeam(), "setTelemetry", [false], { gadget: true }), /phone or computer/, "control: the existing owner-device call");
});

test("every effective change notifies and moves the one marker, through real snapshots to remote desktops, Unified and phones", async (t) => {
  const { snapshotOf } = await import("../desktop/remotehosts.mjs");
  for (const answer of ["no", "skip"]) {
    const dir = join(tempDir(t), "data-" + answer);
    seed(dir);
    let notified = 0;
    const ws = new Workspace(dir, fakeClient().client, () => notified++, { learningPolicy: { enabled: true } });
    t.after(() => ws.close());
    // What each kind of device reads: the local window (snapshot), a phone (Link parts), a remote or Unified desktop (snapshotOf).
    const markers = () => {
      const parts = baseParts(ws.snapshot(), {});
      return [ws.snapshot().settings.learningRevision, parts.settings.learningRevision, snapshotOf(parts).settings.learningRevision];
    };
    assert.deepEqual(markers(), [0, 0, 0]);
    const projection = JSON.stringify([ws.state.settings.selfImprovement, ws.state.bots.map((b) => b.learning)]);
    const before = notified;
    put(ws, { requestId: rid(), setup: answer });
    assert.equal(JSON.stringify([ws.state.settings.selfImprovement, ws.state.bots.map((b) => b.learning)]), projection, "no projection change");
    assert.equal(notified, before + 1, answer + " notifies once");
    assert.deepEqual(markers(), [1, 1, 1]);
    const parts = baseParts(ws.snapshot(), {});
    assert.equal(JSON.stringify(parts).includes("optedOut"), false, "no policy payload in the snapshot");
    const member = filterParts(parts, { kind: "member", memberId: "m1" }, defaultTeam());
    assert.equal(member.settings?.learningRevision, undefined, "a member gets no marker");
    assert.throws(() => ws.setPreferences({ learningRevision: 99 }), /Unknown setting/, "no device can set the marker");
    // A no-op changes nothing and says nothing.
    const quiet = notified;
    put(ws, { requestId: rid(), showUpdates: false });
    assert.equal(notified, quiet);
  }
  // Held for recovery: the marker reads -1 everywhere, so open screens read the view again and show the recovery.
  const held = join(tempDir(t), "data-held");
  seed(held, { existing: true });
  mkdirSync(join(held, "learning"), { recursive: true });
  writeFileSync(policyFile(held), "{");
  const hw = open(t, held);
  const parts = baseParts(hw.snapshot(), {});
  assert.deepEqual([hw.snapshot().settings.learningRevision, parts.settings.learningRevision, snapshotOf(parts).settings.learningRevision], [-1, -1, -1]);
  const dir = join(tempDir(t), "data-off");
  seed(dir);
  const off = open(t, dir, { enabled: false });
  assert.equal(off.snapshot().settings.learningRevision, undefined, "no marker while the policy is not in force");
});

test("new and imported agents carry the projection from their first save, so a rollback keeps them quiet and members off", async (t) => {
  const dir = join(tempDir(t), "data");
  seed(dir);
  const ws = open(t, dir);
  put(ws, { requestId: rid(), setup: "yes", botId: "pip" });
  const agent = (key) => ({ key, name: key, role: "Helper", instructions: "Help.", provider: "copilot", agent: key });
  ws.agents.importable = async () => [agent("own-import"), agent("member-import")];
  const ownAdded = ws.addBot({ name: "Own", role: "Helper", instructions: "Help." });
  const memberAdded = ws.addBot({ name: "Theirs", role: "Helper", instructions: "Help." }, "m_1");
  const [ownImported] = await ws.agents.importAgents(["own-import"]);
  const [memberImported] = await ws.agents.importAgents(["member-import"], "m_1");
  const ids = [ownAdded, memberAdded, ownImported, memberImported];
  assert.deepEqual(ids.map((id) => ws.hillClimber.view(id).report), [false, false, false, false], "quiet like pip");
  assert.deepEqual(ids.map((id) => ws.hillClimber.enabled(id)), [true, false, true, false]);
  ws.close();
  // Rollback: the same data with the policy not in force reads only the projection.
  const back = open(t, dir, { enabled: false });
  assert.deepEqual(ids.map((id) => back.hillClimber.enabled(id)), [true, false, true, false], "member agents stay off");
  assert.deepEqual(ids.map((id) => back.bot(id).learning?.report), [false, false, false, false]);
});

test("a v1 record without per-field history: its revision is the floor, kept over unrelated changes and restarts", (t) => {
  const dir = join(tempDir(t), "data");
  seed(dir, { existing: true });
  mkdirSync(join(dir, "learning"), { recursive: true });
  // Skip r1, No r2, pip off r3, as an earlier build wrote it: no `fields`, no `floor`.
  const at = "2026-12-19T20:00:00.000Z";
  writeFileSync(policyFile(dir), JSON.stringify({
    v: 1, revision: 3, epoch: 2, consent: { state: "no", at, source: "settings" }, showUpdates: false, optedOut: ["pip"],
    requests: [{ id: "s1", hash: "h1", revision: 1, at }, { id: "n2", hash: "h2", revision: 2, at }, { id: "o3", hash: "h3", revision: 3, at }],
    receipts: [], createdAt: at,
  }));
  const ws = open(t, dir);
  const queued = (requestId, change) => ws.learningPolicy.set({ requestId, expectedRevision: 1, ...change });
  // Two distinct changes queued at r1 on a device: neither may reverse a choice with unknown history.
  assert.equal(queued("q-learn", { learn: true }).reason, "conflict");
  assert.equal(queued("q-agent", { agent: { botId: "pip", on: true } }).reason, "conflict");
  assert.equal(queued("q-scout", { agent: { botId: "scout", on: false } }).reason, "conflict", "even a field never changed: its history is unknown");
  assert.deepEqual([ws.learningPolicy.view().consent.state, ws.learningPolicy.allows("pip")], ["no", false]);
  // An unrelated change made against the current revision applies; the floor stays.
  assert.equal(ws.learningPolicy.set({ requestId: "u4", expectedRevision: 3, showUpdates: true }).applied, true);
  assert.equal(onDisk(dir).floor, 3);
  ws.close();
  const again = open(t, dir);
  assert.equal(again.learningPolicy.set({ requestId: "q-learn-2", expectedRevision: 2, learn: true }).reason, "conflict", "after restart too");
  assert.equal(again.learningPolicy.set({ requestId: "q-agent-2", expectedRevision: 3, agent: { botId: "pip", on: true } }).applied, true, "made against what the record is now");
  assert.equal(again.learningPolicy.set({ requestId: "q-learn-3", expectedRevision: 4, learn: true }).applied, true);
  assert.equal(onDisk(dir).floor, 3);
  // New records start at floor 0, and a floor above the revision is refused as damaged.
  const fresh = join(tempDir(t), "fresh");
  seed(fresh);
  open(t, fresh);
  assert.equal(onDisk(fresh).floor, 0);
  assert.equal(normalizeRecord({ ...onDisk(fresh), floor: 9 }), null);
});
