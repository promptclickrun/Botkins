import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultTeam, filterParts } from '../desktop/link/team.mjs';
import {
  IMPROVEMENT, command, query, linkPart, mutationResult, readResult, learningReceipt,
  access, preflight, applied, legacyEdit, matchesRead,
} from '../desktop/improvement/contract.mjs';
import { initialPolicy, effective, policyAfter, visibility, legacyProjection, setupDue } from '../desktop/improvement/policy.mjs';
import {
  owner, member, scope, setup, setupReceipt, policy, track, part, history, change, roundTrip,
} from './fixtures/improvement-v1.mjs';

const fresh = () => initialPolicy('h1', { kind: 'new' });
const edit = (type, fields, expectedRevision = 1) => ({
  version: 1, hostId: 'h1', type, expectedRevision, idempotencyKey: `edit-${type}`, ...fields,
});

test('golden v1 desktop and phone payloads round-trip without implicit grants', () => {
  assert.deepEqual(IMPROVEMENT, {
    version: 1, capability: 'continuous-improvement-v1', part: 'improvement',
    read: 'improvementRead', mutate: 'improvementMutate',
  });
  for (const [schema, value] of [
    [command, setup], [command, track], [query, history], [linkPart, part], [mutationResult, setupReceipt],
    [readResult, { version: 1, hostId: 'h1', type: 'history', entries: [change] }],
  ]) {
    assert.deepEqual(schema.parse(roundTrip(value)), value);
    for (const version of [undefined, 0, 2, '1']) assert.equal(schema.safeParse({ ...value, version }).success, false);
    assert.equal(schema.safeParse({ ...value, body: 'extra' }).success, false);
  }
  for (const invalid of [
    { ...setup, person: 'owner' }, { ...setup, answer: 'legacy' }, { ...setup, answer: 'new' },
    { ...setup, expectedRevision: -1 }, { ...setup, idempotencyKey: '' }, { ...setup, expectedRevision: 1.5 },
    { ...setup, expectedRevision: 2 ** 53 }, { ...track, nextCheckAt: null }, { ...track, visibility: 'shared' },
    edit('updates', { showUpdates: 1 }), edit('agent', { botId: 'b1', optedOut: true, hostOn: true }),
    edit('snooze', { matterId: 'a' }), edit('undo', { changeId: 'c1', value: 'replace' }),
  ]) assert.equal(command.safeParse(invalid).success, false, JSON.stringify(invalid));
  assert.equal(linkPart.safeParse({ ...part, policy: { ...policy, consent: 'no' } }).success, false);
  assert.equal(linkPart.safeParse({ ...part, following: [{ ...part.following[0], evidenceKey: 'e1' }] }).success, false);
  assert.equal(linkPart.safeParse({ ...part, following: [...part.following, ...part.following] }).success, false);
  assert.equal(learningReceipt.safeParse({ ...change, target: 'permissions' }).success, false);
});

test('fresh setup stays off through interruption; only the first owner bot can consume the choice', () => {
  const start = roundTrip(fresh());
  assert.deepEqual(start, { ...policy, consent: 'new', hostOn: false, revision: 0 });
  assert.equal(effective(start, scope).automatic, false);
  assert.equal(setupDue(start, owner, 'first-agent', 'b1'), true);
  assert.equal(setupDue(start, owner, 'pair', 'b1'), false);
  assert.equal(setupDue(start, owner, 'first-agent', 'b2'), false);
  assert.equal(setupDue(start, member, 'first-agent', 'b1'), false);
  assert.equal(legacyProjection(start, scope).selfImprovement, false);
  for (const answer of ['skipped', 'yes', 'no']) {
    const chosen = policyAfter(start, { ...setup, answer }, owner);
    assert.deepEqual(chosen, { ...policy, consent: answer, hostOn: answer === 'yes' });
    assert.equal(setupDue(chosen, owner, 'first-agent', 'b1'), false);
    for (const botId of ['b1', 'future']) assert.equal(effective(chosen, { ...scope, botId }).automatic, answer === 'yes');
    assert.throws(() => policyAfter(roundTrip(chosen), { ...setup, expectedRevision: 1 }, owner), /setup/i);
  }
  assert.throws(() => policyAfter(start, { ...setup, botId: 'b2' }, owner), /setup/i);
  assert.throws(() => policyAfter(start, setup, member), /owner/i);
  assert.throws(() => policyAfter(start, setup, { ...owner, firstBotId: undefined }), /setup/i);
  assert.equal(start.consent, 'new');
});

