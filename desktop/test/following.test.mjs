// Goals > Following up on the host: synthetic rows only.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readResult, mutationResult } from '../desktop/improvement/contract.mjs';
import { due } from '../desktop/improvement/follow-up.mjs';
import { Following, followingPart, sourceParts } from '../desktop/improvement/following.mjs';

const bots = [{ id: 'b1' }, { id: 'b2' }, { id: 'm-bot', createdBy: 'member-alice' }];
function host(dir, start = 100) {
  let t = start, n = 0, saves = 0;
  const ws = { dir, state: { bots }, save: () => saves++ };
  const f = new Following(ws, { enabled: true, now: () => t, newId: () => `id${++n}` });
  return { f, ws, tick: (ms = 1) => (t += ms), saves: () => saves };
}
const tmp = () => mkdtempSync(join(tmpdir(), 'following-'));
const track = (f, fields = {}) => ({
  version: 1, hostId: f.state.hostId, idempotencyKey: 'k-track', expectedRevision: 0, type: 'track',
  botId: 'b1', sourceId: 'chat:c1:msg1', title: 'Refund for order A', next: 'Check the card statement', nextCheckAt: 1_000, ...fields,
});
const edit = (f, type, matterId, expectedRevision, fields = {}) => ({
  version: 1, hostId: f.state.hostId, idempotencyKey: `k-${type}-${expectedRevision}`, expectedRevision, type, matterId, ...fields,
});

