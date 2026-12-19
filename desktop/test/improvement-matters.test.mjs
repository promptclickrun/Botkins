// Host matter store over the v1 follow-up rules. Synthetic data only.
import assert from "node:assert/strict";
import test from "node:test";
import { Workspace } from "./starter.mjs";
import { tempDir } from "./fake-copilot.mjs";
import { Matters, MATTERS_FIELD } from "../desktop/improvement/matters.mjs";
import { followingRow } from "../desktop/improvement/contract.mjs";

const clock = (start = 1_000) => { let t = start; const now = () => t; now.set = v => { t = v; }; return now; };

function store(saved, now = clock()) {
  const ws = { saves: 0, save() { this.saves++; } };
  const m = new Matters(ws, saved, { now });
  const work = { hostId: m.hostId, principal: { kind: "owner" }, privateContext: true, ownerBotIds: ["b1", "b2"] };
  const phone = { ...work, device: "phone", synced: true, capabilities: ["continuous-improvement-v1"] };
  return { m, ws, now, work, phone, desktop: { ...phone, device: "desktop" } };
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
const deliver = (f, matterId, fields) => f.m.recordDelivery(f.work, {
  version: 1, hostId: f.m.hostId, person: "owner", botId: "b1", deliveryId: "run-1", matterId, at: 2_000,
  status: "delivered", sourceRevision: "v1", fact: "Order 1 charged 40.00", action: "Confirm the purchase",
  reAlertWhen: "A different amount or a second charge", ...fields,
});
const chatWith = (...messages) => ({ id: "chat-1", messages });
const alert = runId => ({ role: "assistant", text: "Order 1 was charged.", proactiveRunId: runId, time: 2_000 });
const said = (text, time = 3_000, extra) => ({ role: "user", text, time, ...extra });

test("duplicate receipts join one matter: one row, one job, no second watch", () => {
  const f = store();
  const first = see(f);
  const copy = see(f, { sourceId: "s1-forwarded-copy" });
  assert.equal(copy.matterId, first.matterId);
  const receipt = f.m.mutate(f.phone, trackCmd(f));
  assert.equal(receipt.status, "applied");
  assert.equal(receipt.targetId, first.matterId);
  // Tracking the duplicate from another device or by the agent reuses the same watch.
  assert.deepEqual(f.m.mutate(f.desktop, trackCmd(f, { sourceId: "s1-forwarded-copy" }, "k-other")),
    { version: 1, status: "conflict", reason: "revision", currentRevision: 1 });
  const agent = f.m.track(f.work, { botId: "b1", sourceId: "s1-forwarded-copy", title: "Refund", next: "Check", nextCheckAt: 5_000 });
  assert.equal(agent.created, false);
  assert.equal(f.m.matters.length, 1);
  assert.deepEqual(f.m.due(5_000).map(m => m.job.jobId), ["follow-up-" + first.matterId]);
  // The exact retry of the interrupted write returns the same acknowledgement.
  assert.deepEqual(f.m.mutate(f.phone, trackCmd(f)), receipt);
  assert.equal(f.m.mutate(f.phone, trackCmd(f, { sourceId: "unknown" }, "k-unknown")).status, "not-found");
});

test("unrelated orders from the same sender stay independent", () => {
  const f = store();
  const one = see(f);
  const two = see(f, { sourceId: "s2", eventKey: "order-2" });
  assert.notEqual(one.matterId, two.matterId);
  deliver(f, one.matterId);
  f.m.resolveReply(f.work, chatWith(alert("run-1"), said("That one was me")), 1, { outcome: "intentional", summary: "Purchase confirmed" });
  const other = f.m.assess(f.work, "b1", two.matterId, "v1");
  assert.equal(other.lastCommunicated, null);
  assert.equal(other.resolution, null);
  assert.equal(other.priorResolution, null);
  assert.equal(other.changedSinceCommunicated, true);
  assert.equal(other.changedSinceResolution, null);
});

test("a confirmed purchase stays quiet through rewordings and copies; an unexpected bill is flagged to reassess", () => {
  const f = store();
  const { matterId } = see(f);
  assert.equal(deliver(f, matterId).recorded, true);
  const chat = chatWith(alert("run-1"), said("Yes, I bought that"));
  const answered = f.m.resolveReply(f.work, chat, 1, { outcome: "intentional", summary: "Purchase confirmed" });
  assert.equal(answered.applied, true);
  // Two rewordings and an unread copy of the same order state: nothing changed since the answer.
  for (const sourceId of ["s1", "s1-reworded", "s1-unread-copy"]) {
    const { matterId: same, assessment } = see(f, { sourceId });
    assert.equal(same, matterId);
    assert.equal(assessment.changedSinceCommunicated, false);
    assert.equal(assessment.changedSinceResolution, false);
    assert.equal(assessment.resolution.outcome, "intentional");
  }
  // A send retry is the same delivery, not a second interruption.
  assert.equal(deliver(f, matterId, { deliveryId: "run-1-retry" }).recorded, false);
  // A genuinely unexpected bill on the same order is a new revision: compare, don't suppress.
  const bill = see(f, { sourceId: "s1-bill", sourceRevision: "v2" }).assessment;
  assert.equal(bill.changedSinceResolution, true);
  assert.equal(bill.changedSinceCommunicated, true);
  assert.equal(bill.resolution.outcome, "intentional", "the earlier answer stays visible for comparison");
  // No host veto: the agent can tell them, and the earlier answer becomes prior context only.
  assert.equal(deliver(f, matterId, { deliveryId: "run-2", at: 4_000, sourceRevision: "v2", fact: "Second charge 40.00" }).recorded, true);
  const after = f.m.assess(f.work, "b1", matterId, "v2");
  assert.equal(after.resolution, null);
  assert.equal(after.priorResolution.outcome, "intentional");
  const { recent } = f.m.context(f.work, "b1", 20, matterId);
  assert.deepEqual(recent.map(r => [r.deliveryId, r.resolution?.outcome ?? null, r.priorResolution?.outcome ?? null]),
    [["run-2", null, "intentional"], ["run-1", "intentional", null]]);
  // An agreed reminder at the same revision is its own occurrence, not a retry.
  assert.equal(deliver(f, matterId, { deliveryId: "run-3", at: 5_000, sourceRevision: "v2", reminderId: "due-1" }).recorded, true);
});

test("chat replies bind to the original alert, retry idempotently and never answer a newer alert", () => {
  const f = store();
  const { matterId } = see(f);
  deliver(f, matterId);
  const chat = chatWith(alert("run-1"), said("I did buy it"));
  const first = f.m.resolveReply(f.work, chat, 1, { outcome: "intentional", summary: "Purchase confirmed" });
  const again = f.m.resolveReply(f.work, chat, 1, { outcome: "intentional", summary: "Purchase confirmed" });
  assert.equal(again.replay, true);
  assert.equal(again.resolution.resolutionId, first.resolution.resolutionId);
  // A correction to the same alert is newer and wins; an older retry cannot overwrite it.
  chat.messages.push(said("Actually only the first charge", 3_500));
  assert.equal(f.m.resolveReply(f.work, chat, 2, { outcome: "corrected", summary: "Only the first charge" }).applied, true);
  assert.equal(f.m.resolve(f.work, "run-1", { outcome: "handled", summary: "Old retry", at: 3_100 }).reason, "stale");
  // Once a newer alert exists, a late answer to the old one is refused.
  deliver(f, matterId, { deliveryId: "run-2", at: 4_000, sourceRevision: "v2" });
  assert.equal(f.m.resolve(f.work, "run-1", { outcome: "handled", summary: "Late" }).reason, "superseded");
  // An optimistic writer that read before the new alert loses the revision race.
  const stale = f.m.matter(matterId).revision - 1;
  assert.equal(f.m.resolve(f.work, "run-2", { outcome: "handled", summary: "Done", expectedRevision: stale }).reason, "revision");
  // Member messages, bots and member chats never bind.
  assert.equal(f.m.replyTarget(chatWith(alert("run-2"), said("hi", 5_000, { author: { memberId: "m1" } })), 1), null);
  assert.equal(f.m.replyTarget({ ...chatWith(alert("run-2"), said("hi")), createdBy: "m1" }, 1), null);
  assert.equal(f.m.replyTarget(chatWith(said("before any alert")), 0), null);
});

test("acting on the alert elsewhere records the answer on that alert", () => {
  const f = store();
  const { matterId } = see(f);
  deliver(f, matterId);
  assert.equal(f.m.acted(f.work, "run-1", "later").resolution.outcome, "remind");
  assert.equal(f.m.acted(f.work, "run-1", "later").replay, true);
  assert.equal(f.m.acted(f.work, "unknown-run", "take").applied, false);
  assert.equal(f.m.assess(f.work, "b1", matterId, "v1").resolution.outcome, "remind");
});

test("conflicting phone and desktop edits: one wins, the other refreshes; exact replays are safe", () => {
  const f = store();
  see(f);
  const { targetId: matterId } = f.m.mutate(f.phone, trackCmd(f));
  const snooze = cmd(f, "snooze", { matterId, nextCheckAt: 9_000, expectedRevision: 1 }, "phone-snooze");
  const stop = cmd(f, "stop", { matterId, expectedRevision: 1 }, "desktop-stop");
  const won = f.m.mutate(f.phone, snooze);
  assert.equal(won.revision, 2);
  assert.deepEqual(f.m.mutate(f.desktop, stop), { version: 1, status: "conflict", reason: "revision", currentRevision: 2 });
  assert.deepEqual(f.m.mutate(f.phone, snooze), won);
  assert.equal(f.m.mutate(f.phone, { ...snooze, nextCheckAt: 9_999 }).reason, "key-reuse");
  assert.equal(f.m.matters[0].state, "snoozed");
  assert.equal(f.m.matters[0].job.nextCheckAt, 9_000);
  // Learning and setup commands belong to the policy runtime, never to this store.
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
  const tracked = ws.matters.mutate(phone(), {
    version: 1, hostId: ws.matters.hostId, idempotencyKey: "track-1", type: "track", expectedRevision: 0,
    botId: "b1", sourceId: "s1", title: "Refund", next: "Check the statement", nextCheckAt: 5_000,
  });
  assert.equal(tracked.status, "applied");
  // Nothing private reaches the shared state or the snapshot sent to windows and phones.
  assert.equal(MATTERS_FIELD in ws.state, false);
  assert.equal(JSON.stringify(ws.snapshot()).includes("refund-1"), false);
  ws.close();
  ws = open();
  const [check] = ws.matters.due(5_000);
  assert.equal(check.matterId, tracked.targetId);
  const partial = ws.matters.finishCheck(check, { kind: "partial", nextCheckAt: 6_000 });
  assert.equal(partial.matter.state, "pending");
  assert.deepEqual(ws.matters.following(phone()).map(r => [r.state, r.checkPending]), [["pending", true]]);
  // A second runner holding the same snapshot can't record a second result.
  assert.equal(ws.matters.finishCheck(check, { kind: "partial", nextCheckAt: 6_000 }).reason, "revision");
  const [again] = ws.matters.due(6_000);
  assert.equal(ws.matters.finishCheck(again, { kind: "resolved", sourceRevision: "v2", nextCheckAt: null }).matter.state, "handled");
  assert.deepEqual(ws.matters.following(phone()), []);
  ws.close();
  ws = open();
  assert.deepEqual(ws.matters.due(1e12), []);
  assert.equal(ws.matters.matters[0].state, "handled");
  assert.equal(ws.matters.mutate(phone(), {
    version: 1, hostId: ws.matters.hostId, idempotencyKey: "track-2", type: "track", expectedRevision: 0,
    botId: "b1", sourceId: "s1", title: "Refund", next: "Check", nextCheckAt: 9_000,
  }).reason, "terminal");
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

test("evidence stays private: members, other hosts, other bots and goal links see nothing extra", () => {
  const f = store();
  see(f);
  const { targetId: matterId } = f.m.mutate(f.phone, trackCmd(f));
  deliver(f, matterId);
  const member = { ...f.phone, principal: { kind: "member", memberId: "m1" } };
  assert.equal(f.m.mutate(member, trackCmd(f, {}, "k-m")).status, "forbidden");
  assert.equal(f.m.read(member, { version: 1, hostId: f.m.hostId, type: "matter", matterId }).status, "forbidden");
  assert.deepEqual(f.m.following(member), []);
  assert.equal(f.m.mutate({ ...f.phone, hostId: "elsewhere" }, trackCmd(f, {}, "k-h")).status, "wrong-host");
  // A bot outside the owner's bots gets neither rows, detail nor recommendation context.
  const other = { ...f.phone, ownerBotIds: ["b2"] };
  assert.deepEqual(f.m.following(other), []);
  assert.equal(f.m.read(other, { version: 1, hostId: f.m.hostId, type: "matter", matterId }).status, "not-found");
  assert.deepEqual(f.m.context(f.work, "b2", 20).recent, []);
  assert.deepEqual(f.m.context({ ...f.work, principal: { kind: "member" } }, "b1", 20).recent, []);
  assert.throws(() => see(f, { botId: "b9" }), /unavailable/);
  assert.throws(() => f.m.observe({ ...f.work, privateContext: false }, {
    botId: "b1", sourceId: "s9", evidenceKey: "x", eventKey: "y", sourceRevision: "v1" }), /unavailable/);
  // A source can't be moved under another event to read its history.
  assert.throws(() => see(f, { eventKey: "order-2" }), /another matter/);
  // The projection carries no evidence keys, journal or source references.
  const [row] = f.m.following(f.phone);
  assert.equal(followingRow.safeParse(row).success, true);
  assert.deepEqual(Object.keys(row).sort(), ["botId", "checkPending", "matterId", "next", "nextCheckAt", "projectionId", "revision", "state", "title"]);
  // Linking a goal needs an authorized goal and points from the private row to the goal only.
  const link = cmd(f, "linkGoal", { matterId, goalId: "goal-1", expectedRevision: 2 }, "k-goal");
  assert.equal(f.m.mutate(f.phone, link).status, "forbidden");
  assert.equal(f.m.mutate({ ...f.phone, authorizedGoalIds: ["goal-1"] }, link).status, "applied");
  assert.equal(f.m.following(f.phone)[0].goalId, "goal-1");
  assert.equal(f.m.matters[0].job.jobId, "follow-up-" + matterId, "the goal link reuses the same schedule");
  const detail = f.m.read(f.phone, { version: 1, hostId: f.m.hostId, type: "matter", matterId });
  assert.equal(JSON.stringify(detail).includes("shop-mail"), false);
});

test("reassignment keeps one watch and the original sender for a pending reply", () => {
  const f = store();
  const { matterId } = see(f);
  deliver(f, matterId);
  f.m.mutate(f.phone, trackCmd(f));
  const tracked = f.m.matters[0];
  assert.equal(tracked.lastDeliveryOrigin.botId, "b1");
  assert.equal(f.m.outcomes.length, 0, "the alert outcome joined the watch");
  const moved = f.m.mutate(f.phone, cmd(f, "reassign", { matterId, botId: "b2", expectedRevision: tracked.revision }, "k-r"));
  assert.equal(moved.status, "applied");
  assert.equal(f.m.matters.length, 1);
  assert.equal(f.m.matters[0].job.jobId, tracked.job.jobId);
  const answer = f.m.resolveReply(f.work, chatWith(alert("run-1"), said("Expected")), 1, { outcome: "intentional", summary: "Expected" });
  assert.equal(answer.applied, true);
  assert.equal(f.m.assess(f.work, "b1", matterId, "v1").resolution.outcome, "intentional");
  assert.equal(f.m.assess(f.work, "b2", matterId, "v1").resolution, null, "the new assignee does not inherit b1's history");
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
  assert.deepEqual(new Matters({}, { version: 2, matters: saved.matters }).matters, []);
  assert.deepEqual(new Matters({}, undefined).persisted(), {});
});
