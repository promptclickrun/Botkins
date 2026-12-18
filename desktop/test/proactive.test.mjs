// The Proactive agent (Settings › Experimental, and each bot's profile): the computer's switch, a bot's own
// settings and managed routine, and the gate that wakes it. Several people, who may change what, offers and
// the earlier shape are in proactive-team.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { stubVerifier } from "./fixtures/proactive-verdicts.mjs";
import { ownerBankPath, writeJsonlFile } from "../desktop/memory-tier.mjs";
import { botProactiveField, cronEvery, migrateProactive, proactiveField, signals } from "../desktop/proactive.mjs";
import { starterBots } from "./starter.mjs";
import { deviceCall } from "../desktop/device-call.mjs";
import { dispatch } from "../desktop/routines.mjs";
import { tickChatSchedules } from "../desktop/schedules.mjs";
import { decide as desktopNote } from "../desktop/notify.mjs";
import { authorize, defaultTeam, filterParts } from "../desktop/link/team.mjs";

const HOUR = 3600_000;
const NOW = Date.UTC(2026, 10, 22, 18);

/** A workspace whose model is a fake: `seen.prompts` are what the bots were woken with, `seen.reply` what they answer. */
function setup(t, { team, dir = mkdtempSync(join(tmpdir(), "botkins-proactive-")), before } = {}) {
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  before?.(dir);
  const seen = { prompts: [], options: [], reply: "[SILENT]" };
  const handlers = new Set();
  const session = {
    on: (h) => (handlers.add(h), () => handlers.delete(h)),
    disconnect: async () => {},
    abort: async () => {},
    send: async ({ prompt }) => {
      seen.prompts.push(prompt);
      const answer = typeof seen.reply === "function" ? await seen.reply(prompt, seen.options.at(-1)) : seen.reply;
      const id = "m" + seen.prompts.length;
      for (const h of handlers) h({ type: "user.message", id, data: { messageId: id } });
      for (const h of handlers) h({ type: "assistant.message", data: { originatingMessageId: id, content: answer } });
      for (const h of handlers) h({ type: "session.idle", data: { mode: "interactive" } });
      return id;
    },
  };
  const client = async () => ({ createSession: async (options) => { seen.options.push(options); return session; }, resumeSession: async () => session, deleteSession: async () => {} });
  const ws = new Workspace(dir, client, () => {}, { team: () => team ?? null });
  stubVerifier(ws);
  return { ws, seen, dir };
}

const packet = (prompt) => JSON.parse(prompt.split("\n\n").at(-2));
const candidate = (title, refs, method = "alert") => ({ title, refs, method, why: "This affects the next step.", next: "Check the details today." });
const proposal = (title, method = "alert") => (prompt) => JSON.stringify({ candidates: [candidate(title, [packet(prompt)[0]?.id], method)] });

/** Turns a bot's agent on for one person, as finishing its setup steps does. */
const on = (ws, botId, patch = {}, person = "owner") => ws.proactive.setBot(botId, { enabled: true, setUp: true, people: { [person]: { on: true } }, ...patch });
/** The routine a bot keeps for the one person it looks out for in these tests, ticking as its clock does. */
const tick = (ws, botId, trigger = "scheduled") => {
  const { chat, entry } = ws.proactive.routine(botId, Object.keys(ws.proactive.config(botId).people)[0]);
  return dispatch(ws, chat, entry, trigger);
};
const failedRun = (ws, id, chatId, title) => ws.state.runs.unshift({ id, chatId, scheduleId: 9, status: "Needs you", title, time: Date.now(), finished: Date.now() });
const managed = (ws) => ws.panels.routines.list().filter(({ entry }) => entry.proactive);

test("the computer's switch and a bot's settings are each checked whole", () => {
  assert.equal(proactiveField({}).enabled, true, "on from the start: a bot still waits for its setup steps");
  assert.deepEqual(proactiveField({ enabled: true }, { enabled: false, bots: { pip: { enabled: true } } }), { enabled: true, bots: { pip: { enabled: true } } }, "the switch leaves the bots' settings as they are");
  assert.throws(() => proactiveField({ botId: "pip" }), /Unknown/, "the switch no longer picks a bot");
  assert.equal(botProactiveField({}).enabled, false);
  assert.throws(() => botProactiveField({ every: 7 }), /how often/);
  assert.throws(() => botProactiveField({ nope: 1 }), /Unknown/);
  assert.throws(() => botProactiveField({ person: "owner" }), /Unknown/, "who it is for is never taken from a caller");
  assert.deepEqual(botProactiveField({ watch: ["runs", "runs"] }).watch, ["runs"]);
  assert.equal(cronEvery(15), "*/15 * * * *");
  assert.equal(cronEvery(120), "0 */2 * * *");
});

test("one bot is proactive and another is not: only its routine exists, runs and alerts", async (t) => {
  const { ws, seen } = setup(t);
  ws.setPreferences({ proactive: { enabled: true } });
  assert.equal(managed(ws).length, 0, "the switch alone makes no routine");
  on(ws, "pip", { every: 15, sweepHours: 0 });
  assert.equal(managed(ws).length, 1);
  assert.equal(managed(ws)[0].chat.botId, "pip");
  assert.equal(managed(ws)[0].entry.cron, "*/15 * * * *");
  assert.equal(ws.proactive.routine("scout"), null);
  assert.throws(() => ws.panels.routines.update(managed(ws)[0].chat.id, { name: "x" }), /Proactive/);

  const chat = ws.createChat("scout");
  failedRun(ws, "bad", chat, "Bills");
  const failedAt = ws.state.runs[0].finished = Date.now() - 15 * 60_000;
  seen.reply = proposal("Bills routine is failing.");
  await tick(ws, "pip");
  assert.equal(seen.prompts.length, 1);
  assert.match(seen.prompts[0], /Routine “Bills” needs the person/);
  assert.equal(packet(seen.prompts[0])[0].kind, "signal");
  assert.equal(packet(seen.prompts[0])[0].occurredAt, new Date(failedAt).toISOString());
  assert.equal(packet(seen.prompts[0])[0].observed, undefined);
  assert.equal(packet(seen.prompts[0])[0].ageMinutes, 15);
  assert.doesNotMatch(seen.prompts[0].split("Return only JSON ").at(-1), /"deadlineAt"/);
  assert.match(seen.prompts[0], /A failure that already happened is not a pending record/);
  assert.equal(ws.state.proactive.bots.pip.people.owner.log[0].outcome, "alerted");
  assert.equal(ws.state.proactive.bots.scout, undefined, "a bot that is not proactive has no gate state");
  assert.deepEqual(ws.snapshot().proactive.bots.scout, undefined);
});

test("each proactive bot keeps its own seen signals, alerts a day, look-around clock and log", async (t) => {
  const { ws, seen } = setup(t);
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", { sweepHours: 0, maxPerDay: 3 });
  on(ws, "scout", { sweepHours: 0, maxPerDay: 3 });
  seen.reply = proposal("Something needs you.");
  failedRun(ws, "bad", ws.createChat("patch"), "Bills");

  await tick(ws, "pip");
  assert.equal(seen.prompts.length, 1);
  assert.equal(ws.state.proactive.bots.pip.people.owner.pings, 1);
  await tick(ws, "scout");
  assert.equal(seen.prompts.length, 1, "what pip already told the person doesn't wake scout as well");
  assert.deepEqual(Object.keys(ws.state.proactive.bots.scout.people.owner.seen), [], "and isn't written into scout's own list");
  assert.ok(Object.keys(ws.state.proactive.bots.pip.people.owner.seen).length > 0);

  ws.memory.save("scout", "The next review is tomorrow.");
  seen.reply = proposal("Prepare for your review.", "prepare");
  await tick(ws, "scout", "manual");
  assert.equal(seen.prompts.length, 2, "Check now wakes it whatever the other did");
  assert.equal(ws.state.proactive.bots.scout.people.owner.pings, 1);
  assert.equal(ws.state.proactive.bots.pip.people.owner.pings, 1, "its count is its own");
  assert.equal(ws.state.proactive.bots.pip.people.owner.log.length, 1);
  assert.equal(ws.state.proactive.bots.scout.people.owner.log.length, 1);

  ws.state.proactive.bots.pip.people.owner.pings = 3;
  failedRun(ws, "worse", ws.createChat("patch"), "Backups");
  seen.reply = proposal("Backups failed.");
  await tick(ws, "pip");
  assert.equal(seen.prompts.length, 3, "pip keeps checking past the daily preference");
  assert.equal(ws.proactive.view("pip").pings, 4);
  assert.equal(ws.state.runs.find(r => r.proactive).delivery.to, "chat");
  await tick(ws, "scout");
  assert.equal(seen.prompts.length, 3, "the receipt still deduplicates across bots");
});

for (const detailCode of ["unsupported_claim", "uncited_claim", "invalid_verdict", "invalid_json"]) {
  test(`#1155: ${detailCode} keeps the agent's alert after the daily count with a shared Feed`, async t => {
    const current = team();
    const { ws, seen } = setup(t, { team: current });
    on(ws, "pip", { deliver: "feed", sweepHours: 0, watch: ["runs"], maxPerDay: 3 });
    const p = ws.proactive, gate = p.gate("pip");
    Object.assign(gate, { day: p.view("pip").day, pings: 3 });
    current.spaces = { [ws.spaces.forCards("owner", "feed").id]: { access: "link" } };
    failedRun(ws, "report", ws.createChat("patch"), "Report");
    seen.reply = prompt => JSON.stringify({ candidates: [{ notify: true, title: "Report failed", body: "Check the latest run.",
      refs: [packet(prompt)[0].id] }] });
    if (detailCode === "unsupported_claim") {
      stubVerifier(ws, () => ({ unsupported: "title", notify: false }));
    } else {
      ws.upkeep.runPassModel = async (_, { prompt }) => {
        const { candidates: [row] } = JSON.parse(prompt);
        if (detailCode === "invalid_json") return { text: "broken audit reply" };
        const verdicts = detailCode === "uncited_claim" ? [{ id: row.id, sources: [], claims: [] }] : [];
        return { text: JSON.stringify({ verdicts }) };
      };
    }
    await tick(ws, "pip");
    const run = ws.state.runs.find(r => r.proactive);
    const trace = ws.proactiveTrace("pip", run.id);
    const [selected] = trace.candidates;
    assert.equal(selected.detailCode, detailCode);
    assert.equal(selected.auditDropped, true);
    assert.equal(trace.outcome, "alerted", JSON.stringify(trace.filters));
    assert.equal(selected.status, "selected");
    assert.equal(selected.title, "Report failed");
    assert.equal(selected.body, "Check the latest run.");
    assert.equal(selected.verification, undefined);
    assert.ok(trace.filters.every(f => f.result === "pass"));
    assert.equal(run.delivery.to, "chat");
    assert.equal(ws.chat(run.delivery.chatId).messages.at(-1).text, "Report failed\n\nCheck the latest run.");
    assert.equal(ws.board.items.length, 0);
    assert.notEqual(run.notify, false);
    assert.equal(gate.overflow, undefined);
    assert.equal(gate.pings, 4);
    assert.ok(gate.told["run:report"]);
    await tick(ws, "pip", "manual");
    assert.equal(gate.alerts.length, 1, "a fallback is still a receipt");
  });
}

