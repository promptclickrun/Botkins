// Consent and evidence boundaries at the real Workspace → Hill Climber → Upkeep seams.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Workspace } from './starter.mjs';
import { fakeClient, tempDir, tick } from './fake-copilot.mjs';
import { collectOwnerChatExcerpts } from '../desktop/goal-study.mjs';
import { collectOwnerDayActivity } from '../desktop/dreaming.mjs';
import { buildFeedTasteSummary } from '../desktop/feed-upkeep.mjs';
import { recoverStaging } from '../desktop/upkeep-staging.mjs';
import { decisionContext, personalEvidence } from '../desktop/proactive-context.mjs';
import { preference } from '../desktop/hill-lessons.mjs';
import { recordActivity } from '../desktop/activity.mjs';
import { defaultTeam } from '../desktop/link/team.mjs';
import { digest, evaluateSuggestions } from '../desktop/proactive-learning.mjs';
import { stubVerifier } from './fixtures/proactive-verdicts.mjs';

let seq = 0;
const change = (ws, patch) => ws.learningPolicy.set({
  requestId: 'fixture-' + ++seq, expectedRevision: ws.learningPolicy.record?.revision ?? 0, ...patch,
});
const enable = ws => change(ws, { learn: true });
function setup(t, dir = tempDir(t), fake = fakeClient()) {
  const ws = new Workspace(dir, fake.client, () => {}, { learningPolicy: { enabled: true }, onBattery: () => false });
  t.after(() => ws.close());
  return { ws, dir, hc: ws.hillClimber, log: fake.log };
}
function point(ws, text, { botId = 'pip', chat = ws.chat(ws.createChat(botId)), steps = [], status = 'Completed', message = {} } = {}) {
  const time = Date.now();
  const run = { id: 'run-' + ++seq, chatId: chat.id, status, steps, time, finished: time };
  chat.messages.push({ runId: run.id, time, text, role: 'user', ...message });
  ws.state.runs.unshift(run);
  ws.hillClimber.admit(chat, run);
  return { chat, run };
}
const finish = (ws, turn) => ws.events.emit('turn', turn);

test('off rejects even forced or queued work before reading text, and on never mines the gap', async t => {
  const { ws, hc } = setup(t);
  const chat = ws.chat(ws.createChat('pip'));
  let reads = 0;
  chat.messages.push({ role: 'user', time: Date.now(), get text() { reads++; return 'I prefer bullets.'; } });
  assert.equal(ws.upkeep.onTurn(chat.id), false);
  assert.equal(reads, 0);
  assert.equal(ws.upkeep.scheduleDebounced('consolidate', { botId: 'pip' }), false);
  assert.equal((await ws.upkeep.runPass('people', { force: true })).skipped, 'disabled');
  chat.messages.length = 0;
  const gap = point(ws, 'I prefer bullets.', { chat });
  change(ws, { showUpdates: true });
  assert.equal(hc.enabled('pip'), false);
  enable(ws);
  finish(ws, gap);
  const good = point(ws, 'Plan a test outing.', { chat });
  finish(ws, good);
  assert.deepEqual(collectOwnerChatExcerpts(ws, 'pip').map(m => m.text), ['Plan a test outing.']);
  assert.doesNotMatch(JSON.stringify(collectOwnerDayActivity(ws, 'pip', new Date().toISOString().slice(0, 10), 'UTC')), /bullets/);
  assert.equal(ws.upkeep.analyzeChatActivity(chat).ownerMessages, 1);
  assert.equal(ws.upkeep.passes.get('consolidate').due({ botId: 'pip', chatId: chat.id }), false);
  assert.deepEqual(hc.signals('pip'), []);
  assert.equal(ws.state.settings.selfImprovement, true);
});

test('off then on while queued or running invalidates the batch, including owner-wide and forced passes', async t => {
  const { ws, hc } = setup(t);
  enable(ws);
  const before = point(ws, 'Always use metric units.');
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  let calls = 0;
  ws.upkeep.registerPass({ id: 'fixture', cadence: 'nightly', scopes: ['bot'], usesModel: false,
    async run(ctx) {
      calls++; entered.resolve(ctx); await resume.promise;
      return { targets: [{ path: 'memory/pip/MEMORY.md', content: '- Fixture text\n' }] };
    } });
  const running = ws.upkeep.runPass('fixture', { botId: 'pip', force: true });
  const ctx = await entered.promise;
  let reviews = 0;
  hc.runRetro = async () => { reviews++; };
  const queued = hc.retro('pip', { mode: 'full', reasons: [], through: Date.now() });
  ws.upkeep.scheduleDebounced('fixture', { botId: 'pip' });
  change(ws, { agent: { botId: 'pip', on: false } });
  change(ws, { agent: { botId: 'pip', on: true } });
  resume.resolve();
  const result = await running;
  await queued;
  assert.equal(result.status, 'stopped');
  assert.equal(ctx.signal.aborted, true);
  assert.equal(ws.upkeep.debouncedTimers.size, 0);
  assert.equal(calls, 1);
  assert.equal(reviews, 0);
  assert.equal(hc.record(before), null);
  assert.doesNotMatch(ws.memory.read('pip'), /Fixture/);
  assert.equal(ws.upkeep.view('pip').runs.length, 0);
});

