import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { writeAtomic } from '../desktop/atomic-write.mjs';
import { writeProfile } from '../desktop/bot-profile-files.mjs';
import { Proactive } from '../desktop/proactive.mjs';
import { PROACTIVE_SHAPE } from '../desktop/proactive-settings.mjs';
import { tickChatSchedules } from '../desktop/schedules.mjs';
import { deliveryKey, editMatter, followingRows, resolveDelivery, watches } from '../desktop/improvement/follow-up.mjs';
import { FollowUpJobs } from '../desktop/improvement/follow-up-jobs.mjs';
import { delivery, local, matter, member, owner, resolution } from './fixtures/improvement-v1.mjs';

const other = { ...matter, matterId: 'b', sourceId: 's2', eventKey: 'refund-b', title: 'Refund B',
  job: { jobId: 'j2', nextCheckAt: 500 }, projection: { projectionId: 'p2', visibility: 'private' } };
const alert = { fact: 'Credit approved', action: 'Check balance', reAlertWhen: 'Credit posted' };
const verified = (nextCheckAt, sourceRevision = 'v2', notice = alert) => ({
  observation: { kind: 'verified', sourceRevision, nextCheckAt }, ...(notice && { alert: notice }),
});
const closed = { observation: { kind: 'resolved', sourceRevision: 'posted', nextCheckAt: null }, alert };

