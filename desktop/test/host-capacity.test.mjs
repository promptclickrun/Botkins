import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentWork } from '../desktop/agent-work.mjs';
import {
  autoReplies, availableMemory, cgroupCpus, hostCores, memoryReserve, parseDarwinPressure, replyLimitField, replyLimits,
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

test('people keep a quarter of the turn slots that automation cannot take', async t => {
  const work = new AgentWork({ cores: 8, bytes: 32 * GiB, free: () => Infinity, turns: 8 });
  t.after(() => work.close());
  assert.equal(AgentWork.automationLimit(8), 6);
  assert.equal(AgentWork.automationLimit(2), 1);
  assert.equal(AgentWork.automationLimit(3), 2);
  for (let n = 0; n < 6; n++) await work.acquire({}, 'turn', true);
  const automatic = work.acquire({}, 'turn', true);
  await work.acquire({}, 'turn');
  await work.acquire({}, 'turn');
  assert.deepEqual([work.status().running, work.status().waiting], [8, 1]);
  work.configure(12);
  await automatic;
  assert.equal(work.status().limits.turn, 12, 'a new limit applies to waiting work at once');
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