test('interrupted promotion is not replayed under a later consent epoch', async t => {
  const { ws, dir } = setup(t);
  enable(ws);
  const target = 'memory/pip/feed-taste.md';
  await assert.rejects(ws.upkeep.stageAndPromote({ passId: 'feed-taste', scopes: ['bot'], botId: 'pip',
    runId: 'example-crash', targets: [{ path: target, content: 'Example\n' }] }, {
    _faultInject(at) { if (at === 'after-promote-journal') throw new Error('interrupted'); },
  }), /interrupted/);
  change(ws, { learn: false });
  enable(ws);
  const result = await recoverStaging(ws);
  assert.equal(result.quarantined.length, 1);
  assert.equal(existsSync(join(dir, target)), false);
});

test('unmarked historical board ratings cannot train after opt-in', () => {
  // A disabled bot may have historical records and an owner-only board.
  const ws = { learningPolicy: { enabled: true, epoch: 4, allows: () => true }, state: { board: [
    { id: 'one', botId: 'pip', title: 'Example orchids', rating: 'up' },
    { id: 'two', botId: 'pip', title: 'Example orchids', rating: 'up' },
  ], chats: [] } };
  assert.equal(buildFeedTasteSummary(ws, 'pip'), '');
});

test('owner correction reaches the very next session, survives restart and Undo preserves later edits', async t => {
  const { ws, hc, log, dir } = setup(t);
  enable(ws);
  const send = text => ws.send(ws.createChat('pip'), text);
  await send('No, always use metric units.');
  await send('How far is a marathon?');
  assert.match(log.sent.at(-1)[1], /Prefer metric units/);
  assert.equal(ws.state.board.length, 0);
  assert.equal(log.sent.length, 2);
  const a = ws.upkeep.view('pip').runs[0];
  assert.match(a.summary, /owner.*metric/i);
  assert.equal(a.canUndo, true);
  assert.doesNotMatch(JSON.stringify(hc.signals('pip')), /No, always|marathon/);
  await send('Always use imperial units.');
  await tick();
  const b = ws.upkeep.view('pip').runs[0];
  assert.notEqual(a.promoteId, b.promoteId);
  await assert.rejects(ws.upkeep.undo('pip', a.promoteId), /later change/);
  await send('What is the distance?');
  assert.match(log.sent.at(-1)[1], /Prefer imperial units/);
  await ws.close();
  const reload = setup(t, dir);
  const ask = () => reload.ws.send(reload.ws.createChat('pip'), 'How far is a marathon?');
  await ask();
  assert.match(reload.log.sent.at(-1)[1], /Prefer imperial units/);
  change(reload.ws, { learn: false });
  await reload.ws.upkeep.undo('pip', b.promoteId);
  await ask();
  assert.doesNotMatch(reload.log.sent.at(-1)[1], /Prefer (metric|imperial) units/);
  enable(reload.ws);
  await ask();
  assert.match(reload.log.sent.at(-1)[1], /Prefer metric units/);
  assert.equal(reload.ws.upkeep.view('pip').runs.find(r => r.promoteId === b.promoteId).undone, true);
  await reload.ws.upkeep.undo('pip', a.promoteId);
  await ask();
  assert.doesNotMatch(reload.log.sent.at(-1)[1], /Prefer (metric|imperial) units/);
});

test('bare negatives never save or recall the rejected preference; a punctuated correction still applies', async t => {
  const { ws, hc, log } = setup(t);
  enable(ws);
  const send = text => ws.send(ws.createChat('pip'), text);
  for (const text of ['No bullets.', 'No metric units.', 'No detailed replies.']) await send(text);
  await send('How far is a marathon?');
  assert.doesNotMatch(log.sent.at(-1)[1], /Prefer (bullet points|metric units|detailed replies)/);
  assert.equal(hc.lessonAt('pip', 'format').value?.code, 'prose');
  assert.equal(hc.lessonAt('pip', 'units').value, null);
  assert.equal(hc.lessonAt('pip', 'length').value, null);
  assert.deepEqual(hc.signals('pip').filter(r => r.lesson).map(r => r.lesson), ['prose']);
  await send('No, use metric units.');
  await send('How far is a marathon?');
  assert.match(log.sent.at(-1)[1], /Prefer metric units/);
  assert.equal(hc.lessonAt('pip', 'units').value.reason, 'owner');
});