// A synthetic single-writer host. Only the transaction can publish a private row.
// Restart recreates the adapter and scheduler from bytes, not a retained JS object.
function fixture(t, matters = [matter]) {
  const dir = mkdtempSync(join(tmpdir(), 'follow-up-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'private.json');
  const save = state => writeAtomic(file, JSON.stringify(state));
  const disk = () => JSON.parse(readFileSync(file, 'utf8'));
  save({ version: 1, hostId: 'h1', matters: watches.parse(matters), deliveries: [], inbox: [],
    sources: matters.map(({ sourceId, matterId, sourceRevision }) => ({ sourceId, matterId, sourceRevision, at: 1 })),
    goals: [{ id: 'g1', shared: true }] });
  const h = { file, disk, ctx: local, now: 500, calls: [], signals: [], attempts: [], silences: [], writes: 0,
    check: () => verified(900), silence: () => null, reminder: () => null };
  const ws = { dir, state: { chats: [], proactive: { shape: PROACTIVE_SHAPE }, bots: [{ id: 'b1' }, { id: 'b2' }],
    settings: { selfImprovement: false, proactive: { enabled: false, bots: {} } } }, active: new Map(), proactive: {
    wake() { assert.fail('explicit commitments must not use the unsolicited suggestion gate'); },
    silence(botId, candidate) { h.silences.push({ botId, candidate }); return h.silence(botId, candidate); },
  } };
  h.ws = ws;
  h.restart = () => {
    let state = disk();
    h.store = {
      snapshot: () => state,
      transact(change) {
        const draft = structuredClone(state);
        const changed = change(draft, row => {
          h.attempts.push(row.deliveryId);
          if (h.reject) return false;
          const runId = h.runId ?? row.deliveryId;
          draft.inbox.push({ ...row, deliveryId: runId });
          return runId;
        });
        if (!changed) return false;
        if (h.failWrite) throw new Error('private disk detail');
        save(draft);
        state = draft;
        h.writes++;
        return true;
      },
    };
    ws.followUpJobs = new FollowUpJobs({ hostId: 'h1', store: h.store, context: () => h.ctx, now: () => h.now,
      check: (input, signal) => { h.calls.push(input); h.signals.push(signal); return h.check(input); },
      reminderFor: m => h.reminder(m) });
  };
  h.restart();
  h.tick = (at = h.now) => { h.now = at; return tickChatSchedules(ws, at); };
  h.row = (id = 'a') => disk().matters.find(m => m.matterId === id);
  h.history = (ctx = local, botId = 'b1') => ws.followUpJobs.deliveries(ctx, botId);
  h.edit = (type, fields = {}) => h.store.transact(draft => {
    const m = draft.matters[0];
    draft.matters[0] = editMatter(m, { type, version: 1, hostId: 'h1', expectedRevision: m.revision,
      idempotencyKey: `edit-${m.revision}`, matterId: m.matterId, ...fields }, owner);
    return true;
  });
  return h;
}

test('the existing schedule tick runs two independent private jobs with learning and suggestions off', async t => {
  const h = fixture(t, [matter, other]);
  h.edit('reassign', { botId: 'b2' });
  h.restart();
  const hold = Promise.withResolvers();
  h.check = m => m.matterId === 'a' ? hold.promise : verified(1000, 'v1', null);
  const before = h.writes;
  for (let n = 1; n < 500; n += 5) await h.tick(n);
  assert.equal(h.calls.length, 0);
  assert.equal(h.writes, before);
  const first = h.tick(500);
  await h.tick(501);
  assert.deepEqual(h.calls.map(c => [c.matterId, c.botId, c.jobId]), [['a', 'b2', 'j1'], ['b', 'b1', 'j2']]);
  assert.equal(h.row('b').job.nextCheckAt, 1000, 'one slow source does not block another');
  assert.equal(h.row().revision, 2);
  hold.resolve(verified(900));
  await first;
  assert.deepEqual(h.row().job, { jobId: 'j1', nextCheckAt: 900 });
  assert.deepEqual(h.disk().goals, [{ id: 'g1', shared: true }]);
  assert.deepEqual(h.ws.state.chats, [], 'no chat schedules or goal copies of private evidence');
  assert.equal(h.disk().inbox.length, 1);
  assert.equal(h.disk().inbox[0].botId, 'b2');
  assert.deepEqual(h.row().lastDeliveryOrigin, { botId: 'b2', deliveryId: h.row().lastDeliveryId });
  if (process.platform !== 'win32') assert.equal(statSync(h.file).mode & 0o077, 0);
  h.restart();
  await h.tick(899);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.history(local, 'b2'), h.disk().inbox);
  assert.deepEqual(h.history(), []);
  for (const ctx of [member, { ...local, privateContext: false }, { ...local, hostId: 'h2' }, { ...local, ownerBotIds: [] }]) {
    assert.deepEqual(h.history(ctx, 'b2'), []);
    h.ctx = ctx;
    await h.tick(1000);
    assert.deepEqual(followingRows(h.disk().matters, ctx), []);
  }
  assert.equal(h.calls.length, 2);
});

test('reassigning a stalled check frees the slot for the new owner bot and fences the old completion', async t => {
  const h = fixture(t);
  const hold = Promise.withResolvers();
  h.check = m => m.botId === 'b1' ? hold.promise : verified(900);
  const stale = h.tick();
  h.edit('reassign', { botId: 'b2' });
  await h.tick(501);
  assert.equal(h.calls.length, 2);
  assert.equal(h.signals[0].aborted, true);
  assert.equal(h.history(local, 'b2').length, 1);
  const saved = h.disk();
  hold.resolve(closed);
  await stale;
  assert.deepEqual(h.disk(), saved);
});

test('exact retries survive restart and reassignment; only the host can authorize an agreed occurrence', async t => {
  const h = fixture(t);
  await h.tick();
  const [first] = h.history();
  h.edit('reassign', { botId: 'b2' });
  h.restart();
  h.check = () => verified(h.now + 100, 'v2', { ...alert, fact: 'Different words' });
  await h.tick(900);
  assert.equal(h.attempts.length, 1);
  assert.equal(h.row().lastDeliveryId, first.deliveryId);
  assert.equal(h.row().lastDeliveryOrigin.botId, 'b1');
  assert.deepEqual(h.history(local, 'b2'), []);
  const repeat = { hostId: 'h1', person: 'owner', matterId: 'a', jobId: 'j1', reminderId: 'due-1', at: 1100 };
  h.reminder = () => repeat;
  await h.tick(1000);
  assert.equal(h.attempts.length, 1, 'early');
  await h.tick(1100);
  h.restart();
  await h.tick(1200);
  assert.equal(h.attempts.length, 2);
  assert.equal(h.calls.find(c => c.reminderId)?.reminderId, 'due-1');
  assert.equal(h.history(local, 'b2')[0].reminderId, 'due-1');
  assert.notEqual(deliveryKey(first), deliveryKey(h.history(local, 'b2')[0]));
  h.reminder = () => ({ ...repeat, matterId: 'b', reminderId: 'other' });
  await h.tick(1300);
  assert.equal(h.attempts.length, 2, 'an unrelated agreement does not permit a repeat');
  h.reminder = () => repeat;
  h.check = () => verified(1500, 'v3');
  await h.tick(1400);
  assert.equal(h.attempts.length, 3, 'a new source revision is not an exact retry');
  assert.equal(h.history(local, 'b2')[0].reminderId, undefined, 'the agreed occurrence was already delivered');
  assert.equal(h.row().lastDeliveryOrigin.botId, 'b2');
});

test('a withdrawn reminder cannot race its delivery and receipt', async t => {
  const h = fixture(t);
  h.reminder = () => ({ hostId: 'h1', person: 'owner', matterId: 'a', jobId: 'j1', reminderId: 'due', at: 500 });
  h.silence = () => { h.reminder = () => null; return null; };
  await h.tick();
  assert.deepEqual(h.row(), matter);
  assert.deepEqual(h.attempts, []);
});

test('retrying the first agreed alert cannot turn it into a second ordinary alert', async t => {
  const h = fixture(t);
  h.reminder = () => ({ hostId: 'h1', person: 'owner', matterId: 'a', jobId: 'j1', reminderId: 'first', at: 500 });
  await h.tick();
  h.restart();
  h.check = () => verified(1200);
  await h.tick(900);
  assert.equal(h.attempts.length, 1);
  assert.equal(h.history()[0].reminderId, 'first');
  assert.equal(h.row().job.nextCheckAt, 1200);
});

for (const reassign of [false, true]) {
  test(`a consumed first reminder covers ordinary retries after restart${reassign ? ' and reassignment' : ''}`, async t => {
    const h = fixture(t);
    const first = { hostId: 'h1', person: 'owner', matterId: 'a', jobId: 'j1', reminderId: 'first', at: 500 };
    h.runId = 'first-run';
    h.reminder = () => first;
    await h.tick(500);
    const [original] = h.history();
    assert.equal(original.reminderId, 'first');
    h.reminder = () => null;
    h.runId = undefined;
    if (reassign) h.edit('reassign', { botId: 'b2' });
    h.restart();
    h.check = () => verified(h.now + 100);
    await h.tick(900);
    assert.equal(h.attempts.length, 1);
    assert.deepEqual(h.disk().deliveries, [original]);
    assert.deepEqual(h.row().lastDeliveryOrigin, { botId: 'b1', deliveryId: 'first-run' });
    assert.equal(h.row().job.nextCheckAt, 1000);
    h.reminder = () => ({ ...first, reminderId: 'second', at: 1000 });
    await h.tick(1000);
    h.reminder = () => null;
    h.restart();
    await h.tick(1100);
    h.check = () => verified(1300, 'v3');
    await h.tick(1200);
    assert.deepEqual(h.disk().inbox.map(d => [d.sourceRevision, d.reminderId]),
      [['v2', 'first'], ['v2', 'second'], ['v3', undefined]]);
    assert.equal(h.attempts.length, 3);
    assert.equal(h.row().lastDeliveryOrigin.botId, reassign ? 'b2' : 'b1');
  });
}

test('member and unpaired device contexts cannot even load the private snapshot', async t => {
  const h = fixture(t);
  const snapshot = t.mock.method(h.store, 'snapshot');
  for (const ctx of [member, { ...owner, synced: false }, { ...owner, capabilities: [] }, { ...owner, privateContext: false }]) {
    h.ctx = ctx;
    assert.deepEqual(h.history(ctx), []);
    await h.tick();
  }
  assert.equal(snapshot.mock.calls.length, 0);
  assert.equal(h.calls.length, 0);
});

test('the real silence rules still apply with the Proactive master off, without waking an unsolicited review', async t => {
  const h = fixture(t, [matter, other]);
  const { ws } = h;
  ws.bot = id => ws.state.bots.find(bot => bot.id === id);
  ws.proactive = new Proactive(ws);
  assert.equal(ws.proactive.master, false);
  const file = 'PROACTIVE_PREFERENCES.md';
  writeProfile(ws, 'b1', { file, text: '## Never tell me about\n- Refund A' });
  let reviews = 0;
  ws.proactive.askSilence = async () => { reviews++; return 'no'; };
  const baseline = structuredClone(ws.state.proactive);
  await h.tick();
  assert.equal(h.calls.length, 2);
  assert.equal(reviews, 1, 'only the nonmatching title needs the existing exclusion check');
  assert.deepEqual(h.history().map(d => d.matterId), ['b']);
  assert.deepEqual(ws.state.proactive, baseline);
  h.check = () => verified(1200, 'v3');
  ws.proactive.askSilence = async () => {
    writeProfile(ws, 'b1', { file, text: '## Never tell me about\n- Credit approved' });
    return 'no'; // This answer only applied to the previous rules.
  };
  await h.tick(900);
  assert.equal(h.attempts.length, 1, 'changing the rule mid-review invalidates an earlier pass');
  await h.tick(901);
  assert.equal(h.attempts.length, 1);
  assert.equal(ws.state.settings.selfImprovement, false);
  assert.equal(ws.proactive.master, false);
});

test('the hard silence check covers repeats, fails closed and never records held candidates as delivered', async t => {
  const h = fixture(t);
  h.reminder = () => ({ hostId: 'h1', person: 'owner', matterId: 'a', jobId: 'j1', reminderId: 'due-1', at: 500 });
  for (const block of [() => ({ stage: 'term' }), () => ({ stage: 'model' }), () => ({ stage: 'error' }),
    () => undefined, () => { throw new Error('private rule'); }]) {
    h.silence = block;
    h.check = () => verified(h.now + 100);
    await h.tick(h.row().job.nextCheckAt);
    assert.deepEqual(h.history(), []);
    assert.deepEqual(h.attempts, []);
    assert.equal(h.row().lastDeliveryId, null);
    assert.equal(JSON.stringify(h.disk()).includes(alert.fact), false);
  }
  assert.deepEqual(h.silences[0], { botId: 'b1', candidate: {
    title: matter.title, why: alert.fact, next: alert.action, rationale: alert.reAlertWhen,
  } });
  assert.equal(h.silences.length, 5);
  delete h.ws.proactive;
  await h.tick(h.row().job.nextCheckAt);
  assert.deepEqual(h.attempts, []);
});

test('thrown, partial and malformed source results stay pending without losing evidence or spinning', async t => {
  const h = fixture(t);
  for (const read of [() => { throw new Error('private source error'); },
    () => ({ observation: { kind: 'partial', nextCheckAt: h.now + 60000 }, alert }),
    () => ({ observation: { kind: 'resolved', nextCheckAt: null } }), () => verified(h.now),
    () => verified(h.now + 1, 'v1', { ...alert, reminderId: 'forged', person: 'member' })]) {
    h.check = read;
    await h.tick(h.row().job.nextCheckAt);
    h.restart();
    const m = h.row();
    assert.equal(m.state, 'pending');
    assert.equal(m.checkPending, true);
    assert.ok(m.job.nextCheckAt > h.now);
    assert.equal(m.sourceRevision, 'v1');
    assert.equal(m.lastDeliveryId, null);
    assert.equal(followingRows([m], owner)[0].checkPending, true);
    assert.equal(JSON.stringify(h.disk()).includes('private source error'), false);
    const calls = h.calls.length;
    await h.tick();
    assert.equal(h.calls.length, calls);
  }
  h.check = () => closed;
  await h.tick(h.row().job.nextCheckAt);
  h.restart();
  await h.tick(h.now + 60000);
  assert.equal(h.row().state, 'handled');
  assert.equal(h.row().job.nextCheckAt, null);
  assert.equal(h.row().checkPending, false);
  assert.deepEqual(followingRows([h.row()], owner), []);
  assert.equal(h.attempts.length, 1);
});

for (const type of ['snooze', 'reassign', 'stop', 'handle']) {
  test(`a concurrent ${type} beats a late verified closure, even after restart`, async t => {
    const h = fixture(t);
    const hold = Promise.withResolvers();
    h.check = () => hold.promise;
    const running = h.tick();
    assert.equal(h.calls.length, 1);
    h.edit(type, type === 'snooze' ? { nextCheckAt: 800 } : type === 'reassign' ? { botId: 'b2' } : {});
    const edited = h.row();
    hold.resolve(closed);
    await running;
    assert.deepEqual(h.row(), edited);
    assert.equal(h.silences.length, 0);
    h.restart();
    h.check = () => closed;
    await h.tick(799);
    assert.equal(h.calls.length, type === 'reassign' ? 2 : 1);
    await h.tick(800);
    await h.tick(10000);
    assert.equal(h.row().state, type === 'stop' ? 'stopped' : 'handled');
    assert.equal(h.attempts.length, ['stop', 'handle'].includes(type) ? 0 : 1);
  });
}

test('an intervening reply wins during silence review and is not disclosed to the next bot', async t => {
  const h = fixture(t);
  await h.tick();
  const [sent] = h.history();
  const hold = Promise.withResolvers();
  const reviewing = Promise.withResolvers();
  h.silence = () => { reviewing.resolve(); return hold.promise; };
  h.check = () => closed;
  const work = h.tick(900);
  await reviewing.promise;
  h.store.transact(draft => {
    draft.matters[0] = resolveDelivery(draft.matters[0], sent, { ...resolution, at: 901,
      deliveryId: sent.deliveryId, sourceRevision: sent.sourceRevision }, { ...local, expectedRevision: 2 });
    return true;
  });
  hold.resolve(null);
  await work;
  assert.equal(h.history().length, 1);
  assert.equal(h.row().resolution.summary, resolution.summary);
  h.edit('reassign', { botId: 'b2' });
  h.restart();
  await h.tick(902);
  assert.equal(h.calls.at(-1).botId, 'b2');
  assert.equal(JSON.stringify(h.calls.at(-1)).includes(resolution.summary), false);
  assert.equal(h.row().lastDeliveryOrigin.botId, 'b2');
});

test('a lost grant, shutdown or rollback invalidates in-flight work without consuming a due slot', async t => {
  for (const disable of [h => { h.ctx = member; }, h => { h.ws.closing = true; }, h => { delete h.ws.followUpJobs; }]) {
    const h = fixture(t);
    h.silence = () => { disable(h); return null; };
    await h.tick();
    await h.tick();
    assert.deepEqual(h.row(), matter);
    assert.equal(h.writes, 0);
    assert.equal(h.calls.length, 1);
    h.ctx = local;
    h.ws.closing = false;
    h.silence = () => null;
    h.restart();
    await h.tick();
    assert.equal(h.history().length, 1);
    assert.equal(h.calls[0].checkId, h.calls[1].checkId);
  }
});

test('a refused private post or failed flush consumes neither the slot nor the delivery key', async t => {
  const h = fixture(t);
  const errors = t.mock.method(console, 'error', () => {});
  h.reject = true;
  await h.tick();
  assert.deepEqual(h.row(), matter);
  h.reject = false;
  h.failWrite = true;
  await h.tick();
  h.restart();
  assert.deepEqual(h.row(), matter);
  assert.deepEqual(h.history(), []);
  assert.deepEqual(h.disk().inbox, []);
  h.failWrite = false;
  await h.tick();
  h.restart();
  await h.tick();
  assert.equal(h.attempts.length, 3);
  assert.equal(new Set(h.attempts).size, 1);
  assert.equal(new Set(h.calls.map(c => c.checkId)).size, 1);
  assert.deepEqual(h.disk().inbox, h.history());
  assert.equal(h.history().length, 1);
  assert.deepEqual(errors.mock.calls.map(c => c.arguments), [['Private follow-up schedule could not be saved or read.']]);
});

test('a newer ledger is never replaced or treated as an empty delivery history', async t => {
  const h = fixture(t);
  const errors = t.mock.method(console, 'error', () => {});
  h.store.transact(draft => { draft.version = 2; return true; });
  const saved = h.disk();
  h.restart();
  assert.deepEqual(h.history(member), []);
  await h.tick();
  assert.equal(errors.mock.calls.length, 1);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.disk(), saved);
});

