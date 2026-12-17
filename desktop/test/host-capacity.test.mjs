import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentWork } from '../desktop/agent-work.mjs';
import {
  START_BYTES, availableMemory, busyBetween, cgroupCpus, cpuPressure, parsePsi, hostCores, memoryReserve, parseDarwinPressure, replyLimitField, replyLimits,
} from '../desktop/host-capacity.mjs';
import { changeSettings } from '../desktop/preferences.mjs';
import { Workspace as Starter } from './starter.mjs';
import { fakeClient } from './fake-copilot.mjs';

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

test('the memory reserve is 5% from 512 MiB to 2 GiB, and never more than an eighth', () => {
  assert.equal(memoryReserve(32 * GiB), 32 * GiB * 0.05);
  assert.equal(memoryReserve(64 * GiB), 2 * GiB);
  assert.equal(memoryReserve(8 * GiB), 512 * MiB);
  assert.equal(memoryReserve(2 * GiB), 256 * MiB);
});

test('a Linux container counts its CPU quota (cgroup v2, then v1); other systems count every core', () => {
  const files = (map) => (path) => map[path] ?? null;
  assert.equal(cgroupCpus(files({ '/sys/fs/cgroup/cpu.max': '200000 100000\n' })), 2);
  assert.equal(cgroupCpus(files({ '/sys/fs/cgroup/cpu.max': 'max 100000\n' })), null);
  assert.equal(cgroupCpus(files({ '/sys/fs/cgroup/cpu/cpu.cfs_quota_us': '150000', '/sys/fs/cgroup/cpu/cpu.cfs_period_us': '100000' })), 1.5);
  assert.equal(cgroupCpus(files({ '/sys/fs/cgroup/cpu/cpu.cfs_quota_us': '-1', '/sys/fs/cgroup/cpu/cpu.cfs_period_us': '100000' })), null);
  assert.equal(cgroupCpus(files({})), null);
  const quota = files({ '/sys/fs/cgroup/cpu.max': '150000 100000' });
  assert.equal(hostCores({ cpus: 16, platform: 'linux', read: quota }), 2, 'a fraction of a CPU rounds up');
  assert.equal(hostCores({ cpus: 1, platform: 'linux', read: quota }), 1, 'never more than the scheduler gives');
  for (const platform of ['darwin', 'win32']) assert.equal(hostCores({ cpus: 10, platform, read: quota }), 10, platform);
});

test('available memory: Linux reads MemAvailable, Windows its available memory, macOS the kernel pressure', () => {
  assert.equal(availableMemory({ platform: 'linux', available: () => 7, free: () => 1 })(), 7);
  assert.equal(availableMemory({ platform: 'linux', available: null, free: () => 1 })(), 1, 'an older Node falls back');
  assert.equal(availableMemory({ platform: 'win32', available: () => 7, free: () => 3 })(), 3);

  let clock = 0, asks = 0, answer;
  const read = (callback) => { asks++; answer = callback; };
  const mac = availableMemory({ platform: 'darwin', total: () => 16 * GiB, free: () => 200 * MiB, read, now: () => clock, refreshMs: 5000 });
  assert.equal(mac(), Infinity, 'no reading yet: the misleading free pool is not used');
  assert.equal(mac(), Infinity);
  assert.equal(asks, 1, 'one sysctl at a time');
  answer({ level: 1, percent: 60 });
  assert.equal(mac(), 16 * GiB * 0.6);
  clock = 4999;
  mac();
  assert.equal(asks, 1, 'at most one reading per refresh interval');
  clock = 5000;
  mac();
  assert.equal(asks, 2);
  answer({ level: 4, percent: 3 });
  assert.equal(mac(), 0, 'critical pressure leaves nothing for new turns');
  clock = 10000;
  mac();
  answer(null);
  assert.equal(mac(), 0, 'a failed reading keeps the last one');
  assert.deepEqual(parseDarwinPressure('2\n41\n'), { level: 2, percent: 41 });
  assert.equal(parseDarwinPressure(''), null);
  assert.equal(parseDarwinPressure('sysctl: unknown oid'), null);
});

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
function host({ gib = 32, turns, free = () => Infinity, hot = () => false } = {}) {
  let t = 0;
  const loop = { utilization: 0, delay: 0, starts: 0, stops: 0, start() { this.starts++; }, stop() { this.stops++; }, read() { return { utilization: this.utilization, delay: this.delay }; } };
  const work = new AgentWork({ bytes: gib * GiB, free: () => free(), cpu: () => hot(), loop, now: () => t, turns });
  return { work, loop, tick(ms = 500) { t += ms; work.sample(); }, wait(seconds) { for (let i = 0; i < seconds * 2; i++) this.tick(); } };
}
const fill = async (work, n, background = false) => { const tasks = []; for (let i = 0; i < n; i++) { const task = {}; await work.acquire(task, 'turn', background); tasks.push(task); } return tasks; };
const settle = () => new Promise(setImmediate);