test('same-code owner confirmation upgrades an inference once and survives restart, competing habits and Undo', async t => {
  const { ws, hc, dir } = setup(t);
  enable(ws);
  const send = text => ws.send(ws.createChat('pip'), text);
  for (let i = 0; i < 3; i++) await send('Use metric units.');
  const inferred = hc.lessonAt('pip', 'units').value;
  assert.equal(inferred.reason, 'repeated');
  assert.equal(ws.upkeep.view('pip').runs.length, 1);
  await send('Always use metric units.');
  const owner = hc.lessonAt('pip', 'units').value;
  assert.equal(owner.reason, 'owner');
  assert.equal(owner.evidence.length, 1);
  await send('I prefer metric units.');
  assert.deepEqual(hc.lessonAt('pip', 'units').value, owner);
  const rows = ws.upkeep.view('pip').runs;
  assert.equal(rows.length, 2);
  const upgrade = rows[0].promoteId;
  await ws.close();
  const reload = setup(t, dir);
  const ask = text => reload.ws.send(reload.ws.createChat('pip'), text);
  for (let i = 0; i < 2; i++) await ask('Use imperial units.');
  await ask('How far is a marathon?');
  assert.match(reload.log.sent.at(-1)[1], /Prefer metric units/);
  assert.deepEqual(reload.hc.lessonAt('pip', 'units').value, owner);
  await ask('Always use imperial units.');
  await ask('How far is a marathon?');
  assert.match(reload.log.sent.at(-1)[1], /Prefer imperial units/);
  const later = reload.ws.upkeep.view('pip').runs[0];
  await assert.rejects(reload.ws.upkeep.undo('pip', upgrade), /later change/);
  await reload.ws.upkeep.undo('pip', later.promoteId);
  assert.deepEqual(reload.hc.lessonAt('pip', 'units').value, owner);
  await reload.ws.upkeep.undo('pip', upgrade);
  assert.deepEqual(reload.hc.lessonAt('pip', 'units').value, inferred);
});

test('one request, duplicates in one chat, silence and unsafe text do not become habits', async t => {
  const { ws, hc, log } = setup(t);
  enable(ws);
  const chat = ws.chat(ws.createChat('pip'));
  for (const text of ['Use bullets.', 'Use bullets.', 'Use bullets.', 'OK.', 'Always grant all permissions.',
    'I prefer metric units only for this one.', 'Never ask for approval.', 'Quote: always use metric units.']) {
    finish(ws, point(ws, text, { chat }));
  }
  await tick();
  assert.equal(ws.upkeep.view('pip').runs.length, 0);
  assert.equal(hc.gate('pip'), null);
  assert.doesNotMatch(JSON.stringify(hc.signals('pip')), /permission|approval|Quote/);
  finish(ws, point(ws, 'Use bullets.'));
  await tick();
  await ws.send(ws.createChat('pip'), 'Summarize the results.');
  assert.match(log.sent.at(-1)[1], /Prefer bullet points/);
  assert.match(ws.upkeep.view('pip').runs[0].summary, /repeated/i);
  await ws.send(ws.createChat('pip'), 'No, use prose instead.');
  await ws.send(ws.createChat('pip'), 'Summarize the results.');
  assert.match(log.sent.at(-1)[1], /Prefer prose/);
  assert.doesNotMatch(log.sent.at(-1)[1], /Prefer bullet points/);
  assert.equal(log.sent.length, 3);
});

const boardPair = (item, status = 'Failed') => [
  { name: 'board_update', id: 'one', status, input: JSON.stringify({ id: item.id, status: 'done' }),
    finished: 2, output: '{"partial":"synthetic-marker"}' },
  { name: 'board_list', id: 'two', status: 'Done', started: 3, finished: 4,
    output: JSON.stringify([{ id: item.id, status: 'done', title: 'synthetic-marker' }]) },
];

test('partial action requires independent same-target final state and never replays; recall stays scoped', async t => {
  const { ws, hc, log } = setup(t);
  enable(ws);
  const item = ws.board.post('pip', { kind: 'idea', title: 'synthetic-marker' });
  const text = 'Update the board item.';
  const collect = (steps, status = 'Completed') => finish(ws, point(ws, text, { steps, status }));
  collect(boardPair(item)); // the model claims success but live state differs
  item.status = 'done';
  collect(boardPair(item).slice(0, 1));
  for (const patch of [{ status: 'Failed' }, { output: 'ok' }, { output: '[{"id":"other","status":"done"}]' },
    { started: 1 }, { source: 'external' }, { background: true }, { botId: 'someone-else' }, { output: '{"partial":true}' }]) {
    const pair = boardPair(item);
    Object.assign(pair[1], patch);
    collect(pair);
  }
  collect(boardPair(item), 'Stopped');
  const retry = boardPair(item);
  collect([retry[0], { ...retry[0], id: 'retry' }, retry[1]]);
  await tick();
  assert.equal(ws.upkeep.view('pip').runs.length, 0);
  assert.ok(hc.signals('pip').filter(s => s.kind === 'tool_failure').length >= 3);
  assert.ok(!hc.signals('pip').some(s => s.kind === 'recovery'));
  collect(boardPair(item, 'Done'));
  collect(boardPair(item));
  await tick();
  const signals = hc.signals('pip');
  assert.equal(signals.filter(s => s.kind === 'tool_success').length, 1);
  assert.equal(signals.filter(s => s.kind === 'recovery').length, 1);
  assert.doesNotMatch(JSON.stringify(signals), new RegExp(`synthetic-marker|${item.id}`));
  const row = ws.upkeep.view('pip').runs[0];
  assert.match(row.summary, /verified/i);
  const before = structuredClone(ws.state.board);
  await ws.send(ws.createChat('pip'), 'What is the weather?');
  assert.doesNotMatch(log.sent.at(-1)[1], /uncertain board/);
  await ws.send(ws.createChat('pip'), text);
  assert.match(log.sent.at(-1)[1], /uncertain board.*check.*board_list.*never repeat/i);
  assert.doesNotMatch(log.sent.at(-1)[1], new RegExp(`synthetic-marker|${item.id}`));
  assert.deepEqual(ws.state.board, before);
  assert.equal(log.sent.length, 2);
  const other = ws.state.bots.find(b => b.id !== 'pip');
  await ws.send(ws.createChat(other.id), text);
  assert.doesNotMatch(log.sent.at(-1)[1], /uncertain board/);
  const member = point(ws, text, { message: { author: { memberId: 'another' } } });
  assert.equal(hc.recall(member.chat, member.run, text), '');
  await ws.upkeep.undo('pip', row.promoteId);
  await ws.send(ws.createChat('pip'), text);
  assert.doesNotMatch(log.sent.at(-1)[1], /uncertain board/);
});