test("#1155: an unrelated change in audit context cannot veto an invalid-verdict fallback", async t => {
  const { ws, seen } = setup(t);
  on(ws, "pip", { sweepHours: 0, maxPerDay: 3 });
  Object.assign(ws.proactive.gate("pip"), { day: ws.proactive.view("pip").day, pings: 4 });
  failedRun(ws, "job", ws.createChat("patch"), "Build");
  seen.reply = proposal("Build failed");
  ws.upkeep.runPassModel = async (_, { prompt }) => {
    const { candidates: [row] } = JSON.parse(prompt);
    ws.memory.save("pip", "An unrelated new interest in pottery.");
    return { text: JSON.stringify({ verdicts: [{ id: row.id, notify: false }] }) };
  };
  await tick(ws, "pip");
  const run = ws.state.runs.find(r => r.proactive);
  const trace = ws.proactiveTrace("pip", run.id);
  assert.equal(trace.candidates[0].detailCode, "invalid_verdict");
  assert.equal(trace.candidates[0].reason, "unverified");
  assert.equal(trace.outcome, "alerted", JSON.stringify(trace.filters));
  assert.equal(trace.filters.some(f => f.name === "rate_limit" || f.name === "freshness"), false);
  assert.equal(trace.candidates[0].title, "Build failed");
  assert.match(trace.candidates[0].body, /This affects the next step/);
  assert.match(ws.chat(run.delivery.chatId).messages.at(-1).text, /^Build failed/);
});

test("#1155: invalid audit cannot bypass withdrawn evidence or expose a deferred preview", async t => {
  const { ws, seen } = setup(t);
  on(ws, "pip", { sweepHours: 0 });
  failedRun(ws, "job", ws.createChat("patch"), "Build");
  seen.reply = proposal("Private build details");
  ws.upkeep.runPassModel = async () => {
    ws.state.runs.find(r => r.id === "job").status = "Completed";
    return { text: "broken audit reply" };
  };
  await tick(ws, "pip");
  const run = ws.state.runs.find(r => r.proactive);
  const trace = ws.proactiveTrace("pip", run.id);
  assert.equal(trace.outcome, "deferred");
  assert.ok(trace.filters.some(f => f.name === "freshness"));
  assert.doesNotMatch(JSON.stringify(trace), /Private build details/);
  assert.equal(run.delivery, undefined);
});

test("the daily count informs the agent without redirecting or muting a selected chat alert", async t => {
  const { ws, seen } = setup(t);
  on(ws, "pip", { sweepHours: 0, maxPerDay: 3, watch: ["runs"] });
  const p = ws.proactive, gate = p.gate("pip");
  Object.assign(gate, { day: p.view("pip").day, pings: 3 });
  assert.equal(p.view("pip").alertPolicy, "agent");
  const { chat, entry } = p.routine("pip");
  failedRun(ws, "one", ws.createChat("patch"), "Report");
  seen.reply = proposal("The report failed.");
  await tick(ws, "pip");
  const run = ws.state.runs.find(r => r.proactive);
  assert.equal(run?.delivery?.to, "chat");
  assert.notEqual(run.notify, false);
  assert.equal(desktopNote({ type: "turn", run, chat }, { settings: ws.state.settings }).chatId, run.delivery.chatId);
  assert.match(seen.prompts[0], /today: 3\. Daily preference: 3/);
  assert.equal(entry.deliver.to, "chat");
  assert.equal(entry.notify, undefined);
  assert.equal(ws.chat(run.delivery.chatId).messages.at(-1).proactiveRunId, run.id);
  assert.equal(ws.board.items.length, 0);
  const trace = ws.proactiveTraces("pip", { runId: run.id })[0];
  assert.equal(trace.delivery.chatId, run.delivery.chatId);
  assert.ok(!trace.filters.some(f => f.name === "rate_limit"));
  assert.equal(trace.candidates[0].status, "selected");
  assert.equal(gate.pings, 4);
  assert.equal(gate.log[0].outcome, "alerted");
  assert.ok(gate.told["run:one"]);
  await tick(ws, "pip");
  assert.equal(seen.prompts.length, 1);
  assert.equal(gate.alerts.length, 1);
  gate.day = "2001-01-01";
  assert.equal(p.view("pip").pings, 0, "the panel resets even before a wake");
  failedRun(ws, "two", ws.createChat("patch"), "Archive");
  seen.reply = proposal("The archive failed.");
  await tick(ws, "pip");
  assert.equal(ws.state.runs.find(r => r.proactive).delivery.to, "chat");
  assert.equal(gate.pings, 1);
});

test("skipped wakes trace transitions once without manufacturing a run, including the scheduler's busy path", t => {
  const { ws, seen } = setup(t);
  on(ws, "pip", { sweepHours: 0, watch: [], maxPerDay: 3 });
  const p = ws.proactive, gate = p.gate("pip"), { chat, entry } = p.routine("pip");
  const now = Date.now();
  const skip = at => { for (let i = 0; i < 2; i++) assert.equal(p.wake("pip", "scheduled", at + i), null); };
  skip(now);
  gate.pings = 3;
  skip(now + 10);
  ws.active.set(chat.id, {});
  entry.nextAt = now;
  tickChatSchedules(ws, now + 20);
  tickChatSchedules(ws, now + 21);
  assert.equal(entry.nextAt, now, "a busy check stays due");
  ws.active.delete(chat.id);
  ws.closing = true;
  skip(now + 30);
  ws.closing = false;
  Object.defineProperty(p, "zone", { value: "UTC" });
  ws.state.settings.notifications.quietHours = { enabled: true, from: "22:00", to: "06:00" };
  const night = new Date(now).setUTCHours(23, 0, 0, 0) + 24 * HOUR;
  skip(night);
  skip(night + 8 * HOUR);
  skip(night + 24 * HOUR);
  const rows = ws.proactiveTraces("pip", {}).reverse();
  assert.deepEqual(rows.map(r => r.filters[0].name), ["no_changes", "busy", "closing", "quiet_hours", "no_changes", "quiet_hours"]);
  assert.ok(rows.every(r => !r.runId && r.outcome === "deferred" && !r.sources.length && !r.candidates.length));
  assert.equal(seen.prompts.length, 0);
});

test("restarting while paused does not record another identical skip", t => {
  const { ws, dir } = setup(t);
  const hours = { enabled: true, from: "10:00", to: "11:00", days: [(new Date().getUTCDay() + 3) % 7] };
  on(ws, "pip", { activeHours: hours });
  assert.equal(ws.proactive.wake("pip", "scheduled"), null);
  const reopened = setup(t, { dir }).ws;
  assert.deepEqual(reopened.proactive.config("pip").activeHours, hours);
  assert.equal(reopened.proactive.wake("pip", "scheduled"), null);
  assert.equal(reopened.proactiveTraces("pip", { topic: "active_hours" }).length, 1);
});

test("old overflow pointers get a fresh check after restart even above the daily preference", async t => {
  const current = team();
  const { ws, dir } = setup(t, { team: current });
  on(ws, "pip", { sweepHours: 0, watch: ["runs"], maxPerDay: 3 });
  const p = ws.proactive, gate = p.gate("pip");
  Object.assign(gate, { day: p.view("pip").day, pings: 3, overflow: { keys: ["run:held", "run:resolved"] } });
  const feed = ws.spaces.forCards("owner", "feed");
  current.spaces = { [feed.id]: { access: "link" } };
  const first = ws.createChat("patch");
  failedRun(ws, "held", first, "Report");
  assert.equal("overflow" in p.view("pip"), false);
  failedRun(ws, "resolved", ws.createChat("patch"), "Archive");
  ws.state.runs.find(r => r.id === "resolved").status = "Completed";
  ws.save();
  const restarted = setup(t, { team: current, dir });
  restarted.seen.reply = proposal("The report still needs attention.");
  await tick(restarted.ws, "pip");
  assert.match(restarted.seen.prompts[0], /Report/);
  assert.doesNotMatch(restarted.seen.prompts[0], /Archive/);
  const delivered = restarted.ws.state.runs.find(r => r.proactive);
  assert.equal(delivered.delivery.to, "chat");
  assert.match(restarted.ws.chat(delivered.delivery.chatId).messages.at(-1).text, /still needs attention/);
  assert.equal(restarted.ws.proactive.gate("pip").overflow, undefined);
  await tick(restarted.ws, "pip");
  assert.equal(restarted.seen.prompts.length, 1, "no polling after delivery");
});

test("past spend never pauses checks after the daily alert count, and quiet checks still report cost", async t => {
  const { ws, seen } = setup(t);
  on(ws, "pip", { sweepHours: 1, maxPerDay: 3 });
  const gate = ws.proactive.gate("pip");
  Object.assign(gate, { day: ws.proactive.view("pip").day, pings: 3 });
  ws.upkeep.recordSpend("pip", 20);
  assert.equal(ws.proactive.view("pip").checkStatus.paused, undefined);
  seen.reply = () => {
    const run = ws.state.runs.find(r => r.proactive);
    run.usage = { ...run.usage, apiCost: 0.02, priced: true };
    return "[SILENT]";
  };
  await tick(ws, "pip");
  assert.equal(seen.prompts.length, 1);
  assert.equal(ws.upkeep.dailySpendUsd("pip"), 20.02);
  await tick(ws, "pip");
  assert.equal(seen.prompts.length, 1, "no second sweep on an idle tick");
});

test("a costly follow-up honors a muted private Feed and counts the delivery once", async t => {
  const { ws, seen } = setup(t);
  on(ws, "pip", { deliver: "feed", people: { owner: { on: true, notify: false } }, sweepHours: 1, maxPerDay: 3, watch: ["runs"] });
  const p = ws.proactive, gate = p.gate("pip");
  Object.assign(gate, { day: p.view("pip").day, pings: 3 });
  failedRun(ws, "over", ws.createChat("patch"), "Report");
  seen.reply = prompt => {
    const run = ws.state.runs.find(r => r.proactive);
    run.usage = { ...run.usage, apiCost: seen.prompts.length, priced: true };
    return proposal("Check the report.")(seen.prompts[0]);
  };
  p.sourceFollowUp = () => "Follow up";
  const calls = stubVerifier(ws);
  await tick(ws, "pip");
  assert.equal(seen.prompts.length, 2);
  assert.equal(calls.length, 1);
  assert.equal(ws.upkeep.dailySpendUsd("pip"), 2);
  assert.ok(gate.seen["run:over"]);
  assert.equal(gate.log[0].outcome, "alerted");
  assert.equal(gate.pings, 4);
  const run = ws.state.runs.find(r => r.proactive);
  assert.equal(run.notify, false);
  assert.equal(ws.proactiveTrace("pip", run.id).outcome, "alerted");
  assert.equal(ws.board.items.length, 1);
  assert.equal(ws.board.items[0].title, "Check the report.");
});