test('upgrade distinguishes missing legacy values from consent and ignores member agents and old reports', () => {
  for (const selfImprovement of [undefined, false, true]) {
    const old = initialPolicy('h1', { kind: 'upgrade', settings: { selfImprovement }, bots: [
      { id: 'b1', learning: { on: false } }, { id: 'b2', learning: { report: true } },
      { id: 'b3', createdBy: 'm1', learning: { on: false } },
    ] });
    assert.deepEqual(old, { ...policy, revision: 0, consent: 'legacy', hostOn: selfImprovement !== false, optedOut: ['b1'] });
    assert.equal(effective(old, scope).automatic, false);
    assert.equal(effective(old, { ...scope, botId: 'b2' }).automatic, selfImprovement !== false);
    assert.equal(setupDue(old, owner, 'first-agent', 'b1'), false);
    assert.equal(legacyProjection(old, scope).learning.on, false);
    assert.throws(() => policyAfter(old, setup, owner), /setup/i);
  }
  assert.throws(() => initialPolicy('h1', {}));
});

test('host off wins over opt-in, reports and future bots; per-bot opt-outs survive toggles', () => {
  const opted = policyAfter(policy, edit('agent', { botId: 'b1', optedOut: true }), owner);
  assert.equal(effective(opted, scope).automatic, false);
  assert.equal(effective(opted, { ...scope, botId: 'b2' }).automatic, true);
  const off = policyAfter(opted, edit('consent', { answer: 'no' }, 2), owner);
  const reports = policyAfter(off, edit('updates', { showUpdates: true }, 3), owner);
  assert.equal(reports.showUpdates, true);
  for (const botId of ['b1', 'b2', 'future']) assert.equal(effective(reports, { ...scope, botId }).automatic, false);
  const on = policyAfter(reports, edit('consent', { answer: 'yes' }, 4), owner);
  assert.equal(effective(on, scope).automatic, false);
  assert.equal(effective(on, { ...scope, botId: 'b2' }).automatic, true);
  const restored = policyAfter(on, edit('agent', { botId: 'b1', optedOut: false }, 5), owner);
  assert.equal(effective(restored, scope).automatic, true);
  assert.equal(legacyProjection(restored, scope).learning.on, true);
  assert.equal(legacyProjection(restored, { ...scope, person: 'm1' }).learning.on, false);
  assert.equal(effective(policy, { ...scope, person: 'm1' }).automatic, false);
  assert.equal(effective(policy, { ...scope, hostId: 'h2' }).automatic, false);
  assert.throws(() => policyAfter(policy, edit('agent', { botId: 'b3', optedOut: true }), owner), /owner/i);
  for (const kind of ['report', 'idea', 'repair', 'share-suggestion']) {
    assert.equal(visibility(policy, kind), 'history');
    assert.equal(visibility(on, kind), 'visible');
  }
  for (const kind of ['decision', 'reminder', 'failed-work']) assert.equal(visibility(policy, kind), 'visible');
});

test('mixed clients cannot infer support, downgrade consent or retarget an offline edit', () => {
  for (const device of ['desktop', 'phone']) assert.equal(access({ ...owner, device }, setup), 'ok');
  for (const device of ['gadget', 'browser']) assert.equal(access({ ...owner, device }, history), 'forbidden');
  for (const capabilities of [undefined, [], ['proactive-learning-v1'], ['continuous-improvement-v2']]) {
    assert.equal(access({ ...owner, capabilities }, setup), 'unsupported');
  }
  assert.equal(access({ ...owner, synced: false }, setup), 'unsynced');
  assert.equal(access({ ...owner, hostId: 'h2' }, setup), 'wrong-host');
  assert.equal(access(owner, { ...setup, version: 2 }), 'unsupported');
  assert.equal(access(owner, { ...setup, principal: owner.principal }), 'invalid');
  assert.equal(access(owner, { ...history, botId: 'b3' }), 'forbidden');
  assert.equal(access({ ...owner, ownerBotIds: undefined }, history), 'forbidden');
  assert.equal(access({ ...owner, capabilities: 'continuous-improvement-v1' }, history), 'unsupported');
  assert.equal(legacyEdit('setPreferences', { otherSetting: true }), 'unrelated');
  assert.equal(legacyEdit('setBotLearning', { maxChanges: 1 }), 'unrelated');
  for (const value of [true, false, null]) {
    assert.equal(legacyEdit('setPreferences', { selfImprovement: value }), 'upgrade-required');
    assert.equal(legacyEdit('setBotLearning', { on: value }), 'upgrade-required');
    assert.equal(legacyEdit('setBotLearning', { report: value }), 'upgrade-required');
  }
});

