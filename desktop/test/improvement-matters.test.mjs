// Host matter store over the v1 follow-up rules. Synthetic data only.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { tempDir } from "./fake-copilot.mjs";
import { stubVerifier } from "./fixtures/proactive-verdicts.mjs";
import { dispatch } from "../desktop/routines.mjs";
import { Matters, MATTERS_FIELD } from "../desktop/improvement/matters.mjs";
import { followingRow } from "../desktop/improvement/contract.mjs";

const clock = (start = 1_000) => { let t = start; const now = () => t; now.set = v => { t = v; }; return now; };

function store(saved, options = {}) {
  const ws = { saves: 0, save() { this.saves++; } };
  const m = new Matters(ws, saved, { now: clock(), ...options });
  const work = { hostId: m.hostId, principal: { kind: "owner" }, privateContext: true, ownerBotIds: ["b1", "b2"] };
  const phone = { ...work, device: "phone", synced: true, capabilities: ["continuous-improvement-v1"] };
  const reload = () => store(structuredClone(m.persisted()[MATTERS_FIELD]), options);
  return { m, ws, work, phone, desktop: { ...phone, device: "desktop" }, reload };
}
const see = (f, fields) => f.m.observe(f.work, {
  botId: "b1", sourceId: "s1", evidenceKey: "shop-mail", eventKey: "order-1", sourceRevision: "v1", ...fields,
});
const cmd = (f, type, fields, key = "k-" + type) => ({
  version: 1, hostId: f.m.hostId, idempotencyKey: key, type, expectedRevision: 0, ...fields,
});
const trackCmd = (f, fields, key) => cmd(f, "track", {
  botId: "b1", sourceId: "s1", title: "Refund for order 1", next: "Check for the credit", nextCheckAt: 5_000, ...fields,
}, key);
const delivery = (f, matterId, fields) => ({
  version: 1, hostId: f.m.hostId, person: "owner", botId: "b1", deliveryId: "run-1", matterId, at: 2_000,
  status: "delivered", sourceRevision: "v1", fact: "Order 1 charged 40.00", action: "Confirm the purchase",
  reAlertWhen: "A different amount or a second charge", ...fields,
});
const deliver = (f, matterId, fields, work = f.work) => f.m.recordDelivery(work, delivery(f, matterId, fields));
// Message shapes as workspace.mjs submit writes them (role, text, clientMessageId, runId, time).
const chatWith = (...messages) => ({ id: "chat-1", botId: "b1", messages });
const alert = (runId, time = 2_000) => ({ role: "assistant", text: "Order 1 was charged.", proactiveRunId: runId, runId, time });
let typed = 0;
const said = (text, time = 3_000, extra) => ({ role: "user", text, runId: "turn-" + ++typed, time, clientMessageId: "c" + typed, ...extra });
const yes = { outcome: "intentional", summary: "Purchase confirmed" };

test("duplicate receipts join one matter: one row, one job, no second watch", () => {
  const f = store();
  const first = see(f);
  const copy = see(f, { sourceId: "s1-forwarded-copy" });
  assert.equal(copy.matterId, first.matterId);
  const receipt = f.m.mutate(f.phone, trackCmd(f));
  assert.equal(receipt.status, "applied");
  assert.equal(receipt.targetId, first.matterId);
  assert.deepEqual(f.m.mutate(f.desktop, trackCmd(f, { sourceId: "s1-forwarded-copy" }, "k-other")),
    { version: 1, status: "conflict", reason: "revision", currentRevision: 1 });
  const agent = f.m.track(f.work, { botId: "b1", sourceId: "s1-forwarded-copy", title: "Refund", next: "Check", nextCheckAt: 5_000 });
  assert.equal(agent.created, false);
  assert.equal(f.m.matters.length, 1);
  assert.deepEqual(f.m.due(5_000).map(m => m.job.jobId), ["follow-up-" + first.matterId]);
  assert.deepEqual(f.m.mutate(f.phone, trackCmd(f)), receipt);
  assert.equal(f.m.mutate(f.phone, trackCmd(f, { sourceId: "unknown" }, "k-unknown")).status, "not-found");
});

test("unrelated orders from the same sender stay independent", () => {
  const f = store();
  const one = see(f);
  const two = see(f, { sourceId: "s2", eventKey: "order-2" });
  assert.notEqual(one.matterId, two.matterId);
  deliver(f, one.matterId);
  assert.equal(f.m.resolveReply(f.work, chatWith(alert("run-1"), said("That one was me")), 1, yes).applied, true);
  const other = f.m.assess(f.work, "b1", two.matterId, "v1");
  assert.deepEqual([other.lastCommunicated, other.resolution, other.priorResolution], [null, null, null]);
  assert.equal(other.changedSinceCommunicated, true);
  assert.equal(other.changedSinceResolution, null);
});