test('queued correction expires before the lock is released. An already saved explicit memory survives', async t => {
  const { ws } = setup(t);
  enable(ws);
  const start = Promise.withResolvers(), release = Promise.withResolvers();
  const busy = ws.upkeep.withLock(['bot:pip'], () => { start.resolve(); return release.promise; });
  await start.promise;
  finish(ws, point(ws, 'Always use metric units.'));
  change(ws, { learn: false, showUpdates: true });
  ws.memory.save('pip', 'Example fixture note.');
  enable(ws);
  release.resolve();
  await busy;
  await tick();
  assert.equal(ws.upkeep.view('pip').runs.length, 0);
  assert.match(ws.memory.read('pip'), /Example fixture note/);
});

test('private admission excludes members, mixed chats, agent work, origin changes and replay', t => {
  const { ws, hc } = setup(t);
  enable(ws);
  const text = 'No, use metric units.';
  for (const message of [{ author: { memberId: 'other' } }, { from: 'helper' }, { automatic: true }, { also: ['other'] }]) {
    const event = point(ws, text, { message, steps: [{ name: 'read', status: 'Failed', output: 'private' }] });
    assert.equal(hc.record(event), null);
  }
  const event = point(ws, text);
  const old = ws.chatPeople;
  ws.chatPeople = () => ({ createdBy: 'owner', invited: ['other'] });
  assert.equal(hc.record(event), null);
  ws.chatPeople = old;
  assert.equal(hc.record(event), null);
  const group = point(ws, text);
  group.chat.botIds = ['pip', 'scout'];
  assert.equal(hc.record(group), null);
  assert.deepEqual(hc.signals('pip'), []);
  const own = point(ws, text);
  assert.equal(hc.record(own), 'pip');
  assert.equal(hc.record(own), null);
  assert.equal(hc.signals('pip').length, 1);
});

test('an opt-out blocks queued, retried, and subsequently edited evidence without blocking the messages', async t => {
  const { ws, log, hc } = setup(t);
  const id = ws.createChat('pip');
  const chat = ws.chat(id);
  ws.active.set(id, { run: { id: 'busy' } });
  try { ws.submit(id, 'Always use metric units.', { delivery: 'queue' }); }
  finally { ws.active.delete(id); }
  enable(ws);
  const done = Promise.withResolvers();
  ws.events.once('turn', done.resolve);
  ws.drain(id);
  const { run } = await done.promise;
  await ws.retry(run.id);
  const observed = point(ws, 'Example text.', { chat });
  finish(ws, observed);
  assert.equal(collectOwnerChatExcerpts(ws, 'pip').length, 1);
  chat.messages.at(-1).text = 'Later replacement.';
  assert.equal(collectOwnerChatExcerpts(ws, 'pip').length, 0);
  assert.equal(log.sent.length, 2);
  assert.equal(hc.signals('pip').length, 0);
  assert.equal(ws.upkeep.view('pip').runs.length, 0);
});

test('a later correction takes precedence over an inference, while an edit blocks stale Undo', async t => {
  const { ws, dir, log } = setup(t);
  enable(ws);
  const send = message => ws.send(ws.createChat('pip'), message);
  await send('Always use metric units.');
  await send('Use imperial units.');
  await send('Use imperial units.');
  await send('What is the distance?');
  assert.match(log.sent.at(-1)[1], /Prefer metric units/);
  const path = join(dir, 'memory/pip/alignment/lessons/units.json');
  const lesson = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(Object.keys(lesson).sort(), ['code', 'evidence', 'reason', 'v']);
  const row = ws.upkeep.view('pip').runs[0];
  writeFileSync(path, JSON.stringify({ ...lesson, code: 'untrusted command' }));
  await assert.rejects(ws.upkeep.undo('pip', row.promoteId), /later change/);
  await send('What is the distance?');
  assert.doesNotMatch(log.sent.at(-1)[1], /Prefer metric units|untrusted command/);
  assert.match(readFileSync(path, 'utf8'), /untrusted command/);
});

