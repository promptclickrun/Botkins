// Reference transitions and visible information, not a scheduler, trainer or model simulation.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  command, learningReceipt, linkPart, readResult, preflight, applied, policyRecord,
} from '../desktop/improvement/contract.mjs';
import {
  initialPolicy, policyAfter, effective, reviewTicket, canCommit, canUndo, visibility, recoveryFor, legacyProjection,
} from '../desktop/improvement/policy.mjs';
import {
  privateMatter, matterKey, deliveryKey, delivered, due, afterCheck, followingRows, editMatter,
  recommendationContext, resolveDelivery, watches,
} from '../desktop/improvement/follow-up.mjs';
import {
  owner, member, local, scope, setup, track, policy, change, matter, part, delivery, resolution,
  recommendationCases, roundTrip, order,
} from './fixtures/improvement-v1.mjs';

const request = (type, fields, expectedRevision = 1) => command.parse({
  version: 1, hostId: 'h1', idempotencyKey: `k-${type}`, type, expectedRevision, ...fields,
});
const off = policyAfter(policy, request('consent', { answer: 'no' }), owner);
const second = {
  ...matter, matterId: 'b', eventKey: 'refund-b', sourceId: 's2', title: 'Refund B',
  job: { jobId: 'j2', nextCheckAt: 500 }, projection: { projectionId: 'p2', visibility: 'private' },
};

test('1: two private refunds survive restart, shared goal and reassignment without automatic learning or outreach', () => {
  const archive = roundTrip({ policy: off, proactive: false, matters: [matter, second], sharedGoals: ['g1'] });
  const reassigned = editMatter(archive.matters[0], request('reassign', { matterId: 'a', botId: 'b2' }), owner);
  const both = [reassigned, archive.matters[1]];
  assert.equal(effective(archive.policy, scope).automatic, false);
  assert.equal(matterKey(reassigned), matterKey(matter));
  assert.notEqual(matterKey(reassigned), matterKey(second));
  assert.deepEqual(due(both, 499), []);
  assert.deepEqual(due(both, 500).map(m => [m.job.jobId, m.botId]), [['j1', 'b2'], ['j2', 'b1']]);
  assert.deepEqual(followingRows([matter], owner), part.following);
  assert.deepEqual(followingRows(both, member), []);
  assert.deepEqual(followingRows(both, { ...owner, hostId: 'other' }), []);
  assert.deepEqual(followingRows(both, { ...owner, ownerBotIds: ['b1'] }).map(r => r.matterId), ['b']);
  assert.equal(privateMatter.safeParse({ ...matter, projection: { ...matter.projection, visibility: 'shared' } }).success, false);
  assert.equal(privateMatter.safeParse({ ...matter, person: 'm1' }).success, false);
  const promote = request('linkGoal', { matterId: 'b', goalId: 'g1' });
  assert.throws(() => editMatter(second, promote, owner), /goal/i);
  const linked = editMatter(second, promote, { ...owner, authorizedGoalIds: ['g1'] });
  assert.deepEqual(linked.job, second.job);
  assert.deepEqual(linked.projection, { ...second.projection, goalId: 'g1' });
  assert.equal(watches.safeParse([matter, { ...second, job: matter.job }]).success, false);
  assert.equal(watches.safeParse([matter, { ...second, projection: matter.projection }]).success, false);
  assert.throws(() => editMatter(matter, request('reassign', { matterId: 'a', botId: 'b3' }), owner));
  const unchanged = afterCheck(reassigned, { kind: 'verified', sourceRevision: 'v1', nextCheckAt: 900 }, reassigned);
  const changed = afterCheck(second, { kind: 'verified', sourceRevision: 'v2', nextCheckAt: 900 }, second);
  assert.equal(unchanged.sourceRevision, reassigned.sourceRevision);
  assert.notEqual(changed.sourceRevision, second.sourceRevision);
  assert.equal(deliveryKey(delivery), deliveryKey({ ...delivery, botId: 'b2', fact: 'Different wording' }));
  assert.notEqual(deliveryKey(delivery), deliveryKey({ ...delivery, sourceRevision: 'v2' }));
});