test("a confirmed purchase stays quiet through rewordings and copies; an unexpected bill is flagged to reassess", () => {
  const f = store();
  const { matterId } = see(f);
  assert.equal(deliver(f, matterId).recorded, true);
  assert.equal(f.m.resolveReply(f.work, chatWith(alert("run-1"), said("Yes, I bought that")), 1, yes).applied, true);
  for (const sourceId of ["s1", "s1-reworded", "s1-unread-copy"]) {
    const { matterId: same, assessment } = see(f, { sourceId });
    assert.equal(same, matterId);
    assert.equal(assessment.changedSinceCommunicated, false);
    assert.equal(assessment.changedSinceResolution, false);
    assert.equal(assessment.resolution.outcome, "intentional");
  }
  assert.equal(deliver(f, matterId, { deliveryId: "run-1-retry" }).recorded, false);
  const bill = see(f, { sourceId: "s1-bill", sourceRevision: "v2" }).assessment;
  assert.equal(bill.changedSinceResolution, true);
  assert.equal(bill.changedSinceCommunicated, true);
  assert.equal(bill.resolution.outcome, "intentional", "the earlier answer stays visible for comparison");
  assert.equal(deliver(f, matterId, { deliveryId: "run-2", at: 4_000, sourceRevision: "v2", fact: "Second charge 40.00" }).recorded, true);
  const after = f.m.assess(f.work, "b1", matterId, "v2");
  assert.equal(after.resolution, null);
  assert.equal(after.priorResolution.outcome, "intentional");
  const { recent } = f.m.context(f.work, "b1", 20, matterId);
  assert.deepEqual(recent.map(r => [r.deliveryId, r.resolution?.outcome ?? null, r.priorResolution?.outcome ?? null]),
    [["run-2", null, "intentional"], ["run-1", "intentional", null]]);
  assert.equal(deliver(f, matterId, { deliveryId: "run-3", at: 5_000, sourceRevision: "v2", reminderId: "due-1" }).recorded, true);
});

test("a stopped watch stays stopped through new evidence, late checks, retries and edits", () => {
  const f = store();
  see(f);
  const { targetId: matterId } = f.m.mutate(f.phone, trackCmd(f));
  const [check] = f.m.due(5_000);
  assert.equal(f.m.mutate(f.phone, cmd(f, "stop", { matterId, expectedRevision: 1 })).status, "applied");
  assert.equal(f.m.finishCheck(check, { kind: "verified", sourceRevision: "v3", nextCheckAt: 7_000 }).applied, false);
  see(f, { sourceRevision: "v4" });
  assert.equal(f.m.track(f.work, { botId: "b1", sourceId: "s1", title: "Again", next: "Check", nextCheckAt: 8_000 }).created, false);
  assert.equal(f.m.mutate(f.phone, trackCmd(f, {}, "k-new")).reason, "terminal");
  assert.equal(f.m.mutate(f.phone, cmd(f, "snooze", { matterId, nextCheckAt: 9_000, expectedRevision: 2 }, "k-s")).reason, "terminal");
  assert.equal(f.m.matters[0].state, "stopped");
  assert.deepEqual(f.m.due(1e12), []);
  assert.deepEqual(f.m.following(f.phone), []);
});

test("conflicting phone and desktop edits: one wins, the other refreshes; exact replays are safe", () => {
  const f = store();
  see(f);
  const { targetId: matterId } = f.m.mutate(f.phone, trackCmd(f));
  const snooze = cmd(f, "snooze", { matterId, nextCheckAt: 9_000, expectedRevision: 1 }, "phone-snooze");
  const won = f.m.mutate(f.phone, snooze);
  assert.equal(won.revision, 2);
  assert.deepEqual(f.m.mutate(f.desktop, cmd(f, "stop", { matterId, expectedRevision: 1 }, "desktop-stop")),
    { version: 1, status: "conflict", reason: "revision", currentRevision: 2 });
  assert.deepEqual(f.m.mutate(f.phone, snooze), won);
  assert.equal(f.m.mutate(f.phone, { ...snooze, nextCheckAt: 9_999 }).reason, "key-reuse");
  assert.deepEqual([f.m.matters[0].state, f.m.matters[0].job.nextCheckAt], ["snoozed", 9_000]);
  assert.equal(f.m.mutate(f.phone, cmd(f, "consent", { answer: "no" })).status, "unsupported");
});

test("the refund closes the item, a late duplicate check is dropped and restart keeps it closed", (t) => {
  const dir = tempDir(t);
  const open = () => new Workspace(dir, async () => ({}), () => {}, { storage: "sqlite" });
  let ws = open();
  t.after(() => ws.close());
  const work = () => ({ ...ws.matters.ownerWork(), ownerBotIds: ["b1"] });
  const phone = () => ({ ...work(), device: "phone", synced: true, capabilities: ["continuous-improvement-v1"] });
  ws.matters.observe(work(), { botId: "b1", sourceId: "s1", evidenceKey: "bank", eventKey: "refund-1", sourceRevision: "v1" });
  const track = n => ({ version: 1, hostId: ws.matters.hostId, idempotencyKey: "track-" + n, type: "track", expectedRevision: 0,
    botId: "b1", sourceId: "s1", title: "Refund", next: "Check the statement", nextCheckAt: 5_000 });
  const tracked = ws.matters.mutate(phone(), track(1));
  assert.equal(tracked.status, "applied");
  assert.equal(MATTERS_FIELD in ws.state, false);
  assert.equal(JSON.stringify(ws.snapshot()).includes("refund-1"), false);
  ws.close();
  ws = open();
  const [check] = ws.matters.due(5_000);
  assert.equal(check.matterId, tracked.targetId);
  assert.equal(ws.matters.finishCheck(check, { kind: "partial", nextCheckAt: 6_000 }).matter.state, "pending");
  assert.deepEqual(ws.matters.following(phone()).map(r => [r.state, r.checkPending]), [["pending", true]]);
  assert.equal(ws.matters.finishCheck(check, { kind: "partial", nextCheckAt: 6_000 }).reason, "revision");
  const [again] = ws.matters.due(6_000);
  assert.equal(ws.matters.finishCheck(again, { kind: "resolved", sourceRevision: "v2", nextCheckAt: null }).matter.state, "handled");
  assert.deepEqual(ws.matters.following(phone()), []);
  ws.close();
  ws = open();
  assert.deepEqual(ws.matters.due(1e12), []);
  assert.equal(ws.matters.matters[0].state, "handled");
  assert.equal(ws.matters.mutate(phone(), track(2)).reason, "terminal");
});