test('owner part is private even on a shared computer; caller scope is never a command field', () => {
  const team = defaultTeam();
  team.groups.push({ id: 'g_admin', name: 'Admin', roleId: 'r_admin' });
  team.members.push({ id: 'm1', name: 'Member', groupId: 'g_admin', status: 'active' });
  const parts = { improvement: part, bots: [], chats: [] };
  assert.deepEqual(filterParts(parts, owner.principal, team).improvement, part);
  assert.equal('improvement' in filterParts(parts, member.principal, team), false);
  for (const input of [setup, history, track]) assert.equal(access(member, input), 'forbidden');
  const reply = { version: 1, hostId: 'h1', type: 'history', entries: [change] };
  assert.equal(matchesRead(owner, history, reply), true);
  assert.equal(matchesRead(member, history, reply), false);
  assert.equal(matchesRead({ ...owner, privateContext: false }, history, reply), false);
  assert.equal(matchesRead(owner, history, { ...reply, entries: [{ ...change, botId: 'b2' }] }), false);
  assert.equal(matchesRead(owner, history, { ...reply, hostId: 'h2', entries: [] }), false);
  const detail = { version: 1, hostId: 'h1', type: 'matter', matterId: 'a' };
  const response = { ...detail, revision: 1, sourceId: 's1', sourceRevision: 'v1', history: [] };
  assert.equal(matchesRead(owner, detail, response), true);
  assert.equal(matchesRead(owner, detail, { ...response, matterId: 'b' }), false);
  assert.equal(matchesRead(member, detail, response), false);
});

test('same-revision writers serialize in either order; replay returns the original receipt before CAS', () => {
  const other = { ...setup, idempotencyKey: 'k2', answer: 'no' };
  for (const [first, second] of [[setup, other], [other, setup]]) {
    const plan = preflight(owner, first, 0);
    assert.equal(plan.kind, 'commit');
    const entry = roundTrip(applied(plan, 'policy'));
    assert.deepEqual(entry.receipt, { ...setupReceipt, idempotencyKey: first.idempotencyKey });
    const conflict = preflight({ ...owner, device: 'desktop' }, second, 1);
    assert.equal(conflict.kind, 'return');
    assert.deepEqual(conflict.result, { version: 1, status: 'conflict', reason: 'revision', currentRevision: 1 });
    const retry = Object.fromEntries(Object.entries(first).reverse());
    assert.deepEqual(preflight(owner, retry, 5, entry), { kind: 'return', result: entry.receipt });
    assert.equal(preflight(owner, retry, Number.MAX_SAFE_INTEGER, entry).result.status, 'applied');
    for (const changed of [{ ...second, idempotencyKey: first.idempotencyKey }, { ...first, expectedRevision: 5 }]) {
      assert.equal(preflight(owner, changed, 5, entry).result.reason, 'key-reuse');
    }
    assert.deepEqual(preflight(member, first, 5, entry).result, { version: 1, status: 'forbidden' });
    assert.equal(preflight(owner, first, 5, { ...entry, hostId: 'h2' }).result.status, 'forbidden');
    assert.throws(() => policyAfter(policy, second, owner), /revision/i);
    assert.equal(JSON.stringify(entry).includes('answer'), false);
  }
});

test('a lost setup acknowledgement and offline competing writes consume one revision and one journal slot', async () => {
  // A synthetic serialized commit boundary. Both devices read revision 0 before either write.
  let state = { policy: fresh(), journal: {} };
  const commit = async (ctx, input) => {
    await Promise.resolve();
    const decision = preflight(ctx, input, state.policy.revision, state.journal[input.idempotencyKey]);
    if (decision.kind === 'return') return decision.result;
    const entry = applied(decision, 'policy');
    state = roundTrip({ policy: policyAfter(state.policy, input, ctx), journal: { ...state.journal, [input.idempotencyKey]: entry } });
    return entry.receipt;
  };
  const desktop = { ...owner, device: 'desktop' };
  const [lost, stale, retry] = await Promise.all([
    commit(owner, setup), commit(desktop, { ...setup, idempotencyKey: 'second', answer: 'no' }), commit(desktop, setup),
  ]);
  assert.deepEqual(lost, setupReceipt);
  assert.deepEqual(retry, lost);
  assert.equal(stale.status, 'conflict');
  assert.deepEqual(state.policy, policy);
  assert.deepEqual(Object.keys(state.journal), ['k1']);
});