test('2: one Yes, quiet correction, private history and compare-before-Undo on the next session', () => {
  const chosen = policyAfter(initialPolicy('h1', { kind: 'new' }), setup, owner);
  const entry = learningReceipt.parse(change);
  const before = { revision: 2, value: 'imperial' };
  const correction = { id: 'e1', value: 'metric' };
  const ticket = reviewTicket(owner, chosen, scope);
  const accepted = entry.beforeRevision === before.revision && entry.evidenceIds.includes(correction.id) &&
    canCommit(owner, chosen, scope, ticket);
  const session = roundTrip({ policy: chosen, entries: accepted ? [entry] : [],
    target: accepted ? { revision: entry.afterRevision, value: correction.value } : before });
  assert.equal(session.target.value, 'metric');
  assert.equal(visibility(session.policy, 'report'), 'history');
  const result = readResult.parse({ version: 1, hostId: 'h1', type: 'history', entries: session.entries });
  assert.equal(result.entries[0].why, 'Explicit correction');
  const undo = request('undo', { changeId: 'c1' }, 3);
  const restore = (ctx, target, input) => canUndo(ctx, entry, input, target.revision)
    ? { revision: target.revision + 1, value: before.value } : target;
  assert.deepEqual(restore(owner, session.target, undo), { revision: 4, value: 'imperial' });
  const later = { revision: 4, value: 'custom' };
  assert.equal(restore(owner, later, undo), later);
  assert.equal(restore(owner, later, { ...undo, expectedRevision: 4 }), later);
  assert.equal(restore(member, session.target, undo), session.target);
  assert.equal(canUndo(owner, { ...entry, status: 'undone' }, undo, 3), false);
  assert.equal(learningReceipt.safeParse({ ...change, kind: 'inference' }).success, false);
  assert.equal(learningReceipt.safeParse({ ...change, kind: 'inference', evidenceIds: ['e1', 'e1'] }).success, false);
  assert.equal(learningReceipt.safeParse({ ...change, kind: 'inference', evidenceIds: ['e1', 'e2'] }).success, true);
});

test('3: opt-out cancels in-flight review and prevents catch-up, including after re-enable', () => {
  const ticket = reviewTicket(local, policy, scope);
  assert.equal(canCommit(local, policy, scope, ticket), true);
  assert.equal(canCommit(owner, policy, scope, ticket), true);
  assert.equal(canCommit(owner, off, scope, ticket), false);
  assert.equal(canCommit(member, policy, scope, ticket), false);
  assert.equal(canCommit({ ...owner, privateContext: false }, policy, scope, ticket), false);
  assert.equal(canCommit(owner, policy, { ...scope, botId: 'b2' }, ticket), false);
  assert.equal(reviewTicket(owner, policy, { ...scope, botId: 'member-bot' }), null);
  assert.equal(reviewTicket(owner, policy, { hostId: 'h1', person: 'owner' }), null);
  assert.equal(reviewTicket(owner, policy, { ...scope, person: 'm1' }), null);
  const reportsOnly = policyAfter(off, request('updates', { showUpdates: true }, 2), owner);
  const during = reviewTicket(owner, reportsOnly, scope);
  assert.equal(during, null);
  assert.deepEqual(effective(reportsOnly, scope), { automatic: false, showUpdates: true });
  const resumed = policyAfter(reportsOnly, request('consent', { answer: 'yes' }, 3), owner);
  assert.equal(canCommit(owner, resumed, scope, during), false);
  assert.equal(canCommit(owner, resumed, scope, ticket), false);
  assert.equal(canCommit(owner, resumed, scope, reviewTicket(owner, resumed, scope)), true);
  assert.deepEqual(due([matter], 500), [matter]);
  assert.equal(preflight(owner, track, 0).kind, 'commit');
  assert.equal(canUndo(owner, change, request('undo', { changeId: 'c1' }, 3), 3), true);
});