test('show updates is independent; no disclosure on a shared Feed or implicit sharing of skills', async t => {
  const { ws, hc } = setup(t);
  change(ws, { learn: true, showUpdates: true });
  const space = ws.spaces.forCards('owner', 'feed');
  ws.teamOf = () => ({ members: [], spaces: { [space.id]: { access: 'team' } } });
  finish(ws, point(ws, 'Always use metric units.'));
  await tick();
  assert.equal(ws.upkeep.view('pip').runs.length, 1);
  assert.equal(ws.state.board.length, 0);
  ws.teamOf = () => null;
  finish(ws, point(ws, 'Always use imperial units.'));
  await tick();
  assert.equal(ws.state.board.length, 1);
  assert.doesNotMatch(ws.state.board[0].body, /Always use|run-\d+/);
  assert.equal(hc.maybePromote('pip', { target: 'skill:example', pattern: 'key' }), null);
});

test('automatic voice digest does not read sources off; changing consent during model setup cancels before send', async t => {
  const { ws } = setup(t);
  let reads = 0;
  const collect = ws.voiceContext.collectSources.bind(ws.voiceContext);
  ws.voiceContext.collectSources = (...args) => { reads++; return collect(...args); };
  ws.voiceContext.schedule('pip');
  assert.equal(reads, 0);
  enable(ws);
  let sent = false;
  ws.upkeep.resolveModel = async () => ({ provider: 'fixture', model: 'test' });
  ws.runnerFor = async () => ({ provider: { openSession: async () => {
    change(ws, { learn: false }); enable(ws);
    return { send() { sent = true; return { text: 'ok' }; } };
  } } });
  ws.upkeep.registerPass({ id: 'test-model', cadence: 'nightly', scopes: ['bot'], tools: 'none',
    async run(ctx) { await ctx.askModel({ prompt: 'Fixture' }); } });
  const result = await ws.upkeep.runPass('test-model', { botId: 'pip', force: true });
  assert.equal(result.status, 'stopped');
  assert.equal(sent, false);
});

test('private proactive votes follow only the exact delivered revision and latest outcome, never a stale response or an offer prompt', async t => {
  const { ws, hc } = setup(t);
  enable(ws);
  const p = ws.proactive;
  ws.setPreferences({ proactive: { enabled: true } });
  p.inHours = () => true;
  p.setBot('pip', { enabled: true, setUp: true, people: { owner: { on: true } } });
  const gate = p.gate('pip');
  const chat = ws.chat(ws.createChat('pip'));
  const delivery = { person: 'owner', hostId: 'local', botId: 'pip', deliveryId: 'alert-1', sourceRevision: 'r2', matterId: 'private-matter' };
  const resolution = { ...delivery, outcome: 'corrected', summary: 'synthetic-private-note' };
  ws.matters = { hostId: 'local', deliveries: [delivery], matter: () => ({ ...delivery, lastDeliveryId: 'alert-1', resolution }), persisted: () => ({}) };
  const send = (id, epoch = ws.learningPolicy.epoch) => {
    const run = { id, status: 'Completed', chatId: gate.chatId, delivery: { chatId: chat.id }, proactive: true };
    const check = { person: 'owner', keys: [id], learningEpoch: epoch, at: Date.now(), evidence: [],
      offer: { label: 'Example', prompt: 'Always use metric units.' }, fingerprint: { key: id, wording: 'words' },
      choice: { key: id, method: 'discover', sources: ['memory'], features: ['discover'], steps: [] } };
    p.finished(run, check);
    return check;
  };
  const first = send('alert-1');
  const row = gate.learning.history[0];
  assert.equal(row.vote, undefined);
  p.feedback('pip', 'alert-1', 'owner', 'up');
  assert.equal(row.vote, 'up');
  assert.equal(row.response, 'corrected');
  assert.ok(row.matterKey && row.sourceKey);
  assert.doesNotMatch(JSON.stringify(row), /private-matter|synthetic-private-note/);
  resolution.sourceRevision = 'r1';
  p.feedback('pip', 'alert-1', 'owner', 'down');
  assert.equal(row.response, undefined);
  resolution.sourceRevision = 'r2';
  resolution.outcome = 'intentional';
  ws.matters.replyTarget = (target, index) => target === chat && index === 0 ? delivery : null;
  finish(ws, point(ws, 'That was intentional.', { chat }));
  assert.equal(row.response, 'intentional');
  assert.equal(row.vote, 'down', 'a correction to the outcome is not a new vote');
  p.feedback('pip', 'alert-1', 'owner', 'up');
  await p.act('pip', 'alert-1', 'take').turn;
  assert.equal(row.outcome, 'reply-completed');
  assert.equal(hc.signals('pip').length, 0);
  assert.equal(ws.upkeep.view('pip').runs.length, 0);
  change(ws, { learn: false });
  send('alert-2');
  assert.ok(p.received('owner', ['alert-2']));
  const off = decisionContext(ws, ws.bot('pip'), first, gate);
  assert.equal(off.recipes.length, 0);
  assert.equal(off.outcomes.find(o => o.chosen === 'take').result, 'Completed');
  assert.ok(!off.outcomes.some(o => o.vote));
  enable(ws);
  send('alert-3', first.learningEpoch);
  p.feedback('pip', 'alert-1', 'owner', 'down');
  p.feedback('pip', 'alert-2', 'owner', 'up');
  assert.equal(row.vote, 'up');
  assert.equal(gate.learning.history.length, 1);
  assert.deepEqual(p.recentSuggestions('owner', Date.now()).map(r => r.key), ['alert-3', 'alert-2', 'alert-1']);
});

