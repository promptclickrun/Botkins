// Run the short replay on a developer machine. The sustained mode is explicitly
// for a disposable isolated Linux host and never runs from the test suite.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Compute } from "../desktop/compute/host.mjs";
import { gateway, load, processes } from "../desktop/compute/system.mjs";
import { supervise } from "../desktop/compute/supervise.mjs";

const sustained = process.argv.includes("--linux-validation");
const linux = process.platform === "linux";
if (sustained && !linux) throw new Error("Sustained replay needs an isolated Linux host.");
const suites = 3, workers = sustained ? 7 : 2, files = sustained ? 28 : 4;
const cores = Math.min(load().cores, sustained ? 8 : 3);
if (sustained && cores < 8) throw new Error("Use an isolated Linux host with eight effective CPUs.");
const cpuPerFile = sustained ? 2400 : 30;
const mean = values => values.length ? values.reduce((a,b) => a+b, 0) / values.length : null;
const p95 = values => values.sort((a,b) => a-b)[Math.ceil(values.length * .95)-1];
const run = promisify(execFile);
const psi = () => {
  try { return Number(readFileSync("/proc/pressure/cpu", "utf8").match(/^some .*total=(\d+)/m)[1]); }
  catch { return null; }
};
const dir = mkdtempSync(join(tmpdir(), "botkins-replay-"));
const env = { HOME: dir, PATH: dirname(process.execPath) + ":/usr/bin:/bin" };
const delegated = sustained && process.argv.includes("--delegated");
const isolation = delegated ? gateway() : { mode: "Process supervision" };
const host = new Compute(dir, { ...isolation, sample: () => ({ ...load(), cores }) });
const targets = Array.from({length: suites}, (_, i) => {
  const cwd = join(dir, "checkout-" + i);
  mkdirSync(cwd);
  const names = Array.from({length: files}, (_, n) => {
    const file = n + ".test.mjs";
    writeFileSync(join(cwd,file), `import {writeFileSync} from "node:fs";
      const start = process.cpuUsage();
      let sum = ${i}, cpu;
      do {
        for (let n=0; n < 10000; n++) sum = (sum * 31 + n) % 100000007;
        cpu = process.cpuUsage(start);
      } while (cpu.user + cpu.system < ${cpuPerFile * 1000});
      const total = process.cpuUsage();
      writeFileSync("${file}.receipt", JSON.stringify({ tree: ${i}, cpu: total.user + total.system, sum }));`);
    return file;
  });
  return { cwd, names, bot: String(i) };
});

async function phase(name) {
  const start = performance.now();
  const cpu = process.cpuUsage(), before = psi();
  const latency = [], runnable = [], pressures = [], makespans = [];
  let measuring = true;
  // Timer dispatch overrun plus the host's next interactive event-loop turn.
  const interactivity = (async () => {
    while (measuring) {
      const due = performance.now() + 10;
      await delay(10);
      await new Promise(resolve => setImmediate(resolve));
      latency.push(Math.max(0, performance.now() - due));
    }
  })();
  const monitor = (async () => {
    while (measuring) {
      const sample = load();
      if (sample.pressure != null) pressures.push(sample.pressure);
      runnable.push(sample.runnable ?? (await processes()).filter(p => p.running).length);
      await delay(100);
    }
  })();
  let workerCpu = 0;
  try {
    if (name === "unloaded") await delay(sustained ? 3000 : 800);
    else await Promise.all(targets.map(async ({ cwd, names, bot }) => {
      const args = ["--test", "--test-concurrency=" + workers, ...names];
      if (name === "baseline") await run(process.execPath, args, { cwd, env, timeout: 180000 });
      else {
        const result = await supervise(host, { bot, cwd, env, file: process.execPath, args, timeoutMs: 180000 });
        assert.equal(result.code, 0);
      }
      makespans.push(performance.now() - start);
      for (const file of names) {
        const receipt = join(cwd, file + ".receipt");
        const row = JSON.parse(readFileSync(receipt));
        assert.equal(row.tree, Number(bot));
        workerCpu += row.cpu;
        rmSync(receipt);
      }
    }));
  } finally { measuring = false; }
  const wallMs = performance.now() - start, delta = process.cpuUsage(cpu), after = psi();
  await Promise.all([interactivity, monitor]);
  return { name, wallMs, makespans, workerCpuSec: workerCpu / 1e6, controllerCpuSec: (delta.user + delta.system) / 1e6,
    runnableMean: mean(runnable), runnablePeak: Math.max(...runnable), psiSomeAvg10Mean: mean(pressures),
    psiSomePercent: before == null || after == null ? null : (after - before) / (wallMs * 10),
    interactiveP95Ms: p95(latency), probes: latency.length };
}
try {
  // Validate captured inputs once before either timed phase. Real test suites
  // always run independently, including when their relative names coincide.
  for (const { cwd, names } of targets) {
    const job = { cwd, mode: "module", source: readFileSync(join(cwd, names[0])) };
    assert.deepEqual(await Promise.all([host.verification.check(job), host.verification.check(job)]), [0, 0]);
  }
  const unloaded = await phase("unloaded");
  const baseline = await phase("baseline");
  if (sustained) await delay(30000); // Let the baseline's avg10 decay.
  const scheduled = await phase("scheduled");
  const jobs = host.view().jobs.filter(job => job.kind === "test");
  if (delegated) {
    assert.equal(isolation.mode, "Weighted groups");
    assert.ok(jobs.every(job => job.scope === true));
  }
  assert.equal(jobs.length, suites);
  assert.ok(jobs.every(job => job.state === "finished" && job.files.completed === files));
  assert.equal(new Set(jobs.map(j => j.worktree)).size, suites);
  console.log(JSON.stringify({ platform: process.platform, node: process.version, cores, workers, suites, files, cpuPerFile,
    isolation: isolation.mode, grants: jobs.map(j => j.workers), unloaded, baseline, scheduled,
    interactiveRatio: scheduled.interactiveP95Ms / unloaded.interactiveP95Ms }, null, 2));
} finally { host.close(); rmSync(dir, { recursive: true, force: true }); }