test('4: refresh a confirmed order outside the recent window, without suppressing a changed or unrelated bill', () => {
  const recent = { ...delivery, at: 250, deliveryId: 'd2', matterId: 'z' };
  const rows = [delivery, recent, ...['held', 'silent', 'failed'].map(status => ({ ...delivery, status, at: 400 })),
    { ...delivery, at: 500, person: 'm1' }, { ...delivery, at: 500, botId: 'b2' }, { ...delivery, at: 500, hostId: 'h2' }];
  const context = (matters, id, limit, actor = owner) => recommendationContext(actor, 'b1', rows, matters, limit, id);
  const original = order; // No automatic watch or projection just because an order was mentioned.
  assert.equal(context([original], 'a', 1).matching.resolution, null);
  const answered = resolveDelivery(original, delivery, resolution);
  assert.deepEqual(context([answered], 'a', 1, local).matching.resolution, resolution);
  assert.equal(reviewTicket(local, off, scope), null);
  assert.deepEqual(resolveDelivery(answered, delivery, resolution), answered);
  assert.throws(() => resolveDelivery(answered, delivery, { ...resolution, outcome: 'handled' }));
  assert.throws(() => resolveDelivery(original, delivery, { ...resolution, deliveryId: 'unrelated' }));
  assert.throws(() => resolveDelivery(original, { ...delivery, person: 'm1' }, resolution));
  assert.deepEqual(context([answered], 'a', 1).recent.map(r => r.deliveryId), ['d2']);
  assert.deepEqual(context([answered], 'a', 2).recent.map(r => r.deliveryId), ['d2', 'd1']);
  assert.deepEqual(context([answered], 'a', 1, member), { recent: [], matching: null });
  assert.deepEqual(context([answered], 'a', 1, { ...owner, privateContext: false }), { recent: [], matching: null });
  assert.equal(context([answered], 'a', 0).matching.resolution.resolutionId, 'r1');
  for (const c of recommendationCases) {
    const { matching } = context([answered], c.matterId, 1);
    // Assert the facts available to the decision, not a runtime notify/silent policy.
    if (c.expected === 'independent') assert.equal(matching, null);
    else if (c.expected === 'remind') assert.notEqual(deliveryKey({ ...delivery, reminderId: c.reminderId }), deliveryKey(delivery));
    else {
      assert.deepEqual(matching.resolution, resolution);
      assert.equal(matching.sourceRevision === c.sourceRevision, c.expected === 'silent', c.variant);
    }
  }
  rows.push({ ...delivery, sourceRevision: 'v2', at: 600, deliveryId: 'd3' });
  assert.equal(context([answered], 'a', 1).matching.deliveryId, 'd3');
  assert.equal(context([answered], 'a', 1).matching.resolution.sourceRevision, 'v1');
  assert.equal(delivered.safeParse({ ...delivery, body: 'extra' }).success, false);
  assert.equal(delivered.safeParse({ ...delivery, fact: 'x'.repeat(4096) }).success, false);
  assert.equal(delivered.safeParse({ ...delivery, status: 'held' }).success, false);
});

test('delivery replays do not consume the caller’s window; tied timestamps sort the same across restarts', () => {
  const records = Array.from({ length: 24 }, (_, i) => ({ ...delivery, deliveryId: `d-${i}`, matterId: `order-${i}` }));
  const read = (rows, count) => recommendationContext(owner, 'b1', rows, [], count).recent;
  for (const count of [8, 12, 20, 24]) {
    const expected = read(records, count);
    assert.equal(expected.length, count);
    assert.deepEqual(read(roundTrip([...records, ...records]).reverse(), count), expected);
  }
});