test("evidence stays private: members, other hosts, other bots and goal links see nothing extra", () => {
  const f = store();
  see(f);
  const { targetId: matterId } = f.m.mutate(f.phone, trackCmd(f));
  deliver(f, matterId);
  const member = { ...f.phone, principal: { kind: "member", memberId: "m1" } };
  assert.equal(f.m.mutate(member, trackCmd(f, {}, "k-m")).status, "forbidden");
  assert.equal(f.m.read(member, { version: 1, hostId: f.m.hostId, type: "matter", matterId }).status, "forbidden");
  assert.deepEqual(f.m.following(member), []);
  assert.deepEqual(f.m.context({ ...f.work, principal: { kind: "member" } }, "b1", 20).recent, []);
  assert.throws(() => see(f, { botId: "b9" }), /unavailable/);
  assert.throws(() => f.m.observe({ ...f.work, privateContext: false }, {
    botId: "b1", sourceId: "s9", evidenceKey: "x", eventKey: "y", sourceRevision: "v1" }), /unavailable/);
  assert.throws(() => see(f, { eventKey: "order-2" }), /another matter/);
  const [row] = f.m.following(f.phone);
  assert.equal(followingRow.safeParse(row).success, true);
  assert.deepEqual(Object.keys(row).sort(), ["botId", "checkPending", "matterId", "next", "nextCheckAt", "projectionId", "revision", "state", "title"]);
  const link = cmd(f, "linkGoal", { matterId, goalId: "goal-1", expectedRevision: 2 }, "k-goal");
  assert.equal(f.m.mutate(f.phone, link).status, "forbidden");
  assert.equal(f.m.mutate({ ...f.phone, authorizedGoalIds: ["goal-1"] }, link).status, "applied");
  assert.equal(f.m.following(f.phone)[0].goalId, "goal-1");
  assert.equal(f.m.matters[0].job.jobId, "follow-up-" + matterId, "the goal link reuses the same schedule");
  assert.equal(JSON.stringify(f.m.read(f.phone, { version: 1, hostId: f.m.hostId, type: "matter", matterId })).includes("shop-mail"), false);
});

test("review 1.1: a context for another host reaches nothing in this store", () => {
  const f = store();
  const { matterId } = see(f);
  f.m.mutate(f.phone, trackCmd(f));
  deliver(f, matterId);
  f.m.resolveReply(f.work, chatWith(alert("run-1"), said("Mine")), 1, yes);
  const elsewhere = { ...f.phone, hostId: "h2" };
  assert.equal(f.m.read(elsewhere, { version: 1, hostId: "h2", type: "matter", matterId }).status, "wrong-host");
  assert.equal(f.m.mutate(elsewhere, { ...trackCmd(f, { sourceId: "s1" }, "k-h2"), hostId: "h2" }).status, "wrong-host");
  assert.equal(f.m.mutate(elsewhere, { ...trackCmd(f), hostId: "h2" }).status, "wrong-host", "not even a replay");
  assert.deepEqual(f.m.following(elsewhere), []);
  assert.equal(f.m.receipts.length, 1);
});