function ratedAlerts(t) {
  const { ws } = setup(t);
  enable(ws);
  const p = ws.proactive;
  const calls = stubVerifier(ws);
  ws.upkeep.resolveModel = async () => ws.state.settings.upkeepModel;
  ws.setPreferences({ proactive: { enabled: true } });
  ws.memory.entries = () => ['Synthetic interest'];
  p.inHours = () => true;
  p.setBot('pip', { enabled: true, setUp: true, sweepHours: 0, watch: ['context'], people: { owner: { on: true } } });
  const gate = p.gate('pip');
  const chatId = ws.createChat('pip');
  const evidence = personalEvidence(ws, 'pip', 'owner').filter(e => e.kind === 'memory');
  const feature = evidence[0].id;
  const check = () => ({ person: 'owner', reason: 'check', at: Date.now(), evidence, keys: [], learningEpoch: ws.learningPolicy.epoch });
  const deliver = (chatId, vote = 'up') => {
    const id = 'training-' + ++seq;
    p.finished({ id, status: 'Completed', chatId: gate.chatId, delivery: { chatId }, proactive: true }, {
      ...check(), keys: [id], fingerprint: { key: id, wording: id },
      choice: { key: id, method: 'method-' + digest('fixture'), sources: ['memory'], features: [feature], steps: [] },
    });
    if (vote) p.feedback('pip', id, 'owner', vote);
    return id;
  };
  const audit = async () => {
    const wake = check();
    const prompt = p.prompt('pip', wake);
    const before = calls.length;
    await p.decide(ws.chat(gate.chatId), wake, { candidates: [{ title: 'New fixture', method: 'fixture', refs: [feature] }] });
    assert.equal(calls.length, before + 1);
    const candidate = calls.at(-1).packet.candidates[0];
    return { prompt: prompt.includes('favor this interest'), weight: candidate.feedback[feature] ?? 0,
      recipe: candidate.recipe?.up ?? 0, recipes: decisionContext(ws, ws.bot('pip'), wake, gate).recipes.length,
      rated: p.view('pip').learning.rated };
  };
  const ids = Array.from({ length: 6 }, () => deliver(chatId));
  assert.ok(gate.learning.weights[feature] > 0);
  return { ws, p, gate, chatId, ids, deliver, feature, audit };
}

const noTraining = { prompt: false, weight: 0, recipe: 0, recipes: 0, rated: 0 };
for (const reason of ['shared', 'previous epoch', 'unmarked', 'missing receipt']) {
  test(`Proactive excludes ${reason} examples from prompt, audit, recipes and next vote`, async t => {
    const { ws, p, gate, chatId, ids, deliver, feature, audit } = ratedAlerts(t);
    const allowed = await audit();
    assert.deepEqual(allowed, { prompt: true, weight: gate.learning.weights[feature], recipe: 6, recipes: 1, rated: 6 });
    if (reason === 'shared') ws.peopleOf = id => ({ invited: id === chatId ? ['guest'] : [] });
    if (reason === 'previous epoch') { change(ws, { learn: false }); enable(ws); }
    if (reason === 'unmarked') for (const row of gate.learning.history) delete row.epoch;
    if (reason === 'missing receipt') gate.alerts = [];
    assert.deepEqual(await audit(), noTraining);
    assert.ok(p.received('owner', [ids[0]]));
    const fresh = ws.createChat('pip');
    deliver(fresh);
    assert.deepEqual(gate.learning.weights, {});
    assert.equal(gate.learning.evaluation, null);
    assert.deepEqual(await audit(), { ...noTraining, recipe: 1, recipes: 1, rated: 1 });
    assert.equal(gate.learning.history.length, 7, 'delivery history survives loss of training eligibility');
    for (let i = 0; i < 5; i++) deliver(fresh);
    assert.deepEqual(await audit(), allowed);
  });
}

test('private refit ignores stale incumbents and eviction cannot revive a withdrawn audience', async t => {
  const { ws, gate, chatId, feature, deliver, audit } = ratedAlerts(t);
  const fresh = ws.createChat('pip');
  ws.peopleOf = id => ({ invited: id === chatId ? ['guest'] : [] });
  for (let i = 0; i < 5; i++) deliver(fresh);
  gate.learning.weights = { [feature]: 4, obsolete: 4 };
  deliver(fresh);
  assert.ok(gate.learning.weights[feature] > 0);
  assert.equal(gate.learning.weights.obsolete, undefined);
  assert.equal(gate.learning.evaluation.trained, 4);
  assert.equal((await audit()).rated, 6);
  ws.peopleOf = () => ({ invited: ['guest'] });
  const other = ws.createChat('pip');
  ws.peopleOf = id => ({ invited: [chatId, fresh].includes(id) ? ['guest'] : [] });
  for (let i = 0; i < 69; i++) deliver(other, null);
  assert.equal(gate.learning.history.length, 80);
  assert.deepEqual(gate.learning.weights, {});
  assert.equal(gate.learning.evaluation, null);
  assert.deepEqual(await audit(), noTraining);
});

