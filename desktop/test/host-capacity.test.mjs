import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentWork } from '../desktop/agent-work.mjs';
import {
  autoReplies, availableMemory, busyBetween, cgroupCpus, cpuPressure, parsePsi, hostCores, memoryReserve, parseDarwinPressure, replyLimitField, replyLimits,
} from '../desktop/host-capacity.mjs';
import { changeSettings } from '../desktop/preferences.mjs';
import { Workspace as Starter } from './starter.mjs';
import { fakeClient } from './fake-copilot.mjs';

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

test('Auto replies follow memory on each kind of host, with a floor of 2 and a ceiling of 32 or 4 per core', () => {
  const cases = [
    ['8 vCPU, 32 GiB server (a Hostinger KVM 8)', 8, 32, 24],
    ['16 GiB Mac with 10 cores', 10, 16, 12],
    ['8 GiB Windows laptop with 4 cores', 4, 8, 6],
    ['4 GiB container', 2, 4, 2],
    ['2 GiB container on one CPU', 1, 2, 2],
    ['64 cores, 256 GiB', 64, 256, 32],
    ['2 CPUs held to 4 per core though memory allows more', 2, 64, 8],
  ];
  for (const [what, cores, gib, expected] of cases) assert.equal(autoReplies({ cores, bytes: gib * GiB }), expected, what);
});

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

test('replies at once: the setting wins, then BOTKINS_REPLIES_MAX, then Auto', () => {
  assert.deepEqual(replyLimits({}, 24, {}), { repliesMax: 24, auto: 24, defaults: { repliesMax: 24 } });
  assert.deepEqual(replyLimits({}, 24, { BOTKINS_REPLIES_MAX: '16' }), { repliesMax: 16, auto: 24, defaults: { repliesMax: 16 } });
  assert.deepEqual(replyLimits({ repliesMax: 40 }, 24, { BOTKINS_REPLIES_MAX: '16' }).repliesMax, 40);
  assert.equal(replyLimits({}, 24, { BOTKINS_REPLIES_MAX: '500' }).repliesMax, 64, 'clamped');
  assert.equal(replyLimits({}, 24, { BOTKINS_REPLIES_MAX: '0' }).repliesMax, 2, 'clamped to 2: a reply can wait on another');
  for (const raw of ['', 'lots', '-3', '2.5']) assert.equal(replyLimits({}, 24, { BOTKINS_REPLIES_MAX: raw }).repliesMax, 24, JSON.stringify(raw));
  assert.equal(replyLimits({ repliesMax: 0 }, 24, {}).repliesMax, 24, 'a bad saved value falls back');
  assert.equal(replyLimitField(null), null);
  assert.equal(changeSettings({}, { repliesMax: 48 }).repliesMax, 48);
  assert.equal(Object.hasOwn(changeSettings({ repliesMax: 5 }, { repliesMax: null }), 'repliesMax'), false);
  for (const value of [0, 1, 65, 2.5, '4', true, undefined]) assert.throws(() => changeSettings({}, { repliesMax: value }), /Choose 2 to 64 replies at once, or Auto/);
});

// A host with a controlled clock and readings: each sample reads `loop` for the main thread.
function host({ cores = 8, gib = 32, turns, free = () => Infinity, hot = () => false } = {}) {
  let t = 0;
  const loop = { utilization: 0, delay: 0, starts: 0, stops: 0, start() { this.starts++; }, stop() { this.stops++; }, read() { return { utilization: this.utilization, delay: this.delay }; } };
  const work = new AgentWork({ cores, bytes: gib * GiB, free: () => free(), cpu: () => hot(), loop, now: () => t, turns });
  return { work, loop, tick(ms = 500) { t += ms; work.sample(); }, wait(seconds) { for (let i = 0; i < seconds * 2; i++) this.tick(); } };
}
const fill = async (work, n, background = false) => { const tasks = []; for (let i = 0; i < n; i++) { const task = {}; await work.acquire(task, 'turn', background); tasks.push(task); } return tasks; };

test('people keep a quarter of the turn slots that automation cannot take', async t => {
  const { work } = host({ turns: 8 });
  t.after(() => work.close());
  assert.equal(AgentWork.automationLimit(8), 6);
  assert.equal(AgentWork.automationLimit(2), 1);
  assert.equal(AgentWork.automationLimit(3), 2);
  const background = await fill(work, 6, true);
  const automatic = work.acquire({}, 'turn', true);
  await fill(work, 2);
  assert.deepEqual([work.status().running, work.status().waiting], [8, 1]);
  work.release(background[0]);
  await automatic;
});

test('the live limit starts at max(4, cores) and grows by one every 5 s only while turns wait', async t => {
  const h = host({ cores: 8 });
  t.after(() => h.work.close());
  assert.deepEqual([h.work.limit, h.work.ceiling], [8, 24]);
  await fill(h.work, 8);
  h.wait(30);
  assert.equal(h.work.limit, 8, 'nothing waits: no growth');
  const queued = [h.work.acquire({}, 'turn'), h.work.acquire({}, 'turn')];
  h.wait(4.5);
  assert.equal(h.work.limit, 9, 'one step on the first healthy sample, the next 5 s later');
  await queued[0];
  h.wait(5);
  assert.equal(h.work.limit, 10);
  await queued[1];
  h.wait(20);
  assert.equal(h.work.limit, 10, 'growth stops when the queue is empty');
  h.work.configure(9);
  assert.equal(h.work.limit, 9, 'a lower ceiling lowers the live limit at once');
});