test('a retry cannot drop another job’s commit or mix history across identical source revisions', async t => {
  const h = fixture(t, [matter, other]);
  await Promise.all([h.tick(500), h.tick(500), h.tick(501)]);
  assert.equal(h.calls.length, 2);
  assert.equal(new Set(h.calls.map(c => c.checkId)).size, 2);
  assert.equal(new Set(h.attempts).size, 2);
  assert.deepEqual(h.history().map(d => d.matterId).sort(), ['a', 'b']);
  const old = h.disk();
  h.history()[0].fact = 'mutated';
  assert.deepEqual(h.history(), old.deliveries);
  h.restart();
  h.check = () => verified(1200);
  await h.tick(900);
  assert.deepEqual(h.history(), old.deliveries);
  assert.equal(h.attempts.length, 2);
  assert.deepEqual(h.disk().matters.map(m => m.job.nextCheckAt), [1200, 1200]);
});

test('the shared private ledger suppresses a prior operational alert and binds a new post to its run', async t => {
  const prior = { ...matter, lastDeliveryId: delivery.deliveryId, resolution };
  const h = fixture(t, [prior]);
  h.store.transact(draft => { draft.deliveries.push(delivery); return true; });
  h.restart();
  h.check = () => verified(700, 'v1');
  await h.tick();
  assert.deepEqual(h.history(), [delivery]);
  assert.deepEqual(h.attempts, []);
  h.check = () => verified(900, 'v2');
  h.runId = 'private-run';
  await h.tick(700);
  h.restart();
  assert.equal(h.row().lastDeliveryId, h.runId);
  assert.equal(h.history()[0].deliveryId, h.runId);
  assert.deepEqual(h.row().resolutionJournal, [{ botId: 'b1', response: resolution }]);
  assert.deepEqual(h.disk().sources, [{ sourceId: 's1', matterId: 'a', sourceRevision: 'v2', at: 700 }]);
  h.check = () => closed;
  const saved = h.disk();
  await h.tick(900);
  assert.deepEqual(h.disk(), saved, 'reusing a run ID for a different alert rolls back the entire draft');
});