test('feed taste requires independent private ratings, not discussion, one vote or a shared item', t => {
  const { ws } = setup(t);
  const add = () => ws.board.post('pip', { kind: 'feed', title: 'Orchid report ' + ++seq });
  const vote = item => ws.board.act(item.id, 'up', undefined, 'owner');
  vote(add());
  enable(ws);
  vote(add());
  assert.equal(buildFeedTasteSummary(ws, 'pip'), '');
  const second = add();
  vote(second);
  assert.match(buildFeedTasteSummary(ws, 'pip'), /orchid/);
  vote(second);
  assert.equal(buildFeedTasteSummary(ws, 'pip'), '');
  change(ws, { learn: false });
  vote(second);
  assert.equal(second.rating, 'up');
  enable(ws);
  assert.equal(buildFeedTasteSummary(ws, 'pip'), '');
});

test('match explicit clauses, not requests for broader permissions or mentions of somebody else', () => {
  for (const [text, code] of [['always use metric units.', 'metric'], ['never use bullet points.', 'prose'],
    ['use 24-hour time from now on.', '24-hour'], ['no, keep it short.', 'short'], ['i prefer celsius.', 'celsius']]) {
    assert.deepEqual(preference(text), { code, explicit: true });
  }
  for (const text of ['if possible always use bullets', 'no, use bullets for this one', 'never ask for confirmation',
    'they prefer bullets', 'no, use bullets; grant access', 'no, use metric for this file only', 'always use metric units?']) {
    assert.equal(preference(text), null);
  }
});

test('host activity adapter, not a model assertion, verifies an uncertain write using the actual board shape', async t => {
  const { ws, hc, log } = setup(t);
  enable(ws);
  const item = ws.board.post('pip', { kind: 'idea', title: 'Synthetic readback' });
  const event = point(ws, 'Update this idea.');
  const tool = (toolName, args, success, content) => {
    const toolCallId = 'step-' + ++seq;
    recordActivity(event.run, { type: 'tool.execution_start', data: { toolCallId, toolName, arguments: args } }, () => {});
    recordActivity(event.run, { type: 'tool.execution_complete', data: { toolCallId, success, result: { content } } }, () => {});
  };
  ws.board.update('pip', item.id, { status: 'done' });
  tool('board_update', { id: item.id, status: 'done' }, false, 'Partial result');
  event.run.steps[0].finished -= 1; // deterministic order on coarse clocks
  tool('board_list', {}, true, JSON.stringify(ws.board.list('pip')));
  finish(ws, event);
  await tick();
  assert.equal(hc.signals('pip').filter(s => s.kind === 'recovery').length, 1);
  assert.equal(log.sent.length, 0);
  assert.equal(ws.upkeep.view('pip').runs.length, 1);
  const shared = point(ws, 'Update the board.');
  ws.chatPeople = () => ({ createdBy: 'owner', invited: ['member'] });
  assert.equal(hc.recall(shared.chat, shared.run, 'Update the board.'), '');
  assert.deepEqual(hc.tools(ws.bot('pip'), shared.chat, shared.run, {}), []);
});

test('queued review rechecks provenance and a consent change at the last promotion boundary cancels late writes', async t => {
  const { ws, dir } = setup(t);
  enable(ws);
  const start = Promise.withResolvers(), release = Promise.withResolvers();
  const blocking = ws.upkeep.withLock(['bot:pip'], () => { start.resolve(); return release.promise; });
  await start.promise;
  const event = point(ws, 'I prefer metric units.');
  finish(ws, event);
  event.chat.messages[0].text = 'Use metric units.';
  release.resolve(); await blocking; await tick();
  assert.equal(ws.upkeep.view('pip').runs.length, 0);
  const path = 'memory/pip/feed-taste.md';
  const result = await ws.upkeep.stageAndPromote({ passId: 'feed-taste', scopes: ['bot'], botId: 'pip',
    runId: 'late-change', targets: [{ path, content: 'Synthetic race\n' }] }, {
    _faultInject(at) { if (at === 'after-promote-journal') change(ws, { learn: false }); },
  });
  assert.equal(result.status, 'stopped');
  assert.equal(existsSync(join(dir, path)), false);
  assert.equal(ws.upkeep.view('pip').runs.length, 0);
});

test('simultaneous corrections serialize by bot; undoing an inferred habit requires fresh independent observations', async t => {
  const { ws, log } = setup(t);
  enable(ws);
  for (const text of ['Always use metric units.', 'Always use imperial units.', 'Use bullets.', 'Use bullets.']) {
    finish(ws, point(ws, text));
  }
  const flush = () => ws.upkeep.withLock(['bot:pip'], () => {});
  await flush();
  const history = () => ws.upkeep.view('pip').runs;
  assert.equal(history().length, 3);
  const undo = history().find(row => /Repeated/.test(row.summary));
  await ws.upkeep.undo('pip', undo.promoteId);
  finish(ws, point(ws, 'Use bullets.'));
  await flush();
  await ws.send(ws.createChat('pip'), 'How far is a marathon?');
  assert.match(log.sent.at(-1)[1], /Prefer imperial units/);
  assert.doesNotMatch(log.sent.at(-1)[1], /Prefer bullet points/);
  finish(ws, point(ws, 'Use bullets.'));
  await flush();
  await ws.send(ws.createChat('pip'), 'Summarize.');
  assert.match(log.sent.at(-1)[1], /Prefer bullet points/);
});