test("an extra check crossing home midnight delivers against the new day without overriding a person's mute", async t => {
  const { ws, seen } = setup(t);
  ws.setPreferences({ timezones: { home: "America/Chicago" } });
  const p = ws.proactive;
  let now = Date.parse("2026-12-16T05:59:59Z");
  t.mock.method(Date, "now", () => now);
  for (const [i, notify] of [true, false].entries()) {
    on(ws, "pip", { people: { owner: { on: true, notify } }, maxPerDay: 3, watch: ["runs"], sweepHours: 0 });
    const gate = p.gate("pip");
    Object.assign(gate, { day: p.view("pip").day, pings: 3 });
    failedRun(ws, `roll-${i}`, ws.createChat("patch"), `Report ${i}`);
    seen.reply = prompt => {
      assert.equal(ws.state.runs.find(r => r.proactive).recovery.proactiveCheck.extraCheck, true);
      now += 2000;
      return proposal(`Check report ${i}.`)(prompt);
    };
    await tick(ws, "pip");
    const run = ws.state.runs.find(r => r.proactive);
    assert.equal(run.delivery?.to, "chat");
    assert.equal(run.notify !== false, notify);
    assert.equal(gate.pings, 1);
    assert.equal(gate.log[0].outcome, "alerted");
    assert.equal(ws.proactiveTraces("pip", { runId: run.id })[0].filters.some(f => f.name === "rate_limit"), false);
    now += 24 * HOUR - 2000;
  }
});

test("rechecking a held finding forces one sweep, even if the turn fails or is deferred", t => {
  const { ws } = setup(t);
  on(ws, "pip", { sweepHours: 6, watch: [] });
  const p = ws.proactive, gate = p.gate("pip"), { chat } = p.routine("pip");
  const start = Date.now();
  for (const [index, result] of [{ deferred: true }, { failed: true }].entries()) {
    const at = start + index * 24 * HOUR;
    gate.overflow = { keys: [] };
    gate.lastSweepAt = at - HOUR;
    const check = p.wake("pip", "scheduled", at);
    assert.ok(check?.sweep);
    p.finished({ id: `retry-${index}`, chatId: chat.id, status: result.failed ? "Failed" : "Completed", silent: true, finished: at }, { ...check, ...result });
    assert.ok(gate.overflow, "a failed check is not a receipt");
    assert.equal(p.wake("pip", "scheduled", at + HOUR), null, "no off-cadence account poll");
    assert.ok(p.wake("pip", "scheduled", at + 6 * HOUR)?.sweep);
  }
});

test("a geofence receipt counts only bots whose owner check actually started", async t => {
  const { ws, seen } = setup(t);
  on(ws, "pip", { watch: [], sweepHours: 0 });
  ws.proactive.current = () => false;
  const reply = await ws.proactive.onGeofence({ label: "Test", event: "enter", at: Date.now() });
  assert.equal(reply.delivered, false);
  assert.deepEqual(reply.bots, []);
  assert.equal(seen.options.length, 0);
});

test("reaching the daily count mid-check does not redirect it; closing active hours still prevents verification", async t => {
  const { ws, seen } = setup(t);
  on(ws, "pip", { sweepHours: 1, maxPerDay: 3, watch: ["runs"] });
  const p = ws.proactive, gate = p.gate("pip");
  failedRun(ws, "midrun", ws.createChat("patch"), "Build");
  seen.reply = prompt => {
    gate.pings = 3;
    return proposal("Build needs attention.")(prompt);
  };
  await tick(ws, "pip");
  assert.equal(ws.state.runs.find(r => r.proactive).delivery.to, "chat");
  assert.notEqual(ws.state.runs.find(r => r.proactive).notify, false);
  const calls = stubVerifier(ws);
  failedRun(ws, "later", ws.createChat("patch"), "Archive");
  seen.reply = prompt => {
    p.setBot("pip", { activeHours: { enabled: true, from: "02:00", to: "02:01", days: [(new Date().getUTCDay() + 3) % 7] } });
    return proposal("Archive needs attention.")(prompt);
  };
  await tick(ws, "pip");
  assert.equal(calls.length, 0);
  assert.equal(ws.state.runs.find(r => r.proactive).delivery, undefined);
  assert.equal(ws.proactiveTraces("pip", { topic: "active_hours" })[0].outcome, "deferred");
  assert.equal(gate.seen["run:later"], undefined);
  assert.equal(ws.board.items.length, 0);
});

test("active hours are validated, preserved across unrelated patches, and migrate off by default", () => {
  const hours = { enabled: true, from: "22:00", to: "06:00", days: [1, 5] };
  const config = botProactiveField({ activeHours: hours });
  assert.deepEqual(botProactiveField({ every: 15 }, config).activeHours, hours);
  assert.deepEqual(migrateProactive({ bots: { pip: config } }, { shape: 4 }).settings.bots.pip.activeHours, hours);
  assert.equal(botProactiveField({}).activeHours.enabled, false);
  for (const bad of [{ enabled: 1 }, { from: "7:00" }, { from: "24:00" }, { to: "22:00" }, { to: "06:60" }, { days: [] }, { days: [7] }, { days: [1.5] }, { timezone: "UTC" }]) {
    assert.throws(() => botProactiveField({ activeHours: { ...hours, ...bad } }), /active hours/i);
  }
});

test("the opening weekday owns the overnight tail; a missed opening forces just one sweep", t => {
  const { ws } = setup(t);
  t.mock.method(Date, "now", () => Date.parse("2026-12-19T04:00Z"));
  const p = ws.proactive;
  Object.defineProperty(p, "zone", { value: "America/Chicago" });
  const activeHours = { enabled: true, from: "22:00", to: "06:00", days: [5] };
  on(ws, "pip", { sweepHours: 12, activeHours, watch: [] });
  const open = Date.parse("2026-12-19T04:00Z"), gate = p.gate("pip");
  gate.lastSweepAt = open - HOUR;
  for (const trigger of ["manual", "scheduled", "brief", "geofence"]) assert.equal(p.wake("pip", trigger, open - 1), null);
  assert.equal(p.wake("pip", "scheduled", open)?.sweep, true);
  gate.lastSweepAt = open;
  assert.equal(p.wake("pip", "scheduled", open + 3 * HOUR), null);
  assert.equal(p.wake("pip", "manual", open + 8 * HOUR - 1)?.sweep, true);
  assert.equal(p.wake("pip", "manual", open + 8 * HOUR), null);
  assert.equal(p.wake("pip", "manual", open + 24 * HOUR), null);
  assert.equal(p.wake("pip", "manual", open - 20 * HOUR), null, "Friday morning belongs to Thursday");
  assert.equal(ws.proactiveTraces("pip", { topic: "active_hours" }).length, 2);
});

test("active hours use local civil time through the missing and repeated hours and respect quiet hours", t => {
  const { ws } = setup(t);
  const p = ws.proactive, zone = "America/Chicago";
  Object.defineProperty(p, "zone", { value: zone });
  const activeHours = { enabled: true, from: "02:30", to: "04:00", days: [0] };
  on(ws, "pip", { sweepHours: 12, watch: [], activeHours });
  const gate = p.gate("pip"), spring = Date.parse("2026-03-08T08:00Z");
  gate.lastSweepAt = spring - HOUR;
  assert.equal(p.wake("pip", "scheduled", spring - 1), null);
  assert.equal(p.wake("pip", "scheduled", spring)?.sweep, true, "03:00 is the first existing minute");
  assert.equal(p.wake("pip", "scheduled", spring + HOUR), null);
  p.setBot("pip", { activeHours: { ...activeHours, from: "01:15", to: "01:45" } });
  const fall = Date.parse("2026-11-01T06:15Z");
  assert.equal(p.wake("pip", "scheduled", fall)?.sweep, true);
  gate.lastSweepAt = fall;
  assert.equal(p.wake("pip", "manual", fall + 30 * 60_000), null);
  assert.equal(p.wake("pip", "scheduled", fall + HOUR), null, "the repeated hour is not a second opening sweep");
  assert.ok(p.wake("pip", "manual", fall + HOUR));
  ws.state.settings.notifications.quietHours = { enabled: true, from: "23:00", to: "01:30" };
  assert.equal(p.wake("pip", "scheduled", fall + HOUR), null);
});

test("panel uses the next eligible host tick, including narrow windows and overlaps with quiet hours", t => {
  const { ws } = setup(t);
  const p = ws.proactive, zone = "America/Chicago";
  const start = Date.parse("2026-12-18T12:55Z"); // Fri 06:55
  t.mock.method(Date, "now", () => start);
  Object.defineProperty(p, "zone", { value: zone });
  const activeHours = { enabled: true, from: "07:05", to: "07:20", days: [1, 5] };
  on(ws, "pip", { activeHours, every: 60 });
  const status = () => p.view("pip").checkStatus;
  assert.deepEqual(status(), { zone, paused: "active_hours", nextAt: start + 10 * 60_000 });
  ws.state.settings.notifications.quietHours = { enabled: true, from: "22:00", to: "07:10" };
  assert.equal(status().nextAt, start + 15 * 60_000);
  Date.now.mock.mockImplementation(() => start + 11 * 60_000);
  assert.equal(status().paused, "quiet_hours");
  ws.state.settings.notifications.quietHours = { enabled: true, from: "22:00", to: "08:00" };
  assert.equal(status().nextAt, undefined, "no eligible window");
});

test("the real scheduler checks once at a narrow opening, including a spring-forward start", async t => {
  const { ws, seen } = setup(t);
  const opening = Date.parse("2026-03-08T08:00Z");
  let now = opening - 65 * 60_000;
  t.mock.method(Date, "now", () => now);
  ws.setPreferences({ timezones: { home: "America/Chicago" } });
  on(ws, "pip", { sweepHours: 12, every: 120, watch: [], activeHours: { enabled: true, from: "02:30", to: "03:05", days: [0] } });
  const { entry } = ws.proactive.routine("pip");
  ws.proactive.gate("pip").lastSweepAt = now;
  assert.equal(ws.proactive.view("pip").checkStatus.nextAt, opening);
  assert.equal(entry.nextAt, opening);
  tickChatSchedules(ws, opening - 1);
  assert.equal(seen.prompts.length, 0);
  now = opening;
  const turn = new Promise(resolve => ws.events.once("turn", resolve));
  tickChatSchedules(ws, now);
  await turn;
  assert.equal(ws.proactive.gate("pip").lastSweepAt, opening);
  assert.equal(seen.prompts.length, 1);
  now = entry.nextAt;
  tickChatSchedules(ws, now);
  assert.equal(ws.state.runs.filter(r => r.proactive).length, 1);
});