test("review 1.2: a bot limited to b2 learns nothing about b1's watch, alert, answer or receipts", () => {
  const f = store();
  const { matterId } = see(f);
  const tracked = f.m.mutate(f.phone, trackCmd(f));
  deliver(f, matterId);
  f.m.resolveReply(f.work, chatWith(alert("run-1"), said("Mine")), 1, yes);
  const before = structuredClone(f.m.persisted());
  const b2 = { ...f.work, ownerBotIds: ["b2"] };
  const b2phone = { ...f.phone, ownerBotIds: ["b2"] };
  assert.throws(() => f.m.track(b2, { botId: "b2", sourceId: "s1", title: "Mine now", next: "Check", nextCheckAt: 5_000 }), /unavailable/);
  assert.equal(f.m.mutate(b2phone, trackCmd(f, { botId: "b2" }, "k-b2")).status, "not-found");
  assert.equal(f.m.mutate(b2phone, trackCmd(f)).status, "forbidden", "b1's receipt is not replayed to b2");
  assert.throws(() => deliver(f, matterId, { botId: "b2", deliveryId: "b2-retry" }, b2), /unavailable/);
  assert.throws(() => deliver(f, matterId, { botId: "b2", deliveryId: "b2-v2", at: 3_000, sourceRevision: "v2" }, b2), /unavailable/);
  const seen = f.m.observe(b2, { botId: "b2", sourceId: "s1-copy", evidenceKey: "shop-mail", eventKey: "order-1", sourceRevision: "v1" });
  assert.equal(seen.matterId, matterId, "one event identity");
  assert.deepEqual([seen.assessment.tracked, seen.assessment.state, seen.assessment.lastCommunicated, seen.assessment.resolution],
    [false, null, null, null]);
  assert.deepEqual(f.m.following(b2phone), []);
  assert.equal(f.m.read(b2phone, { version: 1, hostId: f.m.hostId, type: "matter", matterId }).status, "not-found");
  assert.deepEqual(f.m.context(b2, "b2", 20).recent, []);
  assert.equal(f.m.resolve(b2, "run-1", { outcome: "dismissed", summary: "No" }).reason, "not-found");
  const after = structuredClone(f.m.persisted());
  after[MATTERS_FIELD].sources = after[MATTERS_FIELD].sources.filter(s => s.sourceId !== "s1-copy");
  after[MATTERS_FIELD].identities = before[MATTERS_FIELD].identities;
  assert.deepEqual(after, before, "nothing of b1's changed");
  // With both bots authorized, reassignment keeps one watch and b1's pending reply binding.
  const moved = f.m.mutate(f.phone, cmd(f, "reassign", { matterId, botId: "b2", expectedRevision: f.m.matters[0].revision }, "k-r"));
  assert.equal(moved.status, "applied");
  assert.equal(f.m.matters[0].job.jobId, "follow-up-" + tracked.targetId);
  // b2 alone still can't see it while b1's alert is the current one.
  assert.deepEqual(f.m.following(b2phone), []);
  assert.equal(deliver(f, matterId, { botId: "b2", deliveryId: "b2-v2", at: 3_000, sourceRevision: "v2" }).recorded, true);
  assert.deepEqual(f.m.following(b2phone).map(r => r.botId), ["b2"]);
  assert.deepEqual(f.m.read(b2phone, { version: 1, hostId: f.m.hostId, type: "matter", matterId }).history, [],
    "b1's answer stays with b1");
  assert.equal(f.m.assess(f.work, "b2", matterId, "v2").resolution, null);
  assert.equal(f.m.assess(f.work, "b1", matterId, "v1").resolution.outcome, "intentional");
});

test("review 2: only the owner's own client-typed reply directly after that alert binds, at its own time", () => {
  const f = store();
  const a = see(f);
  const b = see(f, { sourceId: "s2", eventKey: "order-2" });
  deliver(f, a.matterId, { deliveryId: "alert-a", at: 200 });
  deliver(f, b.matterId, { deliveryId: "alert-b", at: 250 });
  const reply = said("That was me", 300);
  const base = chatWith(alert("alert-a", 200), alert("alert-b", 250), reply);
  const saves = f.ws.saves;
  for (const [field, value] of [["from", { kind: "bot", botId: "b2" }], ["automatic", true], ["taskResult", { taskId: "t" }],
    ["taskUpdate", true], ["taskCardId", "t"], ["author", { memberId: "m1", name: "Sam" }], ["quote", "Order 1 was charged."],
    ["taskTitle", "Task"], ["agent", { botId: "b2" }]]) {
    const chat = chatWith(alert("alert-b", 250), { ...reply, [field]: value });
    assert.equal(f.m.replyTarget(chat, 1), null, field);
    assert.equal(f.m.resolveReply(f.work, chat, 1, yes).applied, false, field);
    assert.equal(f.ws.saves, saves, field);
  }
  const { clientMessageId: _, ...untagged } = reply;
  assert.equal(f.m.replyTarget(chatWith(alert("alert-b", 250), untagged), 1), null, "no durable message identity");
  assert.equal(f.m.replyTarget({ ...chatWith(alert("alert-b", 250), reply), createdBy: "m1" }, 1), null);
  assert.equal(f.m.replyTarget({ ...chatWith(alert("alert-b", 250), reply), group: true }, 1), null);
  assert.equal(f.m.replyTarget({ ...chatWith(alert("alert-b", 250), reply), botId: "b2" }, 1), null, "another bot's chat");
  // A reply binds only to the alert directly before it, never a nearest-alert guess.
  assert.equal(f.m.replyTarget(base, 2).deliveryId, "alert-b");
  assert.equal(f.m.replyTarget(chatWith(alert("alert-b", 250), said("unrelated", 260), said("still unrelated", 300)), 2), null);
  // Chronology: a message dated before the alert answers nothing and is never re-dated.
  assert.equal(f.m.replyTarget(chatWith(alert("alert-b", 250), said("early", 150)), 1), null);
  assert.equal(f.m.resolve(f.work, "alert-b", { ...yes, at: 150 }).reason, "chronology");
  // Two distinct messages at the same time are two answers; each one retries stably.
  const one = said("Mine", 300);
  const two = said("Actually, mine too", 300);
  const first = f.m.resolveReply(f.work, chatWith(alert("alert-b", 250), one), 1, yes);
  const second = f.m.resolveReply(f.work, chatWith(alert("alert-b", 250), two), 1, { outcome: "corrected", summary: "Both expected" });
  assert.deepEqual([first.applied, second.applied, second.replay], [true, true, false]);
  assert.notEqual(first.resolution.resolutionId, second.resolution.resolutionId);
  const g = f.reload();
  const retry = g.m.resolveReply(g.work, chatWith(alert("alert-b", 250), two), 1, { outcome: "corrected", summary: "Both expected" });
  assert.deepEqual([retry.applied, retry.replay, retry.resolution.at], [true, true, 300]);
  // answerTurn finds the reply by the run it started.
  const chat = chatWith(alert("alert-b", 250), two);
  assert.equal(g.m.answerTurn(g.work, chat, two.runId, { outcome: "corrected", summary: "Both expected" }).replay, true);
  assert.equal(g.m.answerTurn(g.work, chat, "no-such-run", yes).reason, "not-found");
});