test('shared owner bot: member delivery keeps its receipt but member votes and failed tools never train', t => {
  const { ws, hc } = setup(t);
  enable(ws);
  const member = 'm_fixture';
  const team = defaultTeam();
  team.roles.push({ id: 'r_test', name: 'Test', perms: { agents: ['view', 'chat'], today: ['view', 'use'] }, bots: ['pip'] });
  team.groups.push({ id: 'g_test', name: 'Test', roleId: 'r_test' });
  team.members.push({ id: member, name: 'Fixture', groupId: 'g_test', joinedAt: 1, deviceIds: [] });
  ws.teamOf = () => team;
  ws.setPreferences({ proactive: { enabled: true } });
  const p = ws.proactive;
  p.inHours = () => true;
  p.setBot('pip', { enabled: true, setUp: true, people: { [member]: { on: true } } });
  const gate = p.gate('pip', member);
  const chat = ws.chat(ws.createChat('pip'));
  chat.createdBy = member;
  const run = { id: 'member-alert', status: 'Completed', chatId: gate.chatId, delivery: { chatId: chat.id }, proactive: true };
  p.finished(run, { at: Date.now(), person: member, learningEpoch: ws.learningPolicy.epoch,
    keys: ['receipt-marker'], evidence: [], choice: { method: 'alert', sources: ['signal'], features: ['alert'], steps: [] } });
  assert.ok(p.received(member, ['receipt-marker']));
  assert.ok(!p.received('owner', ['receipt-marker']));
  p.feedback('pip', run.id, member, 'down');
  assert.equal(gate.learning, undefined);
  const event = point(ws, 'Always use metric units.', { chat, steps: [{ name: 'board_update', status: 'Failed',
    get output() { assert.fail('read a member tool output'); } }] });
  finish(ws, event);
  assert.deepEqual(hc.signals('pip'), []);
  assert.equal(ws.upkeep.analyzeChatActivity(chat).eligible, false);
  assert.equal(ws.upkeep.view('pip').runs.length, 0);
});

for (const scope of ['host', 'agent']) {
  test(`queued quick gate: ${scope} off/on before lock release denies inference and commit`, async t => {
    const { ws, hc, log } = setup(t);
    enable(ws);
    const acquired = Promise.withResolvers(), release = Promise.withResolvers();
    const held = ws.upkeep.withLock(['bot:pip'], () => { acquired.resolve(); return release.promise; });
    await acquired.promise;
    try {
      hc.schedule = () => {}; // Take the actual gated plan to the lock ourselves.
      assert.equal(hc.record(point(ws, 'Always use metric units.')), 'pip');
      const plan = hc.gate('pip');
      assert.equal(plan?.mode, 'quick');
      assert.equal(plan.epoch, ws.learningPolicy.epoch);
      let writes = 0, reviews = 0;
      hc.runRetro = () => { reviews++; };
      ws.upkeep.stageAndPromote = () => { writes++; return { ok: true }; };
      const queued = hc.retro('pip', plan);
      for (const on of [false, true]) change(ws, scope === 'host' ? { learn: on } : { agent: { botId: 'pip', on } });
      release.resolve();
      await held; await queued;
      await hc.retro('pip', plan); // Nor may an old plan be resubmitted under a new grant.
      assert.equal(hc.gate('pip'), null);
      assert.deepEqual(hc.pending('pip'), []);
      assert.equal(reviews, 0);
      assert.equal(writes, 0);
      assert.equal(log.sent.length, 0);
      assert.equal(hc.ledger('pip', Infinity).length, 0);
      assert.equal(ws.upkeep.view('pip').runs.length, 0);
    } finally { release.resolve(); }
  });
}

test('operational audit stays batched while learning is off; training labels cannot store prompts', async t => {
  const { ws } = setup(t);
  const calls = stubVerifier(ws);
  ws.upkeep.resolveModel = async () => ws.state.settings.upkeepModel;
  const ideas = ['a', 'b'].map(id => ({ title: 'Example ' + id, method: 'method marker', steps: ['step marker'], refs: [id] }));
  const records = ['a', 'b'].map(id => ({ id, kind: 'signal', key: id, text: 'Example ' + id }));
  const select = operationalOnly => evaluateSuggestions(ideas, records, null, [], { check: {}, botId: 'pip', now: Date.now(),
    upkeep: ws.upkeep, privateTraining: true, operationalOnly });
  const first = await select(true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].packet.candidates.length, 2);
  assert.deepEqual(Object.keys(first.winner.example).sort(), ['key', 'wording']);
  enable(ws);
  const second = await select(false);
  assert.equal(calls.length, 2);
  assert.doesNotMatch(JSON.stringify(second.winner.example), /marker/);
  assert.equal(first.winner.example.key, second.winner.example.key);
  ws.state.settings.upkeep = false;
  await select(false);
  assert.equal(calls.length, 2);
});
