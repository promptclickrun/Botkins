import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentWork } from '../desktop/agent-work.mjs';
import { replyLimitField, replyLimits } from '../desktop/host-capacity.mjs';
import { changeSettings } from '../desktop/preferences.mjs';
import { Workspace as Starter } from './starter.mjs';
import { fakeClient } from './fake-copilot.mjs';

test('replies at once: the setting wins, then BOTKINS_REPLIES_MAX, then no limit', () => {
  assert.deepEqual(replyLimits({}, {}), { repliesMax: 0, defaults: { repliesMax: 0 } });
  assert.deepEqual(replyLimits({}, { BOTKINS_REPLIES_MAX: '16' }), { repliesMax: 16, defaults: { repliesMax: 16 } });
  assert.equal(replyLimits({ repliesMax: 40 }, { BOTKINS_REPLIES_MAX: '16' }).repliesMax, 40);
  assert.equal(replyLimits({ repliesMax: 0 }, { BOTKINS_REPLIES_MAX: '16' }).repliesMax, 0, 'the person can lift the environment\'s limit');
  assert.equal(replyLimits({}, { BOTKINS_REPLIES_MAX: '500' }).repliesMax, 500);
  assert.equal(replyLimits({}, { BOTKINS_REPLIES_MAX: '1' }).repliesMax, 2, 'at least 2: a reply can wait on another');
  for (const raw of ['0', 'unlimited', ' none ', '-3']) assert.equal(replyLimits({}, { BOTKINS_REPLIES_MAX: raw }).repliesMax, 0, JSON.stringify(raw));
  for (const raw of ['', 'lots', '2.5']) assert.equal(replyLimits({}, { BOTKINS_REPLIES_MAX: raw }).repliesMax, 0, JSON.stringify(raw));
  assert.equal(replyLimits({ repliesMax: 1 }, {}).repliesMax, 0, 'a bad saved value falls back');
  assert.equal(replyLimitField(null), null);
  assert.equal(changeSettings({}, { repliesMax: 48 }).repliesMax, 48);
  assert.equal(changeSettings({}, { repliesMax: 0 }).repliesMax, 0);
  assert.equal(Object.hasOwn(changeSettings({ repliesMax: 5 }, { repliesMax: null }), 'repliesMax'), false);
  for (const value of [1, 10000, 2.5, '4', true, undefined]) assert.throws(() => changeSettings({}, { repliesMax: value }), /Choose 0 \(no limit\) or 2 to 9999 replies at once/);
});

// A host with a controlled clock and readings: each sample reads `loop` for the main thread.
function host({ turns } = {}) {
  let t = 0;
  const loop = { utilization: 0, delay: 0, starts: 0, stops: 0, start() { this.starts++; }, stop() { this.stops++; }, read() { return { utilization: this.utilization, delay: this.delay }; } };
  const work = new AgentWork({ loop, now: () => t, turns });
  return { work, loop, tick(ms = 500) { t += ms; work.sample(); }, wait(seconds) { for (let i = 0; i < seconds * 2; i++) this.tick(); } };
}
const fill = async (work, n, background = false) => { const tasks = []; for (let i = 0; i < n; i++) { const task = {}; await work.acquire(task, 'turn', background); tasks.push(task); } return tasks; };
const settle = () => new Promise(setImmediate);

test('unlimited replies do not queue', async t => {
  const h = host();
  t.after(() => h.work.close());
  assert.equal(h.work.status().limit, null);
  await fill(h.work, 100);
  await fill(h.work, 20, true);
  assert.deepEqual([h.work.status().running, h.work.status().waiting], [120, 0]);
});

test('a person\'s limit is a hard cap, and people keep a quarter of it that automation cannot take', async t => {
  const { work } = host({ turns: 8 });
  t.after(() => work.close());
  assert.equal(AgentWork.automationLimit(8), 6);
  assert.equal(AgentWork.automationLimit(2), 1);
  assert.equal(AgentWork.automationLimit(Infinity), Infinity);
  const background = await fill(work, 6, true);
  const automatic = work.acquire({}, 'turn', true);
  await fill(work, 2);
  const person = {};
  work.acquire(person, 'turn').catch(() => {});
  await settle();
  assert.deepEqual([work.status().running, work.status().waiting, work.status().limit], [8, 2, 8]);
  assert.equal(work.reason(person), 'limit');
  work.release(background[0]);
  await automatic;
  work.configure(0);
  await settle();
  assert.equal(work.status().waiting, 0, 'lifting the limit starts what waits at once');
});

test('independent chats share a provider without waiting for earlier chats to finish', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'host-capacity-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const h = host();
  const held = Promise.withResolvers();
  const fake = fakeClient(async id => {
    if (id !== third) await held.promise;
    return { data: { content: 'reply to ' + id } };
  });
  const ws = new Starter(dir, fake.client, () => {});
  ws.agentWork = h.work;
  const [first, second, third] = Array.from({ length: 3 }, () => ws.createChat('pip'));
  const turns = [ws.send(first, 'one'), ws.send(second, 'two')];
  try {
    await Promise.all([first, second].map(id => ws.active.get(id).ready));
    h.loop.utilization = 0.99;
    h.wait(2);
    assert.equal(h.work.status().signal, 'main thread');
    turns.push(ws.send(third, 'three'));
    await settle();
    assert.equal(h.work.status().waiting, 0, 'a person never queues behind event-loop pressure');
    await turns[2];
    assert.equal(ws.chat(third).messages.at(-1).text, 'reply to ' + third);
    assert.deepEqual(new Set(ws.active.keys()), new Set([first, second]));
  } finally {
    held.resolve();
    await Promise.all(turns);
    ws.close();
  }
});