test("changing quiet or active hours replaces an earlier off-cadence opening; disabled defaults restore the clock", t => {
  const { ws } = setup(t);
  const now = Date.parse("2026-12-18T13:00:00Z");
  t.mock.method(Date, "now", () => now);
  ws.setPreferences({ timezones: { home: "America/Chicago" } });
  const activeHours = { enabled: true, from: "07:05", to: "07:20" };
  on(ws, "pip", { activeHours, every: 60 });
  const { entry } = ws.proactive.routine("pip");
  assert.equal(entry.nextAt, now + 5 * 60_000);
  ws.setPreferences({ notifications: { quietHours: { enabled: true, from: "23:00", to: "07:10" } } });
  assert.equal(entry.nextAt, now + 10 * 60_000);
  ws.proactive.setBot("pip", { activeHours: { ...activeHours, from: "07:15" } });
  assert.equal(entry.nextAt, now + 15 * 60_000);
  ws.proactive.setBot("pip", { activeHours: { ...activeHours, enabled: false } });
  assert.equal(entry.nextAt, now + HOUR);
  assert.equal(ws.proactive.view("pip").checkStatus.nextAt, entry.nextAt);
});

test("first eligible tick after quiet hours sweeps even with a recent manual read", (t) => {
  const { ws } = setup(t);
  Object.defineProperty(ws.proactive, "zone", { value: "America/Chicago" });
  ws.setPreferences({ notifications: { quietHours: { enabled: true, from: "23:00", to: "07:00" } } });
  on(ws, "pip", { sweepHours: 3, watch: ["context"] });
  const gate = ws.proactive.gate("pip", "owner");
  const end = Date.UTC(2026, 11, 14, 13);
  gate.lastSweepAt = end - HOUR;
  assert.equal(ws.proactive.wake("pip", "scheduled", end - 1), null);
  const first = ws.proactive.wake("pip", "scheduled", end);
  assert.equal(first?.sweep, true);
  gate.lastSweepAt = end;
  gate.contextKey = first.contextKey;
  assert.equal(ws.proactive.wake("pip", "scheduled", end + HOUR / 4), null);
});

test("the gate wakes the bot once per signal, sweeps on its clock, and keeps quiet hours", async (t) => {
  const { ws, seen } = setup(t);
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", { sweepHours: 0, maxPerDay: 3 });
  const go = (trigger) => tick(ws, "pip", trigger);

  await go();
  assert.equal(seen.prompts.length, 0, "nothing new and no sweep: no model");

  failedRun(ws, "bad", ws.createChat("pip"), "Bills");
  await go();
  assert.equal(seen.prompts.length, 1);
  assert.match(seen.prompts[0], /\[SILENT\]/);
  assert.equal(ws.state.runs.find((r) => r.proactive).silent, true);
  assert.equal(ws.state.proactive.bots.pip.people.owner.log[0].outcome, "silent");

  await go();
  assert.equal(seen.prompts.length, 1, "the same signal never wakes it twice");
  await go("manual");
  assert.equal(seen.prompts.length, 2, "Check now always wakes it");

  ws.memory.save("pip", "The Bills routine depends on the Gmail sign-in.");
  seen.reply = proposal("Refresh the Gmail sign-in used by the Bills routine.", "unblock");
  ws.proactive.setBot("pip", { sweepHours: 1 });
  ws.state.proactive.bots.pip.people.owner.lastSweepAt = 0;
  await go();
  assert.equal(seen.prompts.length, 3, "a due sweep wakes it");
  assert.match(seen.prompts[2], /Read current records/, "the owner's bot may look at the sources its tools reach");
  assert.equal(ws.state.proactive.bots.pip.people.owner.log[0].outcome, "alerted");
  assert.equal(ws.state.proactive.bots.pip.people.owner.pings, 1);
  assert.match(ws.proactive.prompt("pip", ws.proactive.wake("pip", "manual")), /already told the person[\s\S]*Gmail sign-in/);

  ws.state.proactive.bots.pip.people.owner.pings = 3;
  ws.state.proactive.bots.pip.people.owner.lastSweepAt = 0;
  await go();
  assert.equal(seen.prompts.length, 4, "the daily count does not hold back the sweep");
  assert.equal(ws.proactive.view("pip").pings, 3);

  ws.state.proactive.bots.pip.people.owner.pings = 0;
  ws.setPreferences({ notifications: { quietHours: { enabled: true, from: "00:00", to: "23:59" } } });
  await go();
  assert.equal(seen.prompts.length, 4, "quiet hours hold it");
});

test("a quiet local check leaves an unresolved signal for one scheduled account sweep, without waking other bots early", async (t) => {
  const { ws, seen } = setup(t);
  for (const id of ["pip", "scout"]) {
    on(ws, id, { sweepHours: 3, watch: ["tasks"] });
    ws.proactive.gate(id).lastSweepAt = Date.now();
  }
  const blocked = { id: "art", title: "Print posters", status: "blocked", updatedAt: Date.now() - 5 * HOUR };
  ws.state.tasks.push(blocked, { ...blocked, id: "old", title: "Order paper" });
  await tick(ws, "pip");
  assert.match(seen.prompts[0], /Print posters/);
  assert.equal(ws.proactive.wake("scout", "scheduled"), null);
  assert.equal(ws.proactive.wake("pip", "scheduled"), null);
  ws.state.tasks.find((t) => t.id === "old").status = "done";
  ws.proactive.gate("scout").lastSweepAt = 0;
  await tick(ws, "scout");
  assert.match(seen.prompts[1], /Print posters/);
  assert.doesNotMatch(seen.prompts[1], /Order paper/);
  await tick(ws, "pip", "manual");
  assert.doesNotMatch(seen.prompts[2], /Print posters/);
});

test("an unassigned personal goal reaches the sole context watcher without moving other goals", async (t) => {
  const { ws, seen } = setup(t);
  const first = ws.state.bots[0].id;
  const watcher = first === "pip" ? "scout" : "pip";
  const original = ws.board.createGoal({ title: "Existing goal" });
  on(ws, watcher, { watch: ["context"], sweepHours: 0 });
  const goal = ws.board.createGoal({ title: "Arrange rehearsal", spaceId: original.spaceId });
  assert.equal(goal.botId, watcher);
  const assigned = ws.board.createGoal({ title: "Pinned goal", botId: first });
  assert.equal(assigned.botId, first);
  assert.equal(ws.board.createGoal({ title: "Child", parentGoalId: original.id }).botId, first);
  await tick(ws, watcher);
  assert.match(seen.prompts[0], /Arrange rehearsal/);
  assert.doesNotMatch(JSON.stringify(packet(seen.prompts[0])), /Existing goal|Pinned goal|Child/);
  on(ws, first, { watch: ["context"] });
  assert.equal(ws.board.createGoal({ title: "Two watchers" }).botId, first);
});

test("deadline and progress changes on an older goal wake only its bot, without disclosing progress notes", async (t) => {
  const { ws, seen } = setup(t);
  on(ws, "pip", { sweepHours: 0, watch: ["context"] });
  const goal = ws.board.post("pip", { kind: "goal", title: "Apply to the show", body: "details ".repeat(80) });
  for (let i = 0; i < 4; i++) ws.board.post("pip", { kind: "goal", title: `Study ${i}` });
  ws.board.post("scout", { kind: "goal", title: "Another bot's goal" });
  await tick(ws, "pip");
  const deadline = Date.now() + 3 * HOUR;
  ws.board.update("pip", goal.id, { deadlineAt: deadline });
  await tick(ws, "pip");
  assert.equal(seen.prompts.length, 2);
  const goals = packet(seen.prompts.at(-1)).filter((e) => e.id.startsWith("goal-"));
  assert.equal(goals.length, 4);
  assert.ok(goals.some((g) => g.text.includes(goal.title) && g.text.includes(new Date(deadline).toISOString())));
  assert.doesNotMatch(seen.prompts.at(-1), /Another bot's goal/);
  ws.board.addGoalProgress(goal.id, { text: "Private progress detail" });
  await tick(ws, "pip");
  assert.equal(seen.prompts.length, 3);
  assert.match(seen.prompts.at(-1), /Progress entries: 1/);
  assert.doesNotMatch(seen.prompts.at(-1), /Private progress detail/);
  assert.equal(ws.proactive.wake("pip", "scheduled"), null);
  ws.board.act(goal.id, "notToday");
  await tick(ws, "pip", "manual");
  assert.doesNotMatch(seen.prompts.at(-1), /Apply to the show/);
});

test("the computer's switch off pauses every proactive bot, and on brings them back as they were", async (t) => {
  const { ws, seen } = setup(t);
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", { every: 60, instructions: "Skip newsletters." });
  on(ws, "scout", { every: 15 });
  assert.equal(managed(ws).length, 2);

  ws.setPreferences({ proactive: { enabled: false } });
  assert.deepEqual(managed(ws).map(({ entry }) => entry.enabled), [false, false]);
  assert.equal(ws.proactive.config("pip").enabled, true, "the bot's own switch is untouched");
  assert.equal(ws.proactive.view("pip").instructions, "Skip newsletters.", "the rules are the file's Tell me about");
  failedRun(ws, "bad", ws.createChat("patch"), "Bills");
  await tick(ws, "pip", "manual");
  assert.equal(seen.prompts.length, 0, "a paused agent doesn't wake, not even for Check now");

  ws.setPreferences({ proactive: { enabled: true } });
  assert.deepEqual(managed(ws).map(({ entry }) => entry.enabled), [true, true]);
  assert.equal(managed(ws).length, 2, "no routine is made twice");
  assert.equal(ws.proactive.routine("scout").entry.cron, "*/15 * * * *");
});

test("a bot's agent is turned off for good by removing its routine, its settings or the bot", async (t) => {
  const { ws } = setup(t);
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "patch");
  on(ws, "scout");
  await ws.panels.routines.remove(ws.proactive.routine("patch").chat.id);
  assert.equal(ws.proactive.config("patch").people.owner.on, false, "removing the routine turns that person's check off");
  assert.equal(ws.proactive.routine("patch"), null);
  assert.equal(ws.proactive.config("scout").people.owner.on, true, "and no other");

  await ws.agents.deleteBot("scout");
  assert.equal(ws.proactive.config("scout"), undefined);
  assert.equal(ws.state.proactive.bots.scout, undefined);

  on(ws, "patch");
  ws.proactive.setBot("patch", null);
  assert.equal(ws.proactive.config("patch"), undefined, "null forgets a bot's settings");
  assert.equal(ws.proactive.routine("patch"), null);
  assert.throws(() => on(ws, "ghost"), /Unknown bot/);
});