test("review 3: one order for current alert, context and resolution, across arrival order, ties and reload", () => {
  const f = store();
  const { matterId } = see(f);
  deliver(f, matterId, { deliveryId: "d2", at: 400, sourceRevision: "v2" });
  assert.equal(deliver(f, matterId, { deliveryId: "d1", at: 200, sourceRevision: "v1" }).current, false);
  const g = f.reload();
  assert.equal(g.m.matter(matterId).lastDeliveryId, "d2");
  assert.equal(g.m.assess(g.work, "b1", matterId, "v2").lastCommunicated.deliveryId, "d2");
  assert.equal(g.m.context(g.work, "b1", 20).recent[0].deliveryId, "d2");
  assert.equal(g.m.resolve(g.work, "d1", { ...yes, at: 450 }).reason, "superseded");
  assert.equal(g.m.resolve(g.work, "d2", { ...yes, at: 450 }).applied, true);
  // Equal timestamps: the deliveryId tiebreak picks the same alert everywhere.
  const h = store();
  const tie = see(h).matterId;
  deliver(h, tie, { deliveryId: "dB", at: 300, sourceRevision: "v2" });
  deliver(h, tie, { deliveryId: "dA", at: 300, sourceRevision: "v1" });
  const k = h.reload();
  const current = k.m.matter(tie).lastDeliveryId;
  assert.equal(k.m.context(k.work, "b1", 20).recent[0].deliveryId, current);
  assert.equal(k.m.assess(k.work, "b1", tie, "v1").lastCommunicated.deliveryId, current);
  assert.equal(k.m.resolve(k.work, current, { ...yes, at: 400 }).applied, true);
  assert.equal(k.m.resolve(k.work, current === "dA" ? "dB" : "dA", { ...yes, at: 400 }).reason, "superseded");
});

test("review 3: an exact old retry after its detail was pruned and a restart records nothing", () => {
  const f = store(undefined, { keep: { deliveries: 2 } });
  const { matterId } = see(f);
  for (let i = 1; i <= 5; i++) deliver(f, matterId, { deliveryId: "d" + i, at: 100 * i, sourceRevision: "v" + i });
  assert.equal(f.m.deliveries.some(d => d.deliveryId === "d1"), false, "detail left the cache");
  const g = f.reload();
  const again = g.m.recordDelivery(g.work, delivery(g, matterId, { deliveryId: "d1", at: 100, sourceRevision: "v1" }));
  assert.deepEqual([again.recorded, again.delivery], [false, null]);
  const reworded = g.m.recordDelivery(g.work, delivery(g, matterId, { deliveryId: "d1-retry", at: 100, sourceRevision: "v1", fact: "Reworded" }));
  assert.equal(reworded.recorded, false);
  assert.equal(g.m.matter(matterId).lastDeliveryId, "d5");
  assert.throws(() => g.m.recordDelivery(g.work, delivery(g, matterId, { deliveryId: "d1", at: 100, sourceRevision: "v9" })), /conflict/);
});

test("a failed save rolls back every collection", () => {
  const f = store();
  see(f);
  f.ws.save = () => { throw new Error("disk full"); };
  assert.throws(() => f.m.mutate(f.phone, trackCmd(f)), /disk full/);
  assert.deepEqual([f.m.matters.length, f.m.receipts.length], [0, 0]);
  f.ws.save = () => {};
  assert.equal(f.m.mutate(f.phone, trackCmd(f)).status, "applied");
});

test("restored data keeps only valid rows for this host; nothing foreign is migrated as owner data", () => {
  const f = store();
  const { matterId } = see(f);
  f.m.mutate(f.phone, trackCmd(f));
  deliver(f, matterId);
  const saved = structuredClone(f.m.persisted()[MATTERS_FIELD]);
  saved.matters.push({ ...saved.matters[0], hostId: "other-host", matterId: "x" }, { junk: true });
  saved.deliveries.push({ ...saved.deliveries[0], person: "m1" });
  const g = store(saved);
  assert.equal(g.m.hostId, f.m.hostId);
  assert.deepEqual(g.m.matters, f.m.matters);
  assert.deepEqual(g.m.deliveries, f.m.deliveries);
  assert.deepEqual(g.m.sent, f.m.sent);
  assert.deepEqual(new Matters({}, { version: 2, matters: saved.matters }).matters, []);
  assert.deepEqual(new Matters({}, undefined).persisted(), {});
});