test('5: duplicate evidence and concurrent snooze share one row and job; closing and stopping are terminal', () => {
  const create = preflight(owner, track, 0);
  const saved = roundTrip(applied(create, matter.matterId));
  assert.equal(preflight(owner, track, 1, saved).result.targetId, 'a');
  const copy = { ...matter, sourceId: 'copy', sourceRevision: 'v2', title: 'Duplicate receipt' };
  assert.equal(matterKey(copy), matterKey(matter));
  assert.equal(watches.safeParse([matter, { ...second, eventKey: matter.eventKey }]).success, false);
  assert.equal(preflight(owner, { ...track, idempotencyKey: 'other', sourceId: 'copy' }, 1).result.status, 'conflict');
  const snooze = request('snooze', { matterId: 'a', nextCheckAt: 800 });
  const asleep = roundTrip(editMatter(matter, snooze, owner));
  assert.equal(asleep.state, 'snoozed');
  assert.throws(() => editMatter(asleep, request('handle', { matterId: 'a' }), owner), /revision/i);
  assert.throws(() => editMatter(second, snooze, owner));
  assert.throws(() => editMatter(matter, snooze, member));
  assert.deepEqual(due([asleep], 799), []);
  assert.deepEqual(due([asleep], 800).map(m => m.job.jobId), ['j1']);
  const closed = afterCheck(asleep, { kind: 'resolved', sourceRevision: 'v2', nextCheckAt: null }, asleep);
  const stopped = editMatter(matter, request('stop', { matterId: 'a' }), owner);
  assert.throws(() => afterCheck(matter, { kind: 'verified', sourceRevision: 'v2', nextCheckAt: 900 }, stopped), /revision/i);
  assert.throws(() => afterCheck(matter, { kind: 'partial', nextCheckAt: 900 }, second), /job/i);
  assert.equal(closed.state, 'handled');
  assert.equal(stopped.state, 'stopped');
  for (const row of [closed, stopped]) {
    assert.equal(row.job.nextCheckAt, null);
    assert.deepEqual(due([row], 1000), []);
    assert.deepEqual(followingRows([row], owner), []);
    assert.throws(() => editMatter(row, { ...snooze, expectedRevision: row.revision }, owner), /terminal/i);
    assert.throws(() => afterCheck(row, { kind: 'verified', sourceRevision: 'v3', nextCheckAt: 900 }, row), /terminal/i);
  }
  assert.equal(privateMatter.safeParse({ ...stopped, job: matter.job }).success, false);
  assert.equal(privateMatter.safeParse({ ...matter, job: closed.job }).success, false);
});

test('6: partial result stays pending; reuse only a verified read, never repeat an uncertain write', () => {
  const partial = afterCheck(matter, { kind: 'partial', nextCheckAt: 600 }, matter);
  assert.equal(partial.checkPending, true);
  assert.equal(partial.sourceRevision, 'v1');
  assert.equal(partial.resolution, null);
  assert.equal(followingRows([partial], owner)[0].checkPending, true);
  assert.deepEqual(due([partial, second], 500), [second]);
  assert.throws(() => afterCheck(matter, { kind: 'partial', sourceRevision: 'v2', nextCheckAt: null }, matter));
  const recovery = { ...change, kind: 'recovery', target: 'strategy',
    strategy: { operation: 'read', verified: true, ref: 'read-status' } };
  assert.deepEqual(recoveryFor(owner, scope, roundTrip(recovery)), recovery.strategy);
  for (const strategy of [{ operation: 'write', verified: true }, { operation: 'read', verified: false }]) {
    assert.equal(recoveryFor(owner, scope, { ...recovery, strategy: { ...recovery.strategy, ...strategy } }), null);
  }
  assert.equal(recoveryFor(member, scope, recovery), null);
  assert.equal(recoveryFor(owner, { ...scope, botId: 'b2' }, recovery), null);
  assert.equal(recoveryFor(owner, { ...scope, hostId: 'h2' }, recovery), null);
});

test('rollback removes the capability, not private state or replay receipts; unsupported data is not migrated as legacy', () => {
  const saved = { policy: off, matters: [matter], history: [change], ledger: [applied(preflight(owner, track, 0), 'a')] };
  const rolledBack = { ...owner, capabilities: [] };
  const restored = roundTrip(saved);
  assert.equal(preflight(rolledBack, track, 1, restored.ledger[0]).result.status, 'unsupported');
  assert.deepEqual(followingRows(restored.matters, rolledBack), []);
  assert.equal(policyRecord.safeParse({ ...off, version: 2 }).success, false);
  assert.deepEqual(policyRecord.parse(restored.policy), off);
  assert.deepEqual(legacyProjection(restored.policy, scope), { selfImprovement: false, learning: { on: true, report: false } });
  assert.deepEqual(learningReceipt.parse(restored.history[0]), change);
  assert.deepEqual(due(restored.matters, 500), [matter]);
  assert.deepEqual(linkPart.parse({ ...part, policy: off, following: followingRows(restored.matters, owner) }).following, part.following);
  assert.equal(preflight(owner, track, 1, restored.ledger[0]).result.targetId, 'a');
  assert.deepEqual(saved, restored);
});