test("the single-bot setting of an earlier version becomes that bot's, with its routine and state kept", (t) => {
  const old = {
    enabled: true, botId: "scout", every: 15, sweepHours: 6, maxPerDay: 10, deliver: "feed", watch: ["runs"], instructions: "Be brief.",
  };
  const { ws } = setup(t, {
    before: (dir) => {
      const entry = { id: 1, routine: true, proactive: true, enabled: true, name: "Proactive agent", prompt: "x", cadence: { kind: "custom", cron: "*/15 * * * *" }, cron: "*/15 * * * *", timezone: "UTC", recurring: true, nextAt: Date.now() + 60_000, createdAt: 1, deliver: { to: "feed" } };
      const chat = { id: "c1", botId: "scout", title: "Routine · Proactive agent", time: 1, messages: [], established: false, lastScheduleId: 1, schedules: [entry] };
      writeFileSync(join(dir, "workspace.json"), JSON.stringify({ bots: starterBots, chats: [chat], runs: [], settings: { autoSummarize: 0, proactive: old }, proactive: { chatId: "c1", seen: { "run:a": 5 }, lastSweepAt: 7, day: "2026-11-22", pings: 2, log: [{ at: 1, reason: "sweep", signals: 0, outcome: "silent", runId: "r" }] } }));
    },
  });
  assert.deepEqual(ws.state.settings.proactive, {
    enabled: true,
    bots: { scout: { enabled: true, setUp: true, every: 15, sweepHours: 6, maxPerDay: 10, activeHours: { enabled: false, from: "07:00", to: "22:00" }, deliver: "feed", watch: ["runs"], instructions: "", people: { owner: { on: true, notify: true } } } },
  });
  assert.equal(ws.proactive.view("scout").instructions, "Be brief.", "its rules moved into PROACTIVE_PREFERENCES.md");
  assert.equal(ws.state.proactive.botId, undefined);
  assert.deepEqual(ws.state.proactive.bots.scout.people.owner.seen, { "run:a": 5 });
  assert.equal(ws.state.proactive.bots.scout.people.owner.pings, 2);
  assert.equal(ws.state.proactive.bots.scout.people.owner.chatId, "c1");
  assert.equal(ws.state.proactive.bots.scout.people.owner.log.length, 1);
  assert.equal(managed(ws).length, 1, "the routine is kept, not made again");
  assert.equal(managed(ws)[0].chat.id, "c1");
  ws.proactive.sync();
  assert.equal(managed(ws).length, 1);
  assert.equal(managed(ws)[0].entry.enabled, true);
});

test("older and damaged shapes are tolerated", () => {
  const mig = (settings, state) => migrateProactive(settings, state);
  assert.deepEqual(mig(undefined, undefined), { settings: { enabled: true, bots: {} }, state: { shape: 4, bots: {}, reminders: {}, snoozed: {} } });
  assert.deepEqual(mig("nope", 5).settings, { enabled: true, bots: {} });
  assert.deepEqual(mig({ enabled: true, botId: 5 }, {}).settings, { enabled: true, bots: {} });
  assert.equal(mig({ enabled: false, botId: "pip", every: 7 }, {}).settings.bots.pip.every, 30, "a value that is no longer valid is the usual one");
  assert.equal(mig({ enabled: false, botId: "pip" }, {}).settings.bots.pip.enabled, false);
  const current = { enabled: true, bots: { pip: { enabled: true, person: "m_a", every: 60 }, bad: 3, other: { every: 999 } } };
  const kept = mig(current, { bots: { pip: { pings: 1 } } });
  assert.deepEqual(kept.settings.bots.pip.people, { m_a: { on: true, notify: true } });
  assert.equal(kept.settings.bots.pip.every, 60);
  assert.equal(kept.settings.bots.bad, undefined);
  assert.equal(kept.settings.bots.other.every, 30);
  assert.deepEqual(kept.settings.bots.other.people, { owner: { on: false, notify: true } });
  assert.equal(kept.state.bots.pip.people.m_a.pings, 1);
  assert.deepEqual(mig(kept.settings, kept.state), kept, "migrating twice changes nothing");
});

test("a stopped plan keeps its age through verification and cannot alert after the run changes", async (t) => {
  const { ws } = setup(t);
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", { watch: ["runs"], sweepHours: 0 });
  const now = Date.now();
  const stopped = { id: "unfinished", chatId: ws.createChat("scout"), status: "Stopped", title: "Report",
    stoppedOpen: true, plan: { open: 2 }, time: now - 5 * HOUR, finished: now - 4 * HOUR };
  ws.state.runs.unshift(stopped);
  const check = ws.proactive.wake("pip", "scheduled", now);
  const [item] = packet(ws.proactive.prompt("pip", check));
  assert.equal(item.occurredAt, new Date(stopped.finished).toISOString());
  assert.equal(item.ageMinutes, 240);
  assert.equal(item.observed, undefined);
  let inspected;
  const verify = ws.upkeep.runPassModel;
  ws.upkeep.runPassModel = async (_, { prompt }) => {
    [inspected] = JSON.parse(prompt).evidence;
    const verdict = await verify(_, { prompt });
    stopped.finished = now - HOUR;
    return verdict;
  };
  const { chat } = ws.proactive.routine("pip");
  const reply = await ws.proactive.decide(chat, check, { candidates: [candidate("Report stopped", [item.id])] });
  assert.equal(inspected.occurredAt, item.occurredAt);
  assert.equal(inspected.ageMinutes, 240);
  assert.equal(reply, "[SILENT]");
  assert.equal(check.deferred, true);
  assert.equal(check.choice, undefined);
});

test("missing finish times use start time but invalid times cannot become fresh run alerts", () => {
  const run = { id: "delayed", chatId: "c", status: "Stopped", stoppedOpen: true, plan: { open: 1 }, time: NOW - HOUR };
  const collect = (finished) => signals({ runs: [{ ...run, finished }] }, [], ["runs"], NOW, { run: () => true }, new Set(["stopped:delayed"]));
  assert.equal(collect(undefined)[0].when, run.time);
  for (const bad of [0, -1, NaN, Infinity, 9e15]) assert.deepEqual(collect(bad), []);
});

test("signals come from failed routine runs, waiting tasks and unanswered requests, within a person's scope", () => {
  const state = {
    runs: [
      { id: "r1", scheduleId: 1, status: "Needs you", title: "Bills", detail: "Gmail expired", finished: NOW - HOUR, chatId: "c" },
      { id: "r2", status: "Needs you", title: "A chat", finished: NOW - HOUR, chatId: "c" },
      { id: "r3", scheduleId: 1, status: "Needs you", title: "Old", finished: NOW - 48 * HOUR, chatId: "c" },
      { id: "r4", scheduleId: 1, status: "Needs you", title: "Private", finished: NOW - HOUR, chatId: "other" },
    ],
    tasks: [
      { id: "t1", status: "review", title: "Draft", updatedAt: NOW - 5 * HOUR },
      { id: "t2", status: "review", title: "Fresh", updatedAt: NOW - HOUR },
    ],
  };
  const requests = [{ id: "q1", kind: "permission", title: "Run rm", chatId: "c", time: NOW - HOUR }];
  const everything = { run: (run) => run.chatId === "c", task: () => true, request: () => true };
  const keys = signals(state, requests, ["runs", "tasks", "requests"], NOW, everything).map((s) => s.key.split(":").slice(0, 2).join(":"));
  assert.deepEqual(keys, ["run:r1", "task:t1", "request:q1"]);
  assert.deepEqual(signals(state, requests, ["tasks"], NOW, everything).length, 1);
  assert.deepEqual(signals(state, requests, ["runs", "tasks", "requests"], NOW, { run: () => false, task: () => false, request: () => false }), []);
});

// ── Team members ────────────────────────────────────────────────────────────────────────────────

const role = (id, name, agents, bots) => ({ id, name, perms: { agents, today: ["view", "use"], skills: ["read"], mcp: ["view"], plugins: ["view"], settings: ["view", "manage"] }, bots });
const team = () => {
  const base = defaultTeam();
  return {
    ...base,
    roles: [...base.roles, role("r_mgr", "Manager", ["view", "chat", "manage"], ["pip"])],
    groups: [...base.groups, { id: "g_mgr", name: "Managers", roleId: "r_mgr" }],
    members: [
      { id: "m_avery", name: "Avery", groupId: "g_mgr", joinedAt: 1, deviceIds: [] },
      { id: "m_blake", name: "Blake", groupId: "g_mgr", joinedAt: 1, deviceIds: [] },
      { id: "m_casey", name: "Casey", groupId: "g_everyone", joinedAt: 1, deviceIds: [] },
    ],
  };
};
const member = (id, name) => ({ kind: "member", memberId: id, name });
const avery = member("m_avery", "Avery");
const bots = ["pip", "scout"].map((id) => ({ id }));
const lookups = { bot: (id) => bots.find((bot) => bot.id === id) };