// A real alert from the proactive check, real chat messages from Workspace.submit and the
// real alert actions. Same fixture as proactive-preferences.test.mjs.
function live(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-matters-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen = { reply: "[SILENT]" };
  const handlers = new Set();
  const session = {
    on: (h) => (handlers.add(h), () => handlers.delete(h)),
    disconnect: async () => {}, abort: async () => {},
    send: async ({ prompt }) => {
      const answer = typeof seen.reply === "function" ? await seen.reply(prompt) : seen.reply;
      const mid = "m" + Math.random().toString(36).slice(2);
      for (const h of handlers) h({ type: "user.message", id: mid, data: { messageId: mid } });
      for (const h of handlers) h({ type: "assistant.message", data: { originatingMessageId: mid, content: answer } });
      for (const h of handlers) h({ type: "session.idle", data: { mode: "interactive" } });
      return mid;
    },
  };
  const client = async () => ({ createSession: async () => session, resumeSession: async () => session, deleteSession: async () => {} });
  const ws = new Workspace(dir, client, () => {}, { team: () => null });
  t.after(() => ws.close());
  stubVerifier(ws);
  return { ws, seen };
}
const packet = (prompt) => JSON.parse(prompt.split("\n\n").at(-2));
async function liveAlert(ws, seen, title) {
  ws.setPreferences({ proactive: { enabled: true } });
  ws.proactive.setBot("pip", { enabled: true, setUp: true, people: { owner: { on: true } }, sweepHours: 0 });
  ws.state.runs.unshift({ id: "bad-" + title, chatId: ws.createChat("patch"), scheduleId: 9, status: "Needs you", title, time: Date.now(), finished: Date.now() });
  seen.reply = (prompt) => JSON.stringify({ candidates: [{ title: title + " routine is failing.", refs: [packet(prompt)[0]?.id],
    method: "alert", why: "This affects the next step.", next: "Check the details today.",
    offer: { label: "Run it again", prompt: "Run my " + title + " routine again and tell me what failed." } }] });
  const { chat, entry } = ws.proactive.routine("pip", "owner");
  await dispatch(ws, chat, entry, "scheduled");
  seen.reply = "Noted.";
  const sent = ws.proactive.alerts("pip").find(a => !a.chosen);
  const where = ws.state.chats.find(c => c.messages?.some(m => m.proactiveRunId === sent.runId));
  const work = ws.matters.ownerWork();
  const { matterId } = ws.matters.observe(work, { botId: "pip", sourceId: "run-" + title, evidenceKey: "routines", eventKey: title, sourceRevision: "v1" });
  const at = where.messages.find(m => m.proactiveRunId === sent.runId).time;
  ws.matters.recordDelivery(work, { version: 1, hostId: ws.matters.hostId, person: "owner", botId: "pip", deliveryId: sent.runId,
    matterId, at, status: "delivered", sourceRevision: "v1", fact: title + " failed", action: "Check it", reAlertWhen: "It fails again" });
  return { runId: sent.runId, chat: where, matterId, work };
}

test("review 2: real Workspace messages bind only when the owner typed them right after the alert", async (t) => {
  const { ws, seen } = live(t);
  const { chat, matterId, work } = await liveAlert(ws, seen, "Bills");
  await ws.submit(chat.id, "That one is expected", { clientMessageId: "phone-1" });
  const index = chat.messages.findIndex(m => m.clientMessageId === "phone-1");
  const message = chat.messages[index];
  assert.equal(message.role, "user");
  assert.equal(ws.matters.answerTurn(work, chat, message.runId, yes).applied, true);
  assert.equal(ws.matters.assess(work, "pip", matterId, "v1").resolution.outcome, "intentional");
  // The same message after a restart is the same answer.
  const persisted = structuredClone(ws.matters.persisted()[MATTERS_FIELD]);
  const reopened = new Matters({ save() {} }, persisted);
  assert.equal(reopened.answerTurn(work, chat, message.runId, yes).replay, true);
  // A follow-up message, a message without a client identity and a task-shaped message bind to nothing.
  await ws.submit(chat.id, "And another thing", { clientMessageId: "phone-2" });
  const later = chat.messages.find(m => m.clientMessageId === "phone-2");
  assert.equal(ws.matters.answerTurn(work, chat, later.runId, yes).reason, "not-found");
  const automatic = { ...message, automatic: true, clientMessageId: "phone-3" };
  assert.equal(ws.matters.replyTarget({ ...chat, messages: [...chat.messages.slice(0, index), automatic] }, index), null);
});

test("review 4/5: alert actions record no answer or reminder, even when the save fails", async (t) => {
  const { ws, seen } = live(t);
  const { runId, matterId } = await liveAlert(ws, seen, "Bills");
  const untouched = () => structuredClone(ws.matters.persisted());
  const before = untouched();
  const write = ws.writer.save;
  ws.writer.save = () => { throw new Error("disk full"); };
  try { assert.throws(() => ws.proactive.act("pip", runId, "later"), /disk full/); }
  finally { ws.writer.save = write; }
  assert.deepEqual(untouched(), before, "Not now is not an answer or a reminder request");
  const second = await liveAlert(ws, seen, "Reports");
  const chats = ws.state.chats.length;
  const taken = ws.proactive.act("pip", second.runId, "take");
  await taken.turn;
  assert.equal(ws.state.chats.length, chats + 1, "one dispatch");
  assert.throws(() => ws.proactive.act("pip", second.runId, "take"), /already/);
  assert.equal(ws.state.chats.length, chats + 1, "no second dispatch");
  assert.equal(ws.matters.matter(second.matterId).resolution, null, "starting work is not proof it was handled");
  assert.equal(ws.matters.matter(matterId).resolution, null);
});