test('memory pressure shrinks the limit below the running turns at once, holds 15 s, then grows back', async t => {
  let free = 32 * GiB;
  const h = host({ cores: 8, free: () => free });
  t.after(() => h.work.close());
  const running = await fill(h.work, 8);
  const next = h.work.acquire({}, 'turn');
  free = 100 * MiB;
  h.tick();
  assert.deepEqual([h.work.limit, h.work.status().signal, h.work.pressured], [5, 'memory', true]);
  h.tick();
  assert.equal(h.work.limit, 5, 'at most one step down per 2 s');
  h.wait(2);
  assert.equal(h.work.limit, 3);
  h.wait(10);
  assert.equal(h.work.limit, 2, 'never below 2: a turn can wait on another');
  for (const task of running.slice(0, 7)) h.work.release(task);
  await new Promise(setImmediate);
  assert.equal(h.work.status().waiting, 0, 'one running turn leaves room for the next even under pressure');
  await next;
  free = 32 * GiB;
  const after = h.work.acquire({}, 'turn');
  h.wait(14.5);
  assert.deepEqual([h.work.limit, h.work.status().waiting], [2, 1], 'held for 15 s after the last pressure');
  h.tick();
  assert.equal(h.work.limit, 3);
  await after;
});

test('one busy moment on the main thread is not pressure; 1.5 s of the last 5 s is', async t => {
  const h = host({ cores: 8 });
  t.after(() => h.work.close());
  await fill(h.work, 8);
  h.work.acquire({}, 'turn').catch(() => {});
  h.loop.utilization = 0.99;
  h.tick();
  h.tick();
  h.loop.utilization = 0.1;
  h.tick();
  assert.deepEqual([h.work.limit, h.work.status().signal], [8, 'main thread'], 'two busy samples: no growth, no shrinking');
  h.loop.delay = 400;
  h.tick();
  assert.equal(h.work.limit, 5, 'a third bad sample in the window shrinks it');
  h.loop.delay = 0;
  h.wait(2);
  assert.equal(h.work.status().signal, 'main thread', 'still in the window');
  h.wait(4);
  assert.equal(h.work.status().signal, null);
  h.loop.utilization = 0.8;
  h.tick();
  assert.equal(h.work.status().signal, 'main thread');
  assert.equal(h.work.pressured, false, 'busy enough to stop growth, not to shrink');
});

test('a sample after a suspended laptop or stalled timer starts the window again', async t => {
  const h = host({ cores: 8 });
  t.after(() => h.work.close());
  await fill(h.work, 8);
  h.loop.utilization = 0.99;
  h.tick(); h.tick();
  h.loop.utilization = 0;
  h.tick(60000);
  assert.equal(h.work.status().signal, null, 'a long gap with an idle loop is a suspension');
  h.loop.utilization = 0.99;
  h.tick();
  assert.equal(h.work.limit, 8, 'the two busy samples before the gap no longer count');
});

test('a saturated CPU stops growth and holds background turns after the first, never the person\'s', async t => {
  let hot = false;
  const h = host({ cores: 8, hot: () => hot });
  t.after(() => h.work.close());
  await fill(h.work, 2, true);
  hot = true;
  h.tick();
  assert.equal(h.work.status().signal, 'cpu');
  const background = h.work.acquire({}, 'turn', true);
  await fill(h.work, 6);
  const person = h.work.acquire({}, 'turn');
  h.wait(30);
  assert.deepEqual([h.work.limit, h.work.status().waiting], [8, 2], 'no growth while hot');
  hot = false;
  h.wait(5.5);
  await background;
  await person;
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
  const auto = ws.agentWork.auto;
  assert.equal(ws.agentWork.capacity.turn, ws.replyLimits().repliesMax);
  ws.setPreferences({ repliesMax: 3 });
  assert.equal(ws.agentWork.capacity.turn, 3);
  assert.deepEqual(ws.snapshot().replyLimits.repliesMax, 3);
  ws.setPreferences({ repliesMax: null });
  assert.equal(ws.agentWork.capacity.turn, ws.replyLimits().defaults.repliesMax);
  assert.equal(ws.replyLimits().auto, auto);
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
  const h = host({ cores: 8 });
  t.after(() => h.work.close());
  await fill(h.work, 8);
  h.tick(700);
  assert.deepEqual([h.work.status().signal, h.work.pressured], ['main thread', false], 'a timer 200 ms late stops growth');
  h.wait(3);
  h.loop.utilization = 1;
  h.tick(3000); h.tick(3000); h.tick(3000);
  assert.equal(h.work.limit, 5, 'three stalls of 2.5 s with a busy loop shrink the limit');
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
    ws.agentWork.signal = { name: 'memory', level: 2 };
    assert.equal(ws.turnIntent(task), 'Waiting for host capacity: memory is low');
    ws.agentWork.signal = { name: 'main thread', level: 1 };
    assert.equal(ws.turnIntent(task), 'Waiting for host capacity: Botkins is busy');
  } finally {
    ws.agentWork.waiting.delete(task);
  }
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