test('Track this creates one private row; repeats, replays and duplicate receipts reuse it', () => {
  const dir = tmp();
  try {
    const { f } = host(dir);
    const first = f.mutate(track(f));
    assert.equal(mutationResult.safeParse(first).success, true);
    assert.equal(first.status, 'applied');
    assert.equal(first.revision, 1);
    // The exact retry returns the original acknowledgement.
    assert.deepEqual(f.mutate(track(f)), first);
    // A second Track this on the same message (another key, another device) is the same row.
    const again = f.mutate(track(f, { idempotencyKey: 'k-phone', title: 'Refund A' }));
    assert.equal(again.targetId, first.targetId);
    // Reusing a key for a different intent is refused, never applied.
    assert.equal(f.mutate(track(f, { sourceId: 'chat:c1:msg2' })).reason, 'key-reuse');
    const part = f.part();
    assert.equal(followingPart.safeParse(part).success, true);
    assert.equal(part.following.length, 1);
    assert.deepEqual(Object.keys(part.following[0]).sort(),
      ['botId', 'checkPending', 'matterId', 'next', 'nextCheckAt', 'projectionId', 'revision', 'state', 'title']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an agent commitment adds one row per underlying event; nothing else creates a row', () => {
  const { f } = host(null);
  const chat = { id: 'c9' };
  const one = f.commit({ id: 'b1' }, chat, { title: 'Follow up until the refund arrives', next: 'Check for the refund', nextCheckAt: 900, eventKey: 'refund:order-a' });
  const dup = f.commit({ id: 'b1' }, chat, { title: 'Refund receipt (copy)', next: 'Check for the refund', nextCheckAt: 950, eventKey: 'refund:order-a' });
  assert.equal(dup.targetId, one.targetId);
  const other = f.commit({ id: 'b2' }, chat, { title: 'Return label', next: 'Check the return', nextCheckAt: 900, eventKey: 'return:order-b' });
  assert.notEqual(other.targetId, one.targetId);
  for (const origin of ['observation', 'dismissal', 'experiment']) {
    assert.equal(f.mutate(track(f, { idempotencyKey: 'k-' + origin, sourceId: 'mail:x:' + origin }), { origin }).status, 'forbidden');
  }
  assert.throws(() => f.commit({ id: 'm-bot' }, chat, { title: 'x', next: 'y', nextCheckAt: 900 }), /owner/);
  assert.equal(f.part().following.length, 2);
  assert.deepEqual(f.read({ version: 1, hostId: f.state.hostId, type: 'matter', matterId: one.targetId }).events.map(e => e.kind), ['committed']);
});

test('handled and stopped rows leave the active list, survive restart and replay, and a stopped watch stays stopped', () => {
  const dir = tmp();
  try {
    const a = host(dir);
    const { targetId: refund } = a.f.mutate(track(a.f));
    const { targetId: other } = a.f.mutate(track(a.f, { idempotencyKey: 'k2', sourceId: 'chat:c1:msg2', title: 'Repair quote' }));
    const handled = a.f.mutate(edit(a.f, 'handle', refund, 1));
    assert.equal(handled.status, 'applied');
    const stopped = a.f.mutate(edit(a.f, 'stop', other, 1));
    assert.deepEqual(a.f.part().following, []);
    assert.deepEqual(due(a.f.state.matters, 10_000), []);

    // Restart: a phone that was offline replays both exact commands.
    const b = host(dir, 500);
    assert.equal(b.f.state.hostId, a.f.state.hostId);
    assert.deepEqual(b.f.mutate(edit(b.f, 'handle', refund, 1)), handled);
    assert.deepEqual(b.f.mutate(edit(b.f, 'stop', other, 1)), stopped);
    assert.deepEqual(b.f.mutate(track(b.f)).targetId, refund);
    assert.deepEqual(b.f.part().following, []);
    // A late edit of a finished row is a conflict, not a revival.
    assert.equal(b.f.mutate(edit(b.f, 'snooze', other, 2, { nextCheckAt: 2_000 })).reason, 'terminal');
    // An agent's duplicate commitment never restarts a stopped watch.
    const agent = b.f.mutate({ ...track(b.f, { idempotencyKey: 'k-agent', sourceId: 'chat:c1:msg2' }) }, { origin: 'commitment' });
    assert.equal(agent.reason, 'terminal');
    // The person's own Track this reopens the same identity: still one row and one check.
    const reopened = b.f.mutate(track(b.f, { idempotencyKey: 'k-again', sourceId: 'chat:c1:msg2', nextCheckAt: 3_000 }));
    assert.equal(reopened.targetId, other);
    assert.equal(b.f.state.matters.length, 2);
    assert.deepEqual(b.f.part().following.map(r => r.matterId), [other]);
    const detail = b.f.read({ version: 1, hostId: b.f.state.hostId, type: 'matter', matterId: other });
    assert.equal(readResult.safeParse(detail).success, true);
    assert.deepEqual(detail.events.map(e => e.kind), ['tracked', 'stopped', 'reopened']);
    assert.equal(detail.sourceId, 'chat:c1:msg2');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('concurrent desktop and phone edits: one applies, the other refreshes; no duplicate check', () => {
  const { f } = host(null);
  const { targetId } = f.mutate(track(f));
  const desk = f.mutate({ ...edit(f, 'snooze', targetId, 1, { nextCheckAt: 5_000 }), idempotencyKey: 'desk' });
  const phone = f.mutate({ ...edit(f, 'handle', targetId, 1), idempotencyKey: 'phone' });
  assert.equal(desk.status, 'applied');
  assert.deepEqual(phone, { version: 1, status: 'conflict', reason: 'revision', currentRevision: 2 });
  const [row] = f.part().following;
  assert.equal(row.state, 'snoozed');
  assert.equal(row.nextCheckAt, 5_000);
  assert.equal(due(f.state.matters, 5_000).length, 1);
});

test('goal link and promotion keep the one watch; the goal gets no back-reference or evidence', () => {
  const { f } = host(null);
  const { targetId } = f.mutate(track(f));
  const goal = { id: 'g1', kind: 'goal', title: 'Get refunds back', shared: true };
  const before = JSON.stringify(goal);
  assert.equal(f.mutate(edit(f, 'linkGoal', targetId, 1, { goalId: 'g1' })).status, 'not-found');
  const linked = f.mutate(edit(f, 'linkGoal', targetId, 1, { goalId: 'g1' }), { authorizedGoalIds: ['g1'] });
  assert.equal(linked.status, 'applied');
  assert.equal(JSON.stringify(goal), before);
  const m = f.state.matters[0];
  assert.equal(m.job.jobId, 'job-' + targetId);
  assert.equal(m.projection.visibility, 'private');
  assert.equal(f.part().following[0].goalId, 'g1');
  assert.equal(due(f.state.matters, 1_000).length, 1);
  const unlinked = f.mutate(edit(f, 'linkGoal', targetId, 2, { goalId: null }));
  assert.equal(unlinked.status, 'applied');
  assert.equal(f.part().following[0].goalId, undefined);
});

test('owner scope: a member\'s bot, another host or the feature off gets nothing', () => {
  const { f } = host(null);
  assert.equal(f.mutate(track(f, { botId: 'm-bot' })).status, 'forbidden');
  assert.equal(f.mutate(track(f, { hostId: 'elsewhere' })).status, 'wrong-host');
  const { targetId } = f.mutate(track(f));
  assert.equal(f.mutate(edit(f, 'reassign', targetId, 1, { botId: 'm-bot' })).status, 'forbidden');
  assert.equal(f.read({ version: 1, hostId: f.state.hostId, type: 'history', botId: 'b1' }).status, 'unsupported');
  const off = new Following({ state: { bots } }, { enabled: false, file: null });
  assert.equal(off.part(), undefined);
  assert.equal(off.mutate(track(off)).status, 'unsupported');
});

test('a damaged store is left alone and refused', () => {
  const dir = tmp();
  try {
    const { f } = host(dir);
    f.mutate(track(f));
    const file = join(dir, 'following.json');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    saved.matters.push({ ...saved.matters[0] });
    writeFileSync(file, JSON.stringify(saved));
    assert.throws(() => host(dir), /could not be read/);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).matters.length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('source references open their chat', () => {
  assert.deepEqual(sourceParts('chat:c1:msg1'), { kind: 'chat', chatId: 'c1', messageId: 'msg1' });
  assert.deepEqual(sourceParts('chat:c1'), { kind: 'chat', chatId: 'c1' });
});