test("review 2.1: a duplicate track returns only fields the caller may see; the canonical journal is untouched", () => {
  const f = store();
  const { matterId } = see(f);
  f.m.mutate(f.phone, trackCmd(f));
  deliver(f, matterId);
  f.m.resolveReply(f.work, chatWith(alert("run-1"), said("Mine")), 1, yes);
  f.m.mutate(f.phone, cmd(f, "reassign", { matterId, botId: "b2", expectedRevision: f.m.matters[0].revision }, "k-r"));
  deliver(f, matterId, { botId: "b2", deliveryId: "b2-v2", at: 3_000, sourceRevision: "v2" });
  let g = f.reload();
  const b2 = { ...g.work, ownerBotIds: ["b2"] };
  assert.deepEqual(g.m.read({ ...g.phone, ownerBotIds: ["b2"] }, { version: 1, hostId: g.m.hostId, type: "matter", matterId }).history, []);
  g.m.observe(b2, { botId: "b2", sourceId: "s2", evidenceKey: "shop-mail", eventKey: "order-1", sourceRevision: "v2" });
  const fields = { botId: "b2", sourceId: "s2", title: "Order 1", next: "Check", nextCheckAt: 5_000 };
  const first = g.m.track(b2, fields);
  assert.equal(first.created, false);
  assert.equal(JSON.stringify(first).includes(yes.summary), false, "b1's private answer is not returned");
  assert.equal("resolutionJournal" in first.matter || "resolution" in first.matter, false);
  assert.deepEqual(first.matter.history, []);
  const canonical = () => g.m.matter(matterId).resolutionJournal.map(e => [e.botId, e.response.summary]);
  assert.deepEqual(canonical(), [["b1", yes.summary]], "the stored journal keeps b1's answer, unrelabeled");
  assert.equal(g.m.resolve(b2, "b2-v2", { outcome: "handled", summary: "Second charge expected", at: 3_500 }).applied, true);
  g = g.reload();
  const after = g.m.track(b2, fields);
  assert.equal(JSON.stringify(after).includes(yes.summary), false);
  assert.deepEqual(after.matter.history.map(r => r.summary), ["Second charge expected"]);
  assert.deepEqual(canonical(), [["b1", yes.summary], ["b2", "Second charge expected"]]);
  assert.deepEqual(g.m.track(g.work, fields).matter.history.map(r => r.summary), [yes.summary, "Second charge expected"],
    "a context authorized for both bots sees both");
});

test("review 2.2: a source is reusable only by a bot the host saw observe it; others change nothing", () => {
  const f = store();
  see(f);
  let g = f.reload();
  const b2 = { ...g.work, ownerBotIds: ["b2"] };
  const b2phone = { ...g.phone, ownerBotIds: ["b2"] };
  const before = structuredClone(g.m.persisted());
  assert.throws(() => g.m.track(b2, { botId: "b2", sourceId: "s1", title: "Not mine", next: "Check", nextCheckAt: 5_000 }));
  assert.equal(g.m.mutate(b2phone, trackCmd(g, { botId: "b2" }, "k-b2")).status, "not-found");
  assert.deepEqual(g.m.persisted(), before, "no watch, receipt or source change");
  // With b1's watch active, b2 observing the same source ID records its own view only.
  assert.equal(g.m.mutate(g.phone, trackCmd(g)).status, "applied");
  const watched = structuredClone(g.m.persisted());
  g.m.observe(b2, { botId: "b2", sourceId: "s1", evidenceKey: "shop-mail", eventKey: "order-1", sourceRevision: "v9" });
  const now = structuredClone(g.m.persisted());
  now[MATTERS_FIELD].sources = now[MATTERS_FIELD].sources.filter(s => s.botId !== "b2");
  assert.deepEqual(now, watched, "b1's source revision, identity and watch are unchanged");
  assert.equal(g.m.matters[0].sourceRevision, "v1");
  // b2's own view of the same source still dedupes to the one event identity.
  assert.throws(() => g.m.track(b2, { botId: "b2", sourceId: "s1", title: "Mine", next: "Check", nextCheckAt: 5_000 }),
    /unavailable/, "b2's own copy joins the event, but b2 may not see b1's watch");
  assert.equal(g.m.matters.length, 1);
  g = g.reload();
  // The owner, authorized for both bots, may still give b1's evidence to a b2 watch.
  see(g, { sourceId: "s3", eventKey: "order-3" });
  assert.equal(g.m.mutate(g.phone, trackCmd(g, { botId: "b2", sourceId: "s3" }, "k-s3")).status, "applied");
});