test('sustained load and bursts never gate sessions, background turns, helpers or routing', async t => {
  const h = host();
  const pending = [];
  t.after(async () => { h.work.close(); await Promise.allSettled(pending); });
  h.loop.utilization = 1;
  const lanes = ['turn', 'turn', 'helper', 'router', 'auxiliary'];
  for (let i = 0; i < 150; i++) {
    h.tick(1100);
    for (const [index, lane] of lanes.entries()) {
      const task = { run: i };
      pending.push(h.work.acquire(task, lane, index === 1));
      assert.ok(h.work.running.has(task), 'did not start ' + lane + ' in batch ' + i);
    }
  }
  await Promise.all(pending);
  assert.equal(h.work.status().waiting, 0);
  assert.equal(h.work.status().running, 750);
  assert.equal(h.work.status().signal, 'main thread');
  for (const task of h.work.running.keys()) h.work.release(task);
  assert.equal(h.work.timer, null);
  assert.equal(h.work.status().signal, null);
});

test('the configured limit message clears on admission even while the provider is still opening', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'host-capacity-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const h = host({ turns: 2 });
  const opening = Promise.withResolvers(), resume = Promise.withResolvers();
  const fake = fakeClient();
  const create = fake.sdk.createSession;
  fake.sdk.createSession = async config => {
    opening.resolve();
    await resume.promise;
    return create(config);
  };
  const ws = new Starter(dir, fake.client, () => {});
  ws.agentWork = h.work;
  const id = ws.createChat('pip');
  let shown;
  ws.notify = () => { shown = ws.turnIntent(ws.active.get(id)); };
  const [first] = await fill(h.work, 2);
  const turn = ws.send(id, 'hello');
  try {
    await settle();
    assert.equal(shown, 'Waiting for a free slot: 2 replies at once is the limit');
    h.work.release(first);
    await opening.promise;
    assert.equal(shown, '');
  } finally {
    resume.resolve();
    h.work.close();
    await turn;
    ws.close();
  }
});

test('a suspended laptop clears the busy signal', async t => {
  const h = host();
  t.after(() => h.work.close());
  await fill(h.work, 12);
  h.loop.utilization = 0.99;
  h.tick(); h.tick();
  h.loop.utilization = 0;
  h.tick(60000);
  assert.equal(h.work.status().signal, null, 'a long gap with an idle loop is a suspension');
  h.loop.utilization = 0.99;
  h.tick();
  assert.equal(h.work.status().signal, 'main thread', 'new work is measured again');
});

test('the sampler and the event-loop monitor run only while turns run or wait', async t => {
  const h = host();
  t.after(() => h.work.close());
  const [task] = await fill(h.work, 1);
  assert.ok(h.work.timer);
  assert.deepEqual([h.loop.starts, h.loop.stops], [1, 0]);
  h.work.release(task);
  assert.equal(h.work.timer, null);
  assert.deepEqual([h.loop.starts, h.loop.stops], [1, 1]);
});

test('the Replies at once setting reaches the running workspace', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'host-capacity-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = new Starter(dir, fakeClient(async () => ({ data: { content: 'ok' } })).client, () => {});
  t.after(() => ws.close());
  assert.equal(ws.agentWork.capacity.turn, Infinity, 'no limit unless one is set');
  ws.setPreferences({ repliesMax: 3 });
  assert.equal(ws.agentWork.capacity.turn, 3);
  assert.deepEqual(ws.snapshot().replyLimits.repliesMax, 3);
  ws.setPreferences({ repliesMax: null });
  assert.equal(ws.agentWork.capacity.turn, Infinity);
});

test('the real event-loop monitor sees a blocked main thread', async () => {
  const { loopMonitor } = await import('../desktop/agent-work.mjs');
  const loop = loopMonitor();
  loop.start();
  await new Promise((resolve) => setTimeout(resolve, 50));
  loop.read();
  const until = performance.now() + 400;
  while (performance.now() < until);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const { utilization } = loop.read();
  loop.stop();
  assert.ok(utilization > 0.8, 'utilization ' + utilization);
});

test('a stall shows as the sampler firing late; a suspended laptop does not', async t => {
  const h = host();
  t.after(() => h.work.close());
  await fill(h.work, 12);
  h.tick(700);
  assert.deepEqual([h.work.status().signal, h.work.status().pressured], ['main thread', false], 'a timer 200 ms late is noted, not acted on');
  h.wait(3);
  h.loop.utilization = 1;
  h.tick(3000); h.tick(3000); h.tick(3000);
  assert.deepEqual([h.work.status().signal, h.work.status().pressured], ['main thread', false], 'stalls do not close admission to people');
});

test('checkpoints slow down while the main thread is busy', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'host-capacity-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = new Starter(dir, fakeClient(async () => ({ data: { content: 'ok' } })).client, () => {});
  t.after(() => ws.close());
  ws.agentWork.signal = { name: 'main thread', level: 1 };
  const delays = [];
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => { delays.push(ms); return { unref() {} }; });
  ws.saveSoon();
  ws.saveTimer = null;
  ws.agentWork.signal = null;
  ws.saveSoon();
  ws.saveTimer = null;
  assert.deepEqual(delays.slice(-2), [2000, 750]);
});

test('the first sample, taken as the sampler starts, does not judge the main thread', async t => {
  const h = host();
  t.after(() => h.work.close());
  let reads = 0;
  const read = h.loop.read;
  h.loop.read = () => (reads++, read.call(h.loop));
  h.loop.utilization = 1;
  await fill(h.work, 1);
  assert.deepEqual([reads, h.work.status().signal], [0, null]);
  h.tick();
  assert.deepEqual([reads, h.work.status().signal], [1, 'main thread']);
});