test('an independently refreshed source revision wins over an older in-flight result', async t => {
  const h = fixture(t);
  const hold = Promise.withResolvers();
  h.check = () => hold.promise;
  const pending = h.tick();
  h.store.transact(draft => { draft.sources[0].sourceRevision = 'other-receipt'; return true; });
  hold.resolve(closed);
  await pending;
  assert.equal(h.disk().sources[0].sourceRevision, 'other-receipt');
  assert.deepEqual(h.row(), matter);
  assert.deepEqual(h.attempts, []);
});

test('a source-only refresh replaces a stalled check while unchanged reads stay single-flight', async t => {
  const h = fixture(t);
  const old = Promise.withResolvers();
  const fresh = Promise.withResolvers();
  h.check = input => input.sourceRevision === 'v1' ? old.promise : fresh.promise;
  const stale = h.tick(500);
  await h.tick(501);
  assert.equal(h.calls.length, 1);
  h.store.transact(draft => { draft.sources[0].sourceRevision = 'v2'; return true; });
  assert.deepEqual(h.row(), matter, 'the matter revision has not changed');
  const replacement = h.tick(502);
  assert.equal(h.signals[0].aborted, true);
  assert.deepEqual(h.calls.map(c => c.sourceRevision), ['v1', 'v2']);
  await h.tick(503);
  assert.equal(h.calls.length, 2);
  assert.equal(h.signals[1].aborted, false);
  fresh.resolve(verified(900));
  await replacement;
  const saved = h.disk();
  assert.equal(saved.matters[0].job.nextCheckAt, 900);
  assert.equal(saved.deliveries.length, 1);
  assert.equal(saved.deliveries[0].sourceRevision, 'v2');
  const writes = h.writes;
  const next = Promise.withResolvers();
  h.check = () => next.promise;
  const following = h.tick(900);
  assert.equal(h.calls.length, 3);
  old.resolve(closed);
  await stale;
  assert.equal(h.writes, writes);
  assert.deepEqual(h.disk(), saved);
  const retry = h.tick(901);
  assert.equal(h.calls.length, 3, 'the stale completion must not release the next ticket');
  next.resolve(verified(1200));
  await Promise.all([following, retry]);
  assert.equal(h.row().job.nextCheckAt, 1200);
  assert.equal(h.attempts.length, 1);
});
