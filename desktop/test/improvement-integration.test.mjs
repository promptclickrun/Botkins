// Continuous improvement integration: the learning policy, Goals > Following up and rolling
// recommendation context on one host at once, then the rollback (every switch off) and back.
// Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { followingPart, followingTools, messageSource } from "../desktop/improvement/following.mjs";
import { tickChatSchedules } from "../desktop/schedules.mjs";

const T0 = 1_797_000_000_000;
let n = 0;
const rid = () => "int-" + String(++n).padStart(6, "0");

const checks = [];
function open(t, dir, options) {
  const ws = new Workspace(dir, fakeClient().client, () => {}, options);
  ws.hillClimber.schedule = () => {};
  ws.hillClimber.runRetro = async () => {};
  // The follow-up check model, the only synthetic part of a scheduled check.
  ws.state.settings.upkeepModel = { provider: "copilot", model: "little-owl" };
  ws.upkeep.runPassModel = async (ctx, { prompt }) => {
    checks.push(JSON.parse(prompt).followUp.title);
    return { text: JSON.stringify({ status: "unchanged" }) };
  };
  t.after(() => ws.close());
  return ws;
}
const ALL_ON = { learningPolicy: { enabled: true }, following: { enabled: true }, recommendationContext: "compact8" };
const ROLLED_BACK = { learningPolicy: { enabled: false }, following: { enabled: false }, recommendationContext: "compact8", recommendationContextRollback: true };

function seedChat(ws) {
  const botId = ws.state.bots[0].id;
  const chat = { id: "c-int", botId, title: "Orders", time: T0, established: true, messages: [
    { role: "user", text: "Follow up until the refund for order A arrives.", runId: "r1", time: T0 + 1 },
    { role: "assistant", text: "I'll follow up until it arrives.", runId: "r1", time: T0 + 2 },
  ] };
  ws.state.chats.unshift(chat);
  return { chat, botId };
}
function commitTool(ws, chat, botId, runId) {
  ws.active ??= new Map();
  if (!ws.active.has(chat.id)) ws.active.set(chat.id, {});
  const [commit] = followingTools(ws, { id: botId }, chat, { id: runId }, ws.active.get(chat.id), () => ws.followingOn);
  return (args) => JSON.parse(commit.handler(args));
}
const change = (ws, patch, requestId = rid()) => ws.learningPolicy.set({ requestId, expectedRevision: ws.learningPolicy.record.revision, ...patch });

/** Everything a rollback must keep: consent, opt-outs, receipts, proactive preferences, rows, lifecycle. */
function snapshot(ws, botId, matterId) {
  const host = ws.matters.hostId;
  return {
    // updatedAt is the last write's timestamp, not part of the normalized record a load returns.
    record: (({ updatedAt, ...r }) => structuredClone(r))(ws.learningPolicy.record),
    preferences: structuredClone(ws.proactive.config(botId)),
    matters: structuredClone(ws.matters.persisted()),
    rows: followingPart(ws, true).following,
    detail: ws.following.improvementRead({ version: 1, hostId: host, type: "matter", matterId }),
  };
}