test('with no limit, replies start while memory has room, however many run', async t => {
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

test('two live chats on one bot cannot hold a third session behind a busy workspace loop', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'host-capacity-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const h = host({ gib: 32, free: () => 20 * GiB });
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

test('sustained main-thread pressure slows automation while chats and helpers keep starting', async t => {
  const h = host();
  const pending = [];
  t.after(async () => {
    h.work.close();
    await Promise.allSettled(pending);
  });
  await fill(h.work, 1, true);
  h.loop.utilization = 0.99;
  h.tick(); h.tick();
  h.loop.utilization = 0.1;
  h.tick();
  await fill(h.work, 1, true);
  assert.equal(h.work.status().running, 2, 'two busy samples change nothing');
  h.loop.utilization = 0.99;
  h.tick();
  const held = {}, person = {};
  pending.push(h.work.acquire(held, 'turn', true), h.work.acquire(person, 'turn'));
  await h.work.acquire({ run: 'x' }, 'helper');
  h.wait(60);
  assert.deepEqual([h.work.reason(held), h.work.reason(person)], ['main thread', null]);
  h.loop.utilization = 0.1;
  h.wait(5);
  assert.equal(h.work.status().waiting, 0, 'no extra hold once the busy readings leave the window');
  await Promise.all(pending);
});

test('the capacity message clears on admission even while the provider is still opening', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'host-capacity-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let free = 1 * GiB;
  const h = host({ free: () => free });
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
  await fill(h.work, 1);
  const turn = ws.send(id, 'hello');
  try {
    await settle();
    assert.equal(shown, 'Waiting for host capacity: memory is low');
    free = 20 * GiB;
    h.tick();
    await opening.promise;
    assert.equal(shown, '');
  } finally {
    resume.resolve();
    h.work.close();
    await turn;
    ws.close();
  }
});

test('memory decides: new turns wait under the reserve, helpers under half of it, and one always runs', async t => {
  let free = 32 * GiB;
  const h = host({ free: () => free });
  t.after(() => h.work.close());
  const reserve = memoryReserve(32 * GiB);
  const running = await fill(h.work, 16);
  h.wait(2);
  free = reserve - 1;
  h.tick();
  assert.deepEqual([h.work.status().signal, h.work.pressured], ['memory', true]);
  const turn = {};
  const next = h.work.acquire(turn, 'turn');
  await h.work.acquire({ run: 'a' }, 'helper');
  await settle();
  assert.deepEqual([h.work.reason(turn), h.work.status().waiting], ['memory', 1], 'helpers of running turns still start');
  free = reserve / 2 - 1;
  h.tick();
  const helper = h.work.acquire({ run: 'b' }, 'helper');
  await settle();
  assert.equal(h.work.status().waiting, 2, 'nearly gone: helpers wait too');
  for (const task of running) h.work.release(task);
  await settle();
  assert.equal(h.work.status().waiting, 2, 'a helper still runs');
  h.work.release([...h.work.running.keys()][0]);
  await settle();
  await next;
  assert.equal(h.work.status().waiting, 1, 'nothing ran: one starts, so work always moves');
  free = 32 * GiB;
  h.tick();
  await helper;
});

test('a burst of starts is paced by the memory each new process will take', async t => {
  let free = memoryReserve(32 * GiB) + 4 * START_BYTES;
  const h = host({ free: () => free });
  t.after(() => h.work.close());
  await fill(h.work, 4);
  const fifth = h.work.acquire({}, 'turn');
  await settle();
  assert.deepEqual([h.work.status().running, h.work.status().waiting], [4, 1], 'room for 4 before the readings show them');
  h.wait(1);
  assert.equal(h.work.status().waiting, 1, 'the last 2 s of starts still count');
  free -= 2 * START_BYTES;
  h.wait(1.5);
  await fifth;
  assert.equal(h.work.status().running, 5, 'measured memory, not a count, decides afterwards');
});

test('a sample after a suspended laptop or stalled timer starts the window again', async t => {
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
  assert.equal(h.work.pressured, false, 'the two busy samples before the gap no longer count');
});

test('a saturated CPU holds background turns after the first, never the person\'s', async t => {
  let hot = false;
  const h = host({ hot: () => hot });
  t.after(() => h.work.close());
  await fill(h.work, 2, true);
  hot = true;
  h.tick();
  assert.equal(h.work.status().signal, 'cpu');
  const task = {};
  const background = h.work.acquire(task, 'turn', true);
  await fill(h.work, 20);
  await settle();
  assert.deepEqual([h.work.status().waiting, h.work.reason(task), h.work.pressured], [1, 'cpu', false]);
  hot = false;
  h.tick();
  await background;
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

test('CPU readers: Linux PSI from the cgroup, then the machine; elsewhere os.cpus() deltas', () => {
  assert.equal(parsePsi('some avg10=41.50 avg60=3.00 avg300=1.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n'), 0.415);
  assert.equal(parsePsi(''), null);
  const psi = (value) => (path) => (path === '/proc/pressure/cpu' ? 'some avg10=' + value + ' avg60=0 avg300=0 total=0' : null);
  assert.equal(cpuPressure({ platform: 'linux', read: psi('55.0') })(), true);
  assert.equal(cpuPressure({ platform: 'linux', read: psi('12.0') })(), false);
  const core = (busy, idle) => ({ times: { user: busy, nice: 0, sys: 0, irq: 0, idle } });
  assert.equal(busyBetween([core(0, 0), core(0, 0)], [core(98, 2), core(96, 4)]), 0.97);
  assert.equal(busyBetween(null, [core(1, 1)]), null);
  for (const platform of ['darwin', 'win32', 'linux']) {
    const readings = [[core(0, 0)], [core(50, 50)], [core(149, 51)]];
    const hot = cpuPressure({ platform, read: () => null, cpus: () => readings.shift() });
    assert.deepEqual([hot(), hot(), hot()], [false, false, true], platform);
  }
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
  assert.deepEqual([h.work.status().signal, h.work.pressured], ['main thread', false], 'a timer 200 ms late is noted, not acted on');
  h.wait(3);
  h.loop.utilization = 1;
  h.tick(3000); h.tick(3000); h.tick(3000);
  assert.deepEqual([h.work.status().signal, h.work.pressured], ['main thread', false], 'stalls do not close admission to people');
});

test('this computer answers each reading with a number', { skip: !['darwin', 'linux', 'win32'].includes(process.platform) }, async () => {
  const free = availableMemory();
  free();
  if (process.platform === 'darwin') await new Promise((resolve) => setTimeout(resolve, 2500));
  const bytes = free();
  assert.ok(Number.isFinite(bytes) && bytes > 0, process.platform + ' available memory ' + bytes);
  const hot = cpuPressure();
  hot();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(typeof hot(), 'boolean');
  assert.ok(hostCores() >= 1);
});

test('a waiting reply says why, and checkpoints slow down while the main thread is busy', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'host-capacity-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = new Starter(dir, fakeClient(async () => ({ data: { content: 'ok' } })).client, () => {});
  t.after(() => ws.close());
  const task = {};
  ws.agentWork.waiting.set(task, { lane: 'turn' });
  try {
    assert.equal(ws.turnIntent(task), 'Waiting for host capacity');
    ws.agentWork.waiting.get(task).reason = 'memory';
    assert.equal(ws.turnIntent(task), 'Waiting for host capacity: memory is low');
    ws.agentWork.waiting.get(task).reason = 'main thread';
    assert.equal(ws.turnIntent(task), 'Waiting for host capacity: Botkins is busy');
    ws.agentWork.ceiling = 6;
    ws.agentWork.waiting.get(task).reason = 'limit';
    assert.equal(ws.turnIntent(task), 'Waiting for a free slot: 6 replies at once is the limit');
  } finally {
    ws.agentWork.waiting.delete(task);
    ws.agentWork.ceiling = Infinity;
  }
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
