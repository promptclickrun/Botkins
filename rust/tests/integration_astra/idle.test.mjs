import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { isolatedEnv } from "./bench/macos.mjs";
import { observeIdle } from "./idle.mjs";

const engine = "/bin/bash";
const onMac = { skip: process.platform !== "darwin", timeout: 25_000 };

const directory = () => mkdtempSync("/private/tmp/bk-idle-test-");
const cleanup = root => rmSync(root, { recursive: true, force: true });

async function fixture(t) {
  const root = directory();
  let host, exited;
  t.after(async () => {
    try {
      if (host?.connected) host.disconnect();
      await exited;
    } finally {
      cleanup(root);
    }
  });
  host = spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    const script = '/bin/sleep 120 & worker=$!; echo "$worker"; read -r line; kill "$worker"; wait "$worker"';
    const engine = spawn(${JSON.stringify(engine)}, ["--noprofile", "--norc", "-c", script],
      { stdio: ["pipe", "pipe", "ignore"] });
    engine.stdout.once("data", data => process.send({ engine: engine.pid, worker: Number(data) }));
    const stop = () => engine.stdin.end();
    process.on("message", stop);
    process.on("disconnect", stop);
  `], { cwd: root, env: isolatedEnv(root), stdio: ["ignore", "ignore", "ignore", "ipc"] });
  exited = once(host, "exit");
  const [pids] = await Promise.race([
    once(host, "message"),
    exited.then(([code, signal]) => { throw new Error(`Synthetic host exited: ${code ?? signal}`); }),
  ]);
  return { root, pid: host.pid, engine, host, pids };
}

test("validates the PID, bounded duration, pinned path and private directory before building", onMac, async t => {
  const root = directory();
  t.after(() => cleanup(root));
  const input = { root, pid: 42, engine };
  await assert.rejects(observeIdle({ ...input, pid: process.pid }), /supervised child PID/);
  await assert.rejects(observeIdle({ ...input, durationMs: 999 }), /integer from 1000 to 300000/);
  await assert.rejects(observeIdle({ ...input, durationMs: 300_001 }), /integer from 1000 to 300000/);
  await assert.rejects(observeIdle({ ...input, durationMs: 1_000.5 }), /integer from 1000 to 300000/);
  await assert.rejects(observeIdle({ ...input, engine: "bash" }), /absolute pinned engine path/);
  await assert.rejects(observeIdle({ ...input, engine: root }), /executable file/);
  const shared = join(root, "shared");
  mkdirSync(shared, { mode: 0o755 });
  await assert.rejects(observeIdle({ ...input, root: shared }), /private directory/);
  assert.deepEqual(readdirSync(root), ["shared"]);
});

test("observes a stable synthetic host and pinned engine subtree without calling either", onMac, async t => {
  const { root, pid, pids } = await fixture(t);
  const observation = await observeIdle({ root, pid, engine, durationMs: 2_000 });
  assert.deepEqual(observation, JSON.parse(JSON.stringify(observation)));
  const { summary, samples } = observation;
  assert.equal(summary.requestedDurationMs, 2_000);
  assert.ok(summary.elapsedMs >= 2_000);
  assert.equal(summary.elapsedMs, samples.at(-1).atMs - samples[0].atMs);
  assert.ok(samples.length >= 2);
  assert.deepEqual(summary.missingSnapshots, []);
  assert.deepEqual(summary.identityChanges, []);
  assert.deepEqual(summary.root, { pid, birth: samples[0].processes[0].birth });
  assert.equal(summary.engine.status, "observed");
  assert.deepEqual(summary.engine.identities.map(row => row.pid), [pids.engine]);
  assert.deepEqual(samples[0].processes.map(row => [row.pid, row.engine, row.engineExecutable]),
    [[pid, false, false], [pids.engine, true, true], [pids.worker, true, false]]);

  const { tree, host, engine: engineMetrics } = summary.metrics;
  assert.equal(tree.footprintBytes.first, host.footprintBytes.first + engineMetrics.footprintBytes.first);
  const footprint = samples.map(sample => sample.processes[0].footprintBytes);
  assert.ok(host.footprintBytes.first > 0);
  assert.equal(host.footprintBytes.last, footprint.at(-1));
  assert.equal(host.footprintBytes.min, Math.min(...footprint));
  assert.equal(host.footprintBytes.peak, Math.max(...footprint));
  const first = samples[0].processes[0], last = samples.at(-1).processes[0];
  assert.equal(host.cpu.userNs, last.cpuUserNs - first.cpuUserNs);
  assert.equal(host.cpu.systemNs, last.cpuSystemNs - first.cpuSystemNs);
  assert.equal(host.io.readBytes, last.readBytes - first.readBytes);
  assert.equal(host.io.writtenBytes, last.writtenBytes - first.writtenBytes);
  assert.equal(host.wakeups.idleWakeups, last.idleWakeups - first.idleWakeups);
  assert.equal(host.wakeups.interruptWakeups, last.interruptWakeups - first.interruptWakeups);
  assert.equal(host.wakeups.attribution,
    host.wakeups.idleWakeups || host.wakeups.interruptWakeups ? "unexplained" : "none-observed");
  assert.deepEqual(readdirSync(root).sort(), ["home", "tmp"]);
});

test("keeps memory ranges but withholds counters when engine identities disappear", onMac, async t => {
  const { root, pid, host, pids } = await fixture(t);
  const observing = observeIdle({ root, pid, engine, durationMs: 2_000 });
  host.send("stop engine");
  const { summary } = await observing;
  assert.deepEqual(summary.missingSnapshots, []);
  assert.deepEqual(summary.identityChanges.flatMap(change => change.disappeared.map(row => row.pid)).sort(),
    [pids.engine, pids.worker].sort());
  for (const group of [summary.metrics.tree, summary.metrics.engine]) {
    assert.ok(group.footprintBytes.peak > 0);
    assert.equal(group.cpu.oneCorePercent, "unavailable");
    assert.deepEqual(group.io, { readBytes: "unavailable", writtenBytes: "unavailable" });
    assert.equal(group.wakeups.attribution, "unavailable");
  }
  assert.equal(typeof summary.metrics.host.cpu.userNs, "number");
});

test("distinguishes a pinned executable not observed in the tree from zero engine usage", onMac, async t => {
  const { root, pid } = await fixture(t);
  const { summary } = await observeIdle({ root, pid, engine: "/bin/cat", durationMs: 1_000 });
  assert.deepEqual(summary.engine, { status: "not-observed", identities: [] });
  assert.deepEqual(summary.metrics.host, summary.metrics.tree);
  assert.equal(summary.metrics.engine, "unavailable");
});

test("retains a missing snapshot and does not claim metrics after the supervised root exits", onMac, async t => {
  const { root, pid, host } = await fixture(t);
  const observing = observeIdle({ root, pid, engine, durationMs: 1_000 });
  host.disconnect();
  const { summary, samples } = await observing;
  assert.equal(samples[0].complete, true);
  assert.equal(samples.at(-1).complete, false);
  assert.deepEqual(samples.at(-1).processes, []);
  assert.equal(summary.missingSnapshots.at(-1).reason, "root identity unavailable");
  assert.deepEqual(summary.metrics, { tree: "unavailable", host: "unavailable", engine: "unavailable" });
});