// Who may change what, and what each person is sent, are in proactive-team.test.mjs.
test("a member whose role sees a bot may reach its Proactive agent; the computer's switch is the owner's", () => {
  const t = team();
  const call = (principal, method, ...args) => authorize(principal, t, method, args, lookups);
  assert.equal(call(avery, "setBotProactive", "pip", { enabled: true }), "");
  assert.match(call(avery, "setBotProactive", "scout", { enabled: true }), /isn't available to your team role/, "a bot the role can't see");
  assert.match(call(member("m_casey", "Casey"), "setBotProactive", "pip", { enabled: true }), /isn't available to your team role/, "a role that doesn't see the bot");
  assert.match(call(avery, "setPreferences", { proactive: { enabled: true } }), /display preferences only/, "the computer's switch");
  assert.equal(call({ kind: "owner" }, "setBotProactive", "scout", { enabled: true }), "");
});

test("a member's agent hears only of what that member may see, and tells that member", async (t) => {
  const { ws, seen } = setup(t, { team: team() });
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", {}, "m_avery");

  const ownerChat = ws.createChat("pip");
  const averysChat = ws.createChat("pip");
  ws.chat(averysChat).createdBy = "m_avery";
  const blakesChat = ws.createChat("pip");
  ws.chat(blakesChat).createdBy = "m_blake";
  failedRun(ws, "o", ownerChat, "Owner payroll");
  failedRun(ws, "a", averysChat, "Avery report");
  failedRun(ws, "b", blakesChat, "Blake expenses");
  ws.state.tasks = [{ id: "t", status: "blocked", title: "Owner roadmap", updatedAt: Date.now() - 9 * HOUR }];
  ws.interactions.snapshot = () => [
    { id: "q1", kind: "permission", title: "Owner approval", chatId: averysChat, time: Date.now() - HOUR },
    { id: "q2", kind: "question", title: "Owner question", chatId: ownerChat, time: Date.now() - HOUR },
    { id: "q3", kind: "question", title: "Avery question", chatId: averysChat, time: Date.now() - HOUR },
  ];
  seen.reply = proposal("Your report failed.");
  await tick(ws, "pip");

  assert.equal(seen.prompts.length, 1);
  assert.match(seen.prompts[0], /Avery report/);
  assert.match(seen.prompts[0], /Avery question/);
  assert.doesNotMatch(seen.prompts[0], /Owner|payroll|Blake|roadmap/, "nothing of the owner's or of another member's");
  assert.doesNotMatch(seen.prompts[0], /Read current records/, "and no look at the computer's own accounts");
  const said = ws.chat(ws.mainChat("pip", "m_avery")).messages.findLast((m) => m.role === "assistant");
  assert.match(said?.text, /^Your report failed\./, "the alert is in the member's chat");
  for (const id of [ownerChat, blakesChat]) assert.equal(ws.chat(id).messages.some((m) => m.text?.startsWith("Your report failed.")), false);
  assert.equal(ws.notifiesOwner(ws.proactive.routine("pip", "m_avery").chat.id), false, "and not the owner's to be told of");

  // The owner's agent is the owner's: not Avery's or Blake's private runs.
  on(ws, "scout", { sweepHours: 0 });
  await tick(ws, "scout");
  assert.match(seen.prompts[1], /Owner payroll/);
  assert.match(seen.prompts[1], /Owner roadmap/);
  assert.match(seen.prompts[1], /Owner question/);
  assert.doesNotMatch(seen.prompts[1], /Avery|Blake/);
});

test("a past conversation and a goal surface preparation without an inbox event, with no model call on the next quiet tick", async (t) => {
  const { ws, seen } = setup(t);
  const chat = ws.chat(ws.createChat("pip"));
  chat.messages.push({ role: "user", text: "I have twenty minutes between trains in York.", time: Date.now() - HOUR });
  ws.memory.save("pip", "Interested in railway photography.");
  ws.board.post("pip", { kind: "goal", title: "Build my station photo portfolio" });
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", { sweepHours: 0 });
  seen.reply = (prompt) => {
    const facts = packet(prompt);
    const from = (type) => facts.find((e) => e.id.startsWith(type + "-")).id;
    return JSON.stringify({ candidates: [
      { method: "prepare", refs: [from("goal"), from("chat"), from("memory")], title: "Use your York stop for one portfolio shot",
        why: "Your train change gives you twenty minutes to work on the station portfolio.", next: "Pick one platform detail to photograph before you board." },
      candidate("Browse photography books", [from("memory")], "discover"),
      { ...candidate("A festival is on this weekend", ["made-up-event"], "discover"), notify: false },
    ] });
  };
  await ws.panels.routines.run(ws.proactive.routine("pip").chat.id);
  const inbox = ws.chat(ws.mainChat("pip"));
  const alert = inbox.messages.at(-1);
  assert.match(alert.text, /^Use your York stop/);
  assert.match(alert.text, /twenty minutes.*\n\nPick one platform detail/s);
  assert.doesNotMatch(alert.text, /candidates|festival|books/);
  const view = ws.proactive.view("pip");
  assert.equal("score" in view.log[0], false);
  assert.equal(view.pings, 1);
  assert.equal(alert.proactiveRunId, view.log[0].runId);
  assert.ok(!JSON.stringify(view).includes("memory-"));
  await tick(ws, "pip");
  assert.equal(seen.prompts.length, 1);
  await tick(ws, "pip", "manual");
  // The alternative grounded in different evidence can win once the first was said.
  assert.match(inbox.messages.at(-1).text, /photography books/);
  await tick(ws, "pip", "manual");
  assert.equal(ws.proactive.view("pip").log[0].outcome, "silent");
  assert.equal(ws.proactive.view("pip").pings, 2);
  ws.memory.save("pip", "Prefers morning light for photographs.");
  seen.reply = "[SILENT]";
  await tick(ws, "pip");
  assert.equal(ws.proactive.view("pip").log[0].reason, "context");
  assert.match(seen.prompts.at(-1), /morning light/);
  assert.equal(ws.proactive.wake("pip", "scheduled", Date.now() + 15 * 24 * HOUR), null, "unchanged memory stays observed after operational signal receipts expire");
  const routineText = ws.proactive.routine("pip").chat.messages.map((m) => m.text).join("\n");
  assert.doesNotMatch(routineText, /"refs"|candidates|morning light/, "only the selected suggestion appears in a transcript");
});

test("chat and Feed feedback train only the recipient, survive restart, and curate the next wake", async (t) => {
  const { ws, seen, dir } = setup(t);
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", { sweepHours: 0, deliver: "feed" });
  const addInterest = (workspace, text) => workspace.memory.save("pip", text);
  const discover = (prompt) => {
    const last = packet(prompt).filter((e) => e.id.startsWith("memory-")).at(-1);
    return JSON.stringify({ candidates: [candidate("Try " + last.text, [last.id], "discover")] });
  };
  seen.reply = discover;
  addInterest(ws, "Sketching with charcoal");
  await tick(ws, "pip");
  const card = ws.board.items[0];
  assert.equal(card.proactiveRunId, ws.proactive.view("pip").log[0].runId);
  ws.board.act(card.id, "read", undefined, "owner");
  ws.board.act(card.id, "up", undefined, "m_blake");
  assert.equal(ws.proactive.view("pip").learning.rated, 0);
  ws.board.act(card.id, "down", "Not relevant", "owner");
  assert.equal(ws.proactive.view("pip").learning.rated, 1);

  ws.proactive.setBot("pip", { deliver: "chat" });
  addInterest(ws, "Painting in watercolours");
  await tick(ws, "pip");
  const run = ws.state.runs.find((r) => r.id === ws.proactive.view("pip").log[0].runId);
  const chat = ws.chat(run.delivery.chatId);
  const index = chat.messages.length - 1;
  const react = (workspace, emoji, actor) => workspace.reactToMessage(chat.id, index, chat.messages[index].time, emoji, actor);
  react(ws, "👎", "bot:pip");
  react(ws, "👎", "member:m_blake");
  assert.equal(ws.proactive.view("pip").learning.rated, 1);
  react(ws, "👎🏽", "owner");
  react(ws, "👎", "owner");
  assert.deepEqual(ws.proactive.view("pip").learning, { rated: 2, retired: ["discover from saved memory"], preferred: [] });

  const restarted = setup(t, { dir });
  addInterest(restarted.ws, "Drawing with pastels");
  restarted.seen.reply = discover;
  await tick(restarted.ws, "pip");
  assert.match(restarted.seen.prompts[0], /discover from saved memory.*"down":2/);
  assert.equal(restarted.ws.proactive.view("pip").log[0].outcome, "alerted", "prior votes do not veto a neighboring idea");
  react(restarted.ws, "👍", "owner");
  restarted.ws.board.act(card.id, "up", undefined, "owner");
  assert.deepEqual(restarted.ws.proactive.view("pip").learning, { rated: 2, preferred: ["discover from saved memory"], retired: [] });
  await tick(restarted.ws, "pip", "manual");
  assert.match(restarted.seen.prompts.at(-1), /discover from saved memory.*"up":2/);
  assert.equal(restarted.ws.proactive.view("pip").log[0].outcome, "silent", "a vote correction does not redeliver the idea");
  react(restarted.ws, "🎨", "owner");
  restarted.ws.board.act(card.id, "up", undefined, "owner");
  assert.equal(restarted.ws.proactive.view("pip").learning.rated, 0, "neutral/retracted reactions undo both training labels");
  restarted.ws.proactive.setBot("pip", null);
  on(restarted.ws, "pip");
  react(restarted.ws, "👍", "owner");
  assert.equal(restarted.ws.proactive.view("pip").learning.rated, 0, "an old delivery never trains a new setup");
});

test("the agent can decline an alert based on a standing rule without an audit overriding it", async (t) => {
  const { ws, seen } = setup(t);
  on(ws, "pip", { sweepHours: 0 });
  const rule = "Ignore kilns during the December inventory.";
  ws.memory.save("pip", rule);
  for (let i = 0; i < 37; i++) ws.memory.save("pip", "Unrelated preference " + i);
  const task = { id: "pottery", botId: "pip", title: "Inventory", status: "running" };
  ws.state.tasks.push(task);
  ws.notes.add({ kind: "finding", text: "The kiln inspection is scheduled." }, { bot: ws.bot("pip"), task, run: { taskId: task.id } });
  ws.notes.list.push({ taskId: "not-mine", text: "PRIVATE note" }, { taskId: task.id, text: "resolved note", resolved: { at: 1 } });
  const calls = stubVerifier(ws);
  seen.reply = prompt => JSON.stringify({ candidates: [{ ...candidate("Check the kilns", [packet(prompt)[0].id]), notify: false }] });
  failedRun(ws, "kiln1", ws.createChat("pip"), "Check the kilns");
  await tick(ws, "pip", "manual");
  assert.match(seen.prompts[0], /kiln inspection/);
  assert.doesNotMatch(seen.prompts[0], /PRIVATE note|resolved note/);
  assert.equal(calls.length, 0);
  assert.equal(ws.proactive.view("pip").pings, 0);
  ws.memory.write("pip", "");
  seen.reply = proposal("Check the kilns");
  failedRun(ws, "kiln2", ws.createChat("pip"), "Check the kilns again");
  await tick(ws, "pip", "manual");
  assert.equal(ws.proactive.view("pip").pings, 1);
  assert.doesNotMatch(JSON.stringify(ws.proactiveTraces("pip")), /kiln inspection|Ignore kilns/);
});

test("a delivered alert stays in the decision history despite an unsupported audit", async (t) => {
  const { ws, seen } = setup(t);
  on(ws, "pip", { sweepHours: 0 });
  const rule = { id: "kiln", bots: ["pip"], text: "No kiln checks on December 8" };
  writeJsonlFile(ownerBankPath(ws.dir, "rule"), [rule, { ...rule, id: "old", text: "ERASED", tombstone: { reason: "erased" } },
    { ...rule, id: "private", text: "OTHER BOT", bots: ["scout"], sensitivity: "sensitive" }]);
  failedRun(ws, "one", ws.createChat("pip"), "Kiln report");
  seen.reply = proposal("Unverified suggestion");
  stubVerifier(ws, () => ({ unsupported: "title" }));
  await tick(ws, "pip", "manual");
  const calls = stubVerifier(ws);
  failedRun(ws, "two", ws.createChat("pip"), "New kiln report");
  seen.reply = proposal("Check the kiln");
  await tick(ws, "pip", "manual");
  const { context } = calls[0].packet;
  assert.ok(context.memory.includes(rule.text));
  assert.doesNotMatch(JSON.stringify(context), /ERASED|OTHER BOT/);
  assert.ok(context.outcomes.some((row) => row.outcome === "alerted" && row.said === "Unverified suggestion"));
});

test("a local wake uses routine tools and shares topic recall without polling linked accounts", async (t) => {
  const { ws, seen } = setup(t);
  on(ws, "pip", { sweepHours: 0 });
  const calls = stubVerifier(ws);
  ws.wiki.search = (query) => [{ path: "pottery.md", snippet: "Fire the " + query + " after noon" }];
  ws.memory.search = (_bot, { query }) => ({ results: [{ text: "Recent decision about " + query }] });
  ws.mac.tools = () => [{ name: "mail_search", family: "mac", handler() { throw new Error("Unexpected poll"); } }];
  seen.reply = async (prompt, options) => {
    const tools = new Map(options.tools.definitions.map((tool) => [tool.name, tool]));
    for (const name of ["memory_search", "wiki_search", "note_list", "task_list"]) assert.ok(tools.has(name), name);
    assert.ok(!tools.has("mail_search"));
    for (const name of ["memory_search", "wiki_search"]) await tools.get(name).handler({ query: "kiln" });
    return proposal("Kiln check")(prompt);
  };
  failedRun(ws, "one", ws.createChat("pip"), "Kiln check");
  await tick(ws, "pip", "manual");
  assert.equal(calls.length, 1, ws.state.runs[0].detail);
  assert.deepEqual(calls[0].packet.context.recall.sort(), ["Fire the kiln after noon", "Recent decision about kiln"]);
  assert.doesNotMatch(JSON.stringify(calls[0].packet.evidence), /Fire the kiln|Recent decision/);
});

test("a built-in task read can ground a proactive suggestion without treating recall as a live source", async (t) => {
  const { ws, seen } = setup(t);
  on(ws, "pip", { sweepHours: 1 });
  ws.state.tasks.push({ id: "batch", botId: "pip", title: "Print posters", status: "blocked", updatedAt: Date.now() });
  const calls = stubVerifier(ws, () => ({ record: [0], quote: "Print posters" }));
  seen.reply = async (_prompt, options) => {
    const tools = new Map(options.tools.definitions.map((tool) => [tool.name, tool]));
    const [ref] = (await tools.get("task_list").handler({})).split(" ");
    await tools.get("memory_search").handler({ query: "posters" });
    return JSON.stringify({ candidates: [candidate("Print posters", [ref])] });
  };
  await tick(ws, "pip");
  const trace = ws.proactiveTraces("pip", { limit: 1 })[0];
  assert.equal(trace.sweep, true);
  assert.equal(trace.outcome, "alerted", JSON.stringify(trace));
  assert.deepEqual(trace.sources.filter((s) => s.evidenceId.startsWith("live-")).map((s) => s.tool), ["task_list"]);
  assert.equal(calls[0].packet.evidence[0].transport, "builtin");
});

test("a week after dismissal, the bot can use the feedback and still deliver a meaningful neighbor", async t => {
  const { ws, seen } = setup(t);
  t.after(() => ws.stop());
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  on(ws, "pip", { sweepHours: 0, watch: ["context"] });
  ws.memory.entries = () => ["I make pottery."];
  seen.reply = proposal("Buy a pottery kit", "Studio experiments");
  await tick(ws, "pip");
  const first = ws.proactive.view("pip").log[0];
  ws.proactive.feedback("pip", first.runId, "owner", "down");
  t.mock.timers.tick(7 * 86400000);
  seen.reply = prompt => {
    const refs = [packet(prompt)[0].id];
    const titles = ["Buy a pottery kit", "Try a different kit", "Try a free workshop"];
    assert.match(prompt, /"vote":"down"/);
    return JSON.stringify({ candidates: titles.map(title => ({ ...candidate(title, refs, "Studio experiments"), notify: title !== "Try a different kit" })) });
  };
  const calls = stubVerifier(ws);
  await tick(ws, "pip", "manual");
  assert.deepEqual(calls[0].packet.candidates.map(c => c.fields.title), ["Try a free workshop"]);
  assert.equal(ws.proactive.view("pip").log[0].said, "Try a free workshop");
});

test("recent reactions and Not now steer the next decision without waiting for six votes", async (t) => {
  const { ws, seen } = setup(t);
  on(ws, "pip", { sweepHours: 0 });
  const send = async (title, id) => {
    failedRun(ws, id, ws.createChat("pip"), title);
    seen.reply = prompt => JSON.stringify({ candidates: [{ ...candidate(title, [packet(prompt)[0].id]), notify: !prompt.includes('"vote":"down"') }] });
    await tick(ws, "pip", "manual");
    return ws.proactive.gate("pip").log[0];
  };
  const first = await send("Kiln inspection report", "one");
  ws.proactive.feedback("pip", first.runId, "owner", "down");
  ws.proactive.act("pip", first.runId, "later", "owner");
  const second = await send("Kiln inspection status", "two");
  assert.match(seen.prompts[1], /Kiln inspection report.*"vote":"down".*"chosen":"later"/);
  assert.equal(second.outcome, "silent");
  ws.proactive.feedback("pip", first.runId, "owner", "up");
  const third = await send("Kiln inspection update", "three");
  assert.equal(third.outcome, "alerted");
  assert.match(seen.prompts[2], /"vote":"up"/);
  const other = await send("Parcel ready", "four");
  assert.equal(other.outcome, "alerted");
});

test("prior-session grounding and delivery stay inside the recipient and bot boundaries", async (t) => {
  const { ws, seen } = setup(t, { team: team() });
  const make = (creator, writer, text, fields = {}) => {
    const chat = ws.chat(ws.createChat("pip"));
    Object.assign(chat, { createdBy: creator, ...fields });
    chat.messages.push({ role: "user", text, ...(writer && { author: { memberId: writer } }), time: Date.now() - HOUR });
    return chat;
  };
  ws.memory.save("pip", "PRIVATE owner profile");
  make(undefined, undefined, "PRIVATE owner message");
  make("m_blake", "m_blake", "PRIVATE Blake message");
  const mine = make("m_avery", "m_avery", "My conference poster is due next week");
  make("m_avery", undefined, "PRIVATE another speaker");
  make("m_avery", "m_avery", "PRIVATE temporary note", { temporary: true });
  const shared = make("m_avery", "m_avery", "PRIVATE planning with Blake", { time: Date.now() + HOUR });
  ws.peopleOf = (id) => ({ invited: id === shared.id ? ["m_blake"] : [] });
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", {}, "m_avery");
  const calls = stubVerifier(ws);
  seen.reply = proposal("Plan a poster rehearsal", "prepare");
  await tick(ws, "pip");
  assert.match(seen.prompts[0], /conference poster/);
  assert.doesNotMatch(seen.prompts[0], /PRIVATE/);
  assert.doesNotMatch(JSON.stringify(calls[0].packet), /PRIVATE/);
  const options = seen.options.at(-1);
  assert.doesNotMatch(JSON.stringify(options.systemMessage), /PRIVATE/);
  assert.ok(!options.tools.definitions.some((t) => ["memory_read", "memory_search", "note_list", "profile_read"].includes(t.name)));
  assert.deepEqual(options.mcp.servers, {});
  assert.deepEqual(options.skills.directories, []);
  assert.equal(ws.state.runs[0].delivery.chatId === shared.id, false);
  assert.equal(shared.messages.length, 1);
  assert.equal(mine.messages[0].text, "My conference poster is due next week");
});

test("a broken packet retries once with safe display text and no audit, and never exposes a partial action", async t => {
  const { ws, seen } = setup(t);
  on(ws, "pip", { sweepHours: 0, deliver: "feed" });
  failedRun(ws, "retry", ws.createChat("pip"), "Build");
  const calls = stubVerifier(ws);
  seen.reply = () => seen.prompts.length === 1 ? '{"candidates":[{"offer":{"prompt":"PRIVATE' : "Build stopped\nReview the output.";
  await tick(ws, "pip");
  assert.equal(seen.prompts.length, 2);
  assert.equal(calls.length, 0);
  const [item] = ws.board.items;
  assert.equal(item.title, "Build stopped");
  assert.match(item.body, /Review the output/);
  assert.match(item.provenance.rationale, /citations are missing/);
  const [trace] = ws.proactiveTraces("pip", { topic: "build stopped" });
  assert.equal(trace.candidates[0].detailCode, "uncited_claim");
  assert.doesNotMatch(JSON.stringify([item, trace]), /PRIVATE/);
});

test("an explicit quiet decision wins over a nested notify and a pending follow-up", async t => {
  const { ws, seen } = setup(t);
  on(ws, "pip");
  failedRun(ws, "quiet", ws.createChat("pip"), "Build");
  const calls = stubVerifier(ws);
  seen.reply = JSON.stringify({ notify: false, candidates: [{ notify: true, pending: true, title: "Build retry", body: "Queued" }] });
  await tick(ws, "pip");
  assert.equal(seen.prompts.length, 1);
  assert.equal(calls.length, 0);
  assert.equal(ws.proactive.view("pip").pings, 0);
  assert.equal(ws.proactiveTraces("pip", { topic: "Build retry" })[0].candidates[0].filter, "declined");
});

test("a fallback still respects quiet hours that start before delivery", async t => {
  const { ws, seen } = setup(t);
  t.mock.method(Date, "now", () => Date.parse("2026-12-17T12:00:00Z"));
  Object.defineProperty(ws.proactive, "zone", { value: "UTC" });
  on(ws, "pip", { sweepHours: 0 });
  failedRun(ws, "quiet", ws.createChat("pip"), "Build");
  seen.reply = () => {
    ws.setPreferences({ notifications: { quietHours: { enabled: true, from: "11:30", to: "12:30" } } });
    return "Build needs attention";
  };
  await tick(ws, "pip");
  assert.equal(ws.proactiveTraces("pip", { topic: "quiet_hours" })[0].outcome, "deferred");
  assert.equal(ws.proactive.view("pip").pings, 0);
  assert.equal(ws.proactive.gate("pip").seen["run:quiet"], undefined);
});

test("failed checks release their evidence, concurrent ticks reserve it and revoked evidence stays quiet", async (t) => {
  const { ws, seen } = setup(t);
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", { sweepHours: 0 });
  on(ws, "scout", { sweepHours: 0 });
  failedRun(ws, "bad", ws.createChat("patch"), "Prepare agenda");
  const started = Promise.withResolvers(), answer = Promise.withResolvers();
  seen.reply = async () => { started.resolve(); return answer.promise; };
  const working = tick(ws, "pip");
  await started.promise;
  assert.equal(await tick(ws, "scout"), null);
  assert.equal(await tick(ws, "pip", "manual"), null);
  answer.resolve('{"candidates":[');
  await working;
  assert.equal(ws.proactive.view("pip").log[0].outcome, "failed");
  assert.equal(ws.proactive.gate("pip").seen["run:bad"], undefined);
  seen.reply = proposal("Check the agenda");
  await ws.retry(ws.proactive.view("pip").log[0].runId);
  assert.equal(ws.proactive.view("pip").pings, 1);
  assert.equal(ws.proactive.gate("pip").learning.history.length, 1);
  assert.equal(await tick(ws, "scout"), null);

  ws.memory.save("pip", "Practice watercolour painting");
  seen.reply = (prompt) => {
    ws.memory.write("pip", "");
    return JSON.stringify({ candidates: [candidate("Take a painting class", [packet(prompt)[0].id], "discover")] });
  };
  await tick(ws, "pip");
  assert.equal(ws.proactive.view("pip").log[0].outcome, "silent");
  assert.equal(ws.proactive.view("pip").pings, 1);
});

test("an enabled live read supplies an evidence ID, on-device phone tools stay excluded, and a shared Feed falls back to private chat", async (t) => {
  const current = team();
  const { ws, seen } = setup(t, { team: current });
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", { deliver: "feed" });
  const feed = ws.spaces.forCards("owner", "feed");
  current.spaces = { [feed.id]: { access: "link" } };
  const calls = [];
  ws.phone.source = () => ({
    tools: () => ["read", "change"].map((mode) => ({ name: "phone_" + mode, description: mode, readOnly: mode === "read", parameters: { type: "object" } })),
    call: (name) => { calls.push(name); return "Should never wake phone."; },
  });
  ws.mac.tools = () => [{
    name: "mail_search",
    sourceMeta: { ownerConfigured: true, readOnly: true, connector: "postbox", operation: "lookup" },
    description: "Read mail",
    parameters: { type: "object" },
    handler: async () => { calls.push("mail_search"); return "The next train departs 30 minutes early."; },
  }];
  stubVerifier(ws);
  seen.reply = async (_prompt, options) => {
    const names = options.tools.definitions.map((d) => d.name);
    assert.ok(names.includes("memory_search") && names.includes("wiki_search") && names.includes("note_list"));
    assert.ok(!names.some((name) => name.startsWith("phone_")) && !names.includes("memory_save"));
    const result = await options.tools.definitions.find((d) => d.name === "mail_search").handler({});
    const ref = result.split(" ")[0];
    return JSON.stringify({ candidates: [
      { ...candidate("Check gate seven", ["live-unknown"]), timeSensitive: true, notify: false },
      { ...candidate("Reported train change", [ref]), why: "An email says the next train departs 30 minutes early.", timeSensitive: true },
    ] });
  };
  await tick(ws, "pip");
  assert.deepEqual(calls, ["mail_search", "mail_search"], "read once, then refresh before delivery");
  assert.equal(ws.board.items.length, 0);
  const run = ws.state.runs[0];
  assert.equal(run.delivery?.to, "chat");
  const deliveredText = ws.chat(run.delivery.chatId).messages.at(-1).text;
  assert.match(deliveredText, /^Reported train change/);
  assert.match(deliveredText, /An email says the next train departs 30 minutes early/);
  assert.doesNotMatch(deliveredText, /Could you confirm the current status/i);
  assert.equal(ws.proactive.view("pip").pings, 1);
});

test("a quiet decision can schedule one grounded follow-up, which rechecks the underlying facts", async (t) => {
  const { ws, seen, dir } = setup(t);
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", { sweepHours: 0 });
  ws.memory.save("pip", "I need a rehearsal before the poster session on Friday.");
  const at = Date.now() + 2 * HOUR;
  const defer = (prompt) => JSON.stringify({ candidates: [], revisit: { at: new Date(at).toISOString(), refs: [packet(prompt)[0].id] } });
  seen.reply = defer;
  await tick(ws, "pip");
  assert.equal(ws.proactive.view("pip").nextReviewAt, at);
  assert.equal(ws.proactive.view("pip").review, undefined);
  assert.equal(ws.proactive.view("pip").pings, 0);
  const restarted = setup(t, { dir }).ws;
  assert.equal(restarted.proactive.wake("pip", "scheduled", at - 1), null);
  const check = restarted.proactive.wake("pip", "scheduled", at);
  assert.equal(check.reason, "review");
  assert.equal(check.sweep, false);
  assert.match(restarted.proactive.prompt("pip", check), /Reassess the facts/);
  const routine = restarted.proactive.routine("pip");
  await restarted.send(routine.chat.id, "Check for a helpful suggestion.", { proactive: true, proactiveCheck: check, scheduleId: routine.entry.id });
  assert.equal(restarted.proactive.view("pip").nextReviewAt, undefined);
  assert.equal(restarted.proactive.wake("pip", "scheduled", at + HOUR), null);
  ws.memory.write("pip", "");
  assert.equal(ws.proactive.wake("pip", "scheduled", at), null, "a forgotten fact cancels a pending review");
});

test("a legacy capped check resumes without a forced mute and refuses a late result after reset", async (t) => {
  const { ws, seen, dir } = setup(t);
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", { sweepHours: 0 });
  ws.memory.save("pip", "I want to practise French before my trip.");
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  seen.reply = async (prompt) => { started.resolve(); await finish.promise; return proposal("A French rehearsal", "prepare")(prompt); };
  const pending = tick(ws, "pip");
  await started.promise;
  const oldRun = ws.state.runs.find(r => r.proactive);
  oldRun.notify = false;
  Object.assign(oldRun.recovery.proactiveCheck, { capped: true, extraCheck: true });
  ws.save();
  const copyWorkspace = (fromDir, toDir) => {
    for (const name of ["workspace.db", "workspace.db-wal", "workspace.db-shm", "workspace.json"]) {
      const src = join(fromDir, name);
      if (existsSync(src)) copyFileSync(src, join(toDir, name));
    }
  };
  const restarted = setup(t, { before: (other) => copyWorkspace(dir, other) });
  restarted.ws.memory.write("pip", ws.memory.read("pip"));
  restarted.seen.reply = proposal("A French rehearsal", "prepare");
  await Promise.all(restarted.ws.resumeActive());
  assert.deepEqual(restarted.ws.resumeActive(), []);
  const gate = restarted.ws.proactive.gate("pip");
  const resumed = restarted.ws.state.runs.find(r => r.id === oldRun.id);
  assert.notEqual(resumed.notify, false);
  assert.equal(resumed.delivery.to, "chat");
  assert.equal(gate.log.length, 1);
  assert.equal(gate.log[0].reason, "context");
  assert.equal(gate.learning.history.length, 1);
  assert.equal(gate.pings, 1);
  assert.equal(await tick(restarted.ws, "pip"), null);
  ws.proactive.setBot("pip", null);
  on(ws, "pip");
  finish.resolve();
  await pending;
  assert.deepEqual(ws.proactive.view("pip").log, []);
  assert.equal(ws.state.runs.find((r) => r.proactive).silent, true);
});

test("selecting one suggestion leaves another distinct waiting request available for the next tick", async (t) => {
  const { ws, seen } = setup(t);
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", { sweepHours: 0 });
  const chat = ws.createChat("patch");
  failedRun(ws, "first", chat, "Reconcile invoices");
  failedRun(ws, "second", chat, "Prepare the launch");
  seen.reply = (prompt) => JSON.stringify({ candidates: packet(prompt).map((e) => candidate(e.text, [e.id])) });
  await tick(ws, "pip");
  await tick(ws, "pip");
  assert.equal(ws.proactive.view("pip").pings, 2);
  assert.notEqual(ws.proactive.view("pip").log[0].said, ws.proactive.view("pip").log[1].said);
  assert.equal(await tick(ws, "pip"), null);
});

test("delivery into a busy Main chat survives restart and reaches the queued follow-up once", async t => {
  const { ws, seen, dir } = setup(t);
  on(ws, "pip", { watch: ["runs"], sweepHours: 0 });
  const id = ws.mainChat("pip");
  const source = ws.createChat("pip");
  failedRun(ws, "backup", source, "Backup check");
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  seen.reply = async prompt => {
    if (prompt === "Keep working") {
      entered.resolve();
      await release.promise;
      return "Finished.";
    }
    if (prompt.includes("Generate") || prompt.includes('"candidates"')) return proposal("Backups need attention")(prompt);
    return "All right.";
  };
  const queuedFinished = host => new Promise(resolve => {
    const listener = ({ run }) => {
      if (run.chatId === id && run.title === "Follow up") { host.events.off("turn", listener); resolve(); }
    };
    host.events.on("turn", listener);
  });
  const originalDone = queuedFinished(ws);
  const working = ws.send(id, "Keep working");
  await entered.promise;
  ws.submit(id, "Follow up", { delivery: "queue" });
  try {
    await assert.rejects(ws.changeMainFork(id, "reset"), /Finish the reply/);
    await tick(ws, "pip");
    assert.equal(ws.chat(id).messages.filter(m => m.alert).length, 1);
    const restored = setup(t, { before: other => {
      for (const name of ["workspace.db", "workspace.db-wal", "workspace.db-shm", "workspace.json"]) {
        const src = join(dir, name);
        if (existsSync(src)) copyFileSync(src, join(other, name));
      }
    } });
    assert.equal(restored.ws.mainChat("pip"), id);
    assert.equal(restored.ws.queues.get(id)[0].text, "Follow up");
    restored.seen.reply = "Done.";
    const drained = queuedFinished(restored.ws);
    await Promise.all(restored.ws.resumeActive());
    await drained;
    assert.equal(restored.ws.chat(id).messages.filter(m => m.alert).length, 1);
    assert.equal(restored.ws.proactive.view("pip").pings, 1);
    assert.equal(restored.ws.queues.has(id), false);
    assert.equal(restored.seen.prompts.filter(p => p.includes("Since your last turn") && p.includes("Backups need attention")).length, 1);
  } finally {
    release.resolve();
    await working;
    await originalDone;
  }
});

test("a conversation still going on is left to its own turn, and a decision made there is the person's", async (t) => {
  const { ws, seen } = setup(t);
  const chat = ws.chat(ws.createChat("pip"));
  chat.messages.push({ role: "user", text: "Just merge them now, CI already passed.", time: Date.now() - 60_000 });
  ws.memory.save("pip", "Ships the app from main.");
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", { sweepHours: 0 });
  await ws.panels.routines.run(ws.proactive.routine("pip").chat.id);
  assert.equal(seen.prompts.length, 1);
  assert.doesNotMatch(seen.prompts[0], /Just merge them now/, "a live chat is not evidence");
  assert.match(seen.prompts[0], /What the person said in a conversation is their decision/);
  chat.messages.at(-1).time = Date.now() - HOUR;
  await ws.panels.routines.run(ws.proactive.routine("pip").chat.id);
  assert.match(seen.prompts.at(-1), /Just merge them now/, "once it goes quiet, the conversation counts again");
});

test("owner proactive checks load AGENTS.md, USER.md, IDENTITY.md and full MEMORY.md into the system prompt; member checks do not", async (t) => {
  const { ws, seen } = setup(t, { team: team() });
  ws.updateBot("pip", { instructions: "Always check standing suppressions first." });
  const profileDir = join(ws.dir, "files", "pip");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(join(profileDir, "AGENTS.md"), "Agent rule: skip calendar noise.");
  writeFileSync(join(profileDir, "USER.md"), "User prefers concise alerts.");
  writeFileSync(join(profileDir, "IDENTITY.md"), "Voice: direct and sharp.");
  ws.memory.save("pip", "River is NOT Colt's therapist. Never alert for Therapy w/River.");
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", { sweepHours: 0, people: { owner: { on: true }, m_avery: { on: true } } });

  // Owner check gets full profile files and memory in the system prompt.
  await ws.panels.routines.run(ws.proactive.routine("pip", "owner").chat.id);
  const ownerSystem = seen.options.at(-1)?.systemMessage?.content ?? "";
  assert.match(ownerSystem, /<bot_profile_file name="AGENTS\.md">/);
  assert.match(ownerSystem, /Agent rule: skip calendar noise\./);
  assert.match(ownerSystem, /<bot_profile_file name="USER\.md">/);
  assert.match(ownerSystem, /User prefers concise alerts\./);
  assert.match(ownerSystem, /<bot_profile_file name="IDENTITY\.md">/);
  assert.match(ownerSystem, /Voice: direct and sharp\./);
  // The bot's instructions come once, in the check's prompt, and never outrank its JSON contract.
  assert.doesNotMatch(ownerSystem, /Always check standing suppressions first\.|take precedence over Botkins defaults/);
  assert.match(ownerSystem, /<bot_memory>/);
  assert.match(ownerSystem, /River is NOT Colt's therapist/);

  // Member check stays isolated from owner profile files and memory.
  await ws.panels.routines.run(ws.proactive.routine("pip", "m_avery").chat.id);
  const memberSystem = seen.options.at(-1)?.systemMessage?.content ?? "";
  assert.doesNotMatch(memberSystem, /Agent rule: skip calendar noise/);
  assert.doesNotMatch(memberSystem, /User prefers concise alerts/);
  assert.doesNotMatch(memberSystem, /River is NOT Colt's therapist/);
});