test("one host: learning, Following up and rolling context together; rollback keeps preferences, active follow-ups and history", async (t) => {
  const dir = tempDir(t, "ci-integration-");
  let ws = open(t, dir, ALL_ON);
  assert.ok(ws.learningPolicy.enabled && ws.followingOn && ws.proactive.recommendations, "every part is in force");

  // Learning: one Yes, then an opt-out for the second agent. Quiet updates stay the default.
  const [first, second] = ws.state.bots;
  assert.equal(change(ws, { setup: "yes", botId: first.id }).applied, true);
  if (second) assert.equal(change(ws, { agent: { botId: second.id, on: false } }).applied, true);
  assert.equal(ws.learningPolicy.view().showUpdates, false);

  // A proactive preference and an active, snoozed follow-up on the same host.
  ws.proactive.setBot(first.id, { enabled: true, setUp: true, sweepHours: 1, watch: ["runs"], people: { owner: { on: true } } });
  const { chat, botId } = seedChat(ws);
  const made = commitTool(ws, chat, botId, "r1")({ title: "Refund for order A", next: "Check the card statement",
    nextCheckAt: new Date(T0 + 3_600_000).toISOString(), eventKey: "refund:order-a" });
  assert.equal(made.created, true);
  const [row] = followingPart(ws, true).following;
  const snoozed = ws.following.improvementMutate({ version: 1, hostId: ws.matters.hostId, idempotencyKey: "k-snooze",
    expectedRevision: row.revision, type: "snooze", matterId: row.matterId, nextCheckAt: T0 + 5 * 86_400_000 });
  assert.equal(snoozed.status, "applied");
  // A duplicate of the same commitment from another turn reuses the row: one row, one job.
  const again = commitTool(ws, chat, botId, "r2")({ title: "Refund A again", next: "Check", nextCheckAt: new Date(T0 + 1).toISOString(), eventKey: "Refund:Order-A" });
  assert.deepEqual([again.created, again.matterId], [false, made.matterId]);
  assert.equal(new Set(ws.matters.matters.map((m) => m.job.jobId)).size, 1);
  ws.save();
  const before = snapshot(ws, first.id, made.matterId);
  assert.ok(before.record.receipts.length >= 1, "consent history exists");
  assert.deepEqual(before.detail.events.map((e) => e.kind), ["committed", "snoozed"]);

  // Rollback: the context override plus both feature flags off.
  ws.close();
  ws = open(t, dir, ROLLED_BACK);
  assert.equal(ws.proactive.recommendations, undefined, "rollback override wins over the selector");
  assert.equal(ws.learningPolicy.view().available, false);
  assert.equal(ws.snapshot().settings.learningRevision, undefined, "the local window can use the legacy switch after rollback");
  assert.equal(ws.followingOn, false);
  assert.equal(followingPart(ws, ws.followingOn), undefined, "no rows go to devices while off");
  const query = { version: 1, hostId: before.detail.hostId, type: "matter", matterId: made.matterId };
  assert.deepEqual(ws.following.improvementRead(query), { version: 1, status: "unsupported" });
  assert.deepEqual(ws.proactive.config(first.id), before.preferences);
  // The due job does not run while rolled back.
  assert.equal(ws.followUpJobs, undefined);
  await tickChatSchedules(ws, Date.now());
  assert.deepEqual(checks, []);
  // Saving while rolled back must not drop what the disabled parts own.
  ws.setPreferences({ proactive: { enabled: true } });
  ws.save();

  // Roll forward: the same consent, opt-outs, receipts, preference, row, job and lifecycle.
  ws.close();
  ws = open(t, dir, ALL_ON);
  assert.ok(ws.proactive.recommendations);
  const after = snapshot(ws, first.id, made.matterId);
  assert.deepEqual(after.record, before.record);
  assert.deepEqual(after.preferences, before.preferences);
  assert.deepEqual(after.matters, before.matters);
  assert.deepEqual(after.rows, before.rows);
  assert.deepEqual(after.detail, before.detail);
  // Rolled forward, the same job is due and runs once on the schedule tick.
  await tickChatSchedules(ws, Date.now());
  assert.deepEqual(checks, ["Refund for order A"]);
  assert.equal(ws.matters.matter(made.matterId).checkPending, false);
});

test("host: [On@r1, the same On retried@r1, Off@r2] leaves learning off with a new epoch", (t) => {
  const ws = open(t, tempDir(t, "ci-integration-"), ALL_ON);
  const botId = ws.state.bots[0].id;
  assert.equal(change(ws, { setup: "no", botId }).applied, true);
  const r1 = ws.learningPolicy.record.revision;
  const epoch = ws.learningPolicy.epoch;
  const on = { requestId: rid(), expectedRevision: r1, learn: true };
  assert.equal(ws.learningPolicy.set(on).applied, true);
  const retry = ws.learningPolicy.set(on);
  assert.deepEqual([retry.applied, retry.reason], [false, "retry"]);
  const off = ws.learningPolicy.set({ requestId: rid(), expectedRevision: retry.revision, learn: false });
  assert.equal(off.applied, true);
  assert.equal(ws.learningPolicy.view().on, false);
  assert.ok(ws.learningPolicy.epoch > epoch, "Off moves the epoch so queued reviews cannot write");
  // The stale On never comes back, even replayed again after the Off.
  assert.equal(ws.learningPolicy.set(on).applied, false);
  assert.equal(ws.learningPolicy.view().on, false);
});

test("defaults: with no flags the host advertises and runs none of the new parts", (t) => {
  const prev = [process.env.BOTKINS_ENABLE_LEARNING_POLICY, process.env.BOTKINS_ENABLE_FOLLOWING];
  delete process.env.BOTKINS_ENABLE_LEARNING_POLICY;
  delete process.env.BOTKINS_ENABLE_FOLLOWING;
  t.after(() => {
    if (prev[0] !== undefined) process.env.BOTKINS_ENABLE_LEARNING_POLICY = prev[0];
    if (prev[1] !== undefined) process.env.BOTKINS_ENABLE_FOLLOWING = prev[1];
  });
  const ws = open(t, tempDir(t, "ci-integration-"), {});
  assert.equal(ws.learningPolicy.enabled, false);
  assert.equal(ws.followingOn, false);
  assert.equal(ws.proactive.recommendations, undefined, "lines8 baseline: no selector, no rolling context");
});