test("review 2.3: a reply binds only in a chat the real Workspace audience check calls private", () => {
  const f = store();
  const { matterId } = see(f);
  deliver(f, matterId);
  let n = 0;
  const attempt = (peopleOf, extra = {}) => {
    const chat = { ...chatWith(alert("run-1"), said("Mine", 3_000 + ++n)), id: "chat-" + n, ...extra };
    f.m.ws = { save() {}, state: { chats: [chat] }, chatPeople: Workspace.prototype.chatPeople, teamChatPeople: Workspace.prototype.teamChatPeople, ...(peopleOf && { peopleOf }) };
    return f.m.answerTurn(f.work, chat, chat.messages[1].runId, yes).applied;
  };
  assert.equal(attempt(() => { throw new Error("team service down"); }), false, "unavailable audience");
  assert.equal(attempt(() => ({ invited: "m1" })), false, "malformed audience");
  assert.equal(attempt(() => null), false, "no answer");
  assert.equal(attempt(() => ({ invited: ["m1"] })), false, "an actual invitee");
  assert.equal(attempt(() => ({ invited: [] })), true, "a known private audience");
  assert.equal(attempt(undefined), true, "a standalone host with no team service");
  assert.equal(attempt(undefined, { createdBy: "m1" }), false, "a member's chat");
  assert.equal(attempt(undefined, { helper: true }), false, "a helper chat");
  // A chat the workspace doesn't have is not assumed private.
  const stray = { ...chatWith(alert("run-1"), said("Mine", 9_000)), id: "stray" };
  f.m.ws = { save() {}, state: { chats: [] }, chatPeople: Workspace.prototype.chatPeople, teamChatPeople: Workspace.prototype.teamChatPeople };
  assert.equal(f.m.answerTurn(f.work, stray, stray.messages[1].runId, yes).applied, false);
});

// Two bots observed the same source ID for unrelated orders: b1 for order A, b2 for order B.
function collide(first = "b1") {
  const f = store();
  const views = { b1: { eventKey: "order-A", sourceRevision: "rev-A" }, b2: { eventKey: "order-B", sourceRevision: "rev-B" } };
  const ids = {};
  for (const botId of first === "b1" ? ["b1", "b2"] : ["b2", "b1"]) {
    ids[botId] = f.m.observe(f.work, { botId, sourceId: "s1", evidenceKey: "shop-mail", ...views[botId] }).matterId;
  }
  return { f, a: ids.b1, b: ids.b2 };
}

test("review 3.1: a check on a reassigned watch never rewrites another event's source row", () => {
  const { f, a, b } = collide();
  const rowOf = (m, botId) => JSON.stringify(m.sources.find(s => s.sourceId === "s1" && s.botId === botId));
  const bBefore = rowOf(f.m, "b2");
  const aBefore = rowOf(f.m, "b1");
  assert.equal(f.m.mutate(f.phone, trackCmd(f, { sourceId: "s1" }, "k-a")).targetId, a);
  f.m.mutate(f.phone, cmd(f, "reassign", { matterId: a, botId: "b2", expectedRevision: 1 }, "k-move"));
  const [check] = f.m.due(5_000);
  assert.equal(f.m.finishCheck(check, { kind: "verified", sourceRevision: "new-A", nextCheckAt: 7_000 }).applied, true);
  assert.equal(f.m.matter(a).sourceRevision, "new-A", "the watch itself moves on");
  assert.equal(rowOf(f.m, "b2"), bBefore, "order B's observation is untouched");
  assert.equal(rowOf(f.m, "b1"), aBefore, "no observation by the current assignee, so no source row changes");
  const g = f.reload();
  assert.equal(rowOf(g.m, "b2"), bBefore, "byte-for-byte after save and reload");
  const tracked = g.m.track(g.work, { botId: "b2", sourceId: "s1", title: "Order B", next: "Check", nextCheckAt: 8_000 });
  assert.deepEqual([tracked.matter.matterId, tracked.matter.sourceRevision], [b, "rev-B"]);
});

test("review 3.2: an owner fallback to another bot's source refuses ambiguous events and keeps own-source precedence", () => {
  for (const first of ["b1", "b2"]) {
    const { f, a, b } = collide(first);
    const phone = { ...f.phone, ownerBotIds: ["b1", "b2", "b3"] };
    const before = structuredClone(f.m.persisted());
    assert.equal(f.m.mutate(phone, trackCmd(f, { botId: "b3", sourceId: "s1" }, "k-b3")).status, "not-found", first + " first");
    assert.deepEqual(f.m.persisted(), before, "no watch, save or receipt");
    assert.equal(f.m.mutate(phone, trackCmd(f, { botId: "b2", sourceId: "s1" }, "k-b2")).targetId, b, "b2's own source wins");
    assert.equal(f.m.mutate(phone, trackCmd(f, { botId: "b1", sourceId: "s1" }, "k-b1")).targetId, a, "b1's own source wins");
  }
  // A single other bot's source hands over; copies of one event from two bots are not ambiguous.
  const f = store();
  const phone = { ...f.phone, ownerBotIds: ["b1", "b2", "b3"] };
  const work = { ...f.work, ownerBotIds: ["b1", "b2", "b3"] };
  const one = f.m.observe(work, { botId: "b1", sourceId: "s5", evidenceKey: "bank", eventKey: "refund-5", sourceRevision: "v1" }).matterId;
  assert.equal(f.m.mutate(phone, trackCmd(f, { botId: "b3", sourceId: "s5" }, "k-s5")).targetId, one);
  const same = f.m.observe(work, { botId: "b1", sourceId: "s6", evidenceKey: "bank", eventKey: "refund-6", sourceRevision: "v1" }).matterId;
  f.m.observe(work, { botId: "b2", sourceId: "s6", evidenceKey: "bank", eventKey: "refund-6", sourceRevision: "v1" });
  assert.equal(f.m.mutate(phone, trackCmd(f, { botId: "b3", sourceId: "s6" }, "k-s6")).targetId, same);
});
