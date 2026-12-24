import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { measure, pairedDeltas, readSample, sampler, summarize, unavailable } from "./metrics.mjs";

function snapshot(tick, hostBytes, engineBytes) {
  const cleanSharedMapping = 128;
  return readSample([
    `21 0 100 0 0 ${cleanSharedMapping + hostBytes} ${tick} ${tick} 0 0 0 0 ${hostBytes}`,
    `22 21 101 1 1 ${cleanSharedMapping + engineBytes} ${3 * tick} ${2 * tick} 0 0 0 0 ${engineBytes}`,
  ].join("\n"));
}

test("a turn shorter than the sample interval still records memory when the phone sees text", async () => {
  const phase = async host => {
    const rows = [snapshot(0, 12, 22), snapshot(1, host, 32), snapshot(2, 15, 20)];
    const { samples } = await measure(() => rows.shift(), 60_000, firstText => firstText());
    assert.equal(samples.length, 3);
    assert.equal(samples[1].firstText, true);
    const metrics = summarize(samples, true, 1);
    assert.equal(metrics.tree.footprintBytes.firstText, host + 32);
    assert.equal(metrics.host.footprintBytes.firstText, host);
    assert.equal(metrics.engine.footprintBytes.firstText, 32);
    return { name: "first-turn", width: 1, turns: [{}], metrics };
  };
  const [delta] = pairedDeltas([await phase(30)], [await phase(25)]);
  assert.equal(delta.metrics.tree.footprintBytes.firstText, -5);
});

test("idle CPU uses both counters and the actual elapsed time, even without turns", () => {
  const first = { ...snapshot(0, 10, 20), atMs: 750 };
  const last = { ...snapshot(60_000_000, 10, 20), atMs: 60_750 };
  const { tree, host, engine } = summarize([first, last], true);
  assert.equal(tree.cpuMs, 420);
  assert.equal(tree.cpuPercent, 0.7);
  assert.equal(host.cpuPercent, 0.2);
  assert.equal(engine.cpuPercent, 0.5);
  assert.equal(tree.cpuNsPerTurn, unavailable);
  assert.equal(summarize([first, first], true).tree.cpuPercent, unavailable);
  assert.equal(summarize([first, { ...last, processes: last.processes.slice(0, 1) }], true).tree.cpuPercent, unavailable);
});

test("footprint uses task charges, not the shared mapping present in both RSS values", () => {
  const samples = [snapshot(0, 10, 20), snapshot(3, 30, 40), snapshot(7, 20, 40), snapshot(10, 80, 120)];
  const { tree, host, engine } = summarize(samples, true, 2);
  assert.equal(samples[0].processes[0].rssBytes, 138);
  assert.equal(samples[0].processes[0].footprintBytes, 10);
  assert.deepEqual(tree.rssBytes, { first: 286, last: 456, peak: 456 });
  assert.deepEqual(tree.footprintBytes, { steadyMedian: 65, peak: 200 });
  assert.deepEqual(host.footprintBytes, { steadyMedian: 25, peak: 80 });
  assert.deepEqual(engine.footprintBytes, { steadyMedian: 40, peak: 120 });
  assert.equal(tree.cpuNsPerTurn, 35);
  assert.equal(host.cpuNsPerTurn, 10);
  assert.equal(engine.cpuNsPerTurn, 25);
  assert.equal(summarize(samples, true, 0).tree.cpuNsPerTurn, unavailable);
  assert.deepEqual(summarize(samples.slice(0, 2), true).tree.footprintBytes,
    { steadyMedian: unavailable, peak: 70 });
});

test("a missing or duplicate PID invalidates the snapshot instead of counting partial or repeated rows", () => {
  const root = "21 0 100 0 0 110 0 0 0 0 0 0 10";
  for (const repeated of [root, root.replace("100", "102")]) {
    const sample = readSample(`${root}\n${repeated}\n`);
    assert.equal(sample.complete, false);
    assert.equal(sample.processes.length, 1);
    assert.equal(summarize([sample], true).tree, unavailable);
  }
  const missing = readSample(`${root}\nunavailable\n`);
  assert.equal(missing.complete, false);
  assert.equal(summarize([readSample(root), missing], true, 1).tree, unavailable);
  assert.equal(summarize([readSample("")], true).tree, unavailable);
  assert.equal(summarize([readSample(root)], true).engine, unavailable);
});

test("an exited or reused PID leaves CPU per turn unavailable, even with usable memory samples", () => {
  const first = snapshot(1, 10, 20);
  const root = "21 0 100 0 0 110 2 2 0 0 0 0 10";
  for (const last of [root, `${root}\n22 21 102 1 1 130 10 10 0 0 0 0 30`]) {
    const { tree } = summarize([first, readSample(last)], true, 1);
    assert.equal(tree.counters, unavailable);
    assert.equal(tree.cpuNsPerTurn, unavailable);
    assert.notEqual(tree.footprintBytes.peak, unavailable);
  }
  const legacy = readSample("21 0 100 0 0 110 0 0 0 0 0 0");
  assert.equal(summarize([legacy], true).tree.footprintBytes, unavailable);
  assert.equal(summarize([legacy], true).tree.rssBytes.peak, 110);
});

test("paired deltas match phase names, preserve missing values, and use Rust minus JS", () => {
  const phase = (name, width, turns, tick, elapsedMs, p95FirstTextMs, p95CompleteMs) => ({
    name, width, turns, elapsedMs, p95FirstTextMs, p95CompleteMs,
    metrics: summarize([snapshot(0, 10, 20), snapshot(tick, tick, 20), snapshot(tick, tick, 30)], true, turns.length),
  });
  const js = [phase("warm", 1, [1, 2], 8, 40, 4, 20), phase("idle", 0, [], 2, 100, unavailable, unavailable)];
  const rust = [phase("idle", 0, [], 3, 100, unavailable, unavailable), phase("warm", 1, [1, 2], 4, 30, 5, 15)];
  const [warm, idle] = pairedDeltas(js, rust);
  assert.deepEqual(warm, {
    name: "warm", elapsedMs: -10, p95FirstTextMs: 1, p95CompleteMs: -5,
    metrics: {
      tree: { footprintBytes: { steadyMedian: -4, peak: -4 }, cpuNsPerTurn: -14, cpuPercent: unavailable },
      host: { footprintBytes: { steadyMedian: -4, peak: 0 }, cpuNsPerTurn: -4, cpuPercent: unavailable },
      engine: { footprintBytes: { steadyMedian: 0, peak: 0 }, cpuNsPerTurn: -10, cpuPercent: unavailable },
    },
  });
  assert.equal(idle.name, "idle");
  assert.equal(idle.p95CompleteMs, unavailable);
  assert.equal(idle.metrics.tree.cpuNsPerTurn, unavailable);
  assert.throws(() => pairedDeltas(js, [rust[1], rust[1]]), /unique phase names/);
  assert.throws(() => pairedDeltas(js, [rust[0], { ...rust[1], name: "soak" }]), /matching workloads/);
  assert.throws(() => pairedDeltas(js, [rust[0], { ...rust[1], turns: [1] }]), /matching workloads/);
});

test("the native sampler is explicitly unsupported outside macOS", { skip: process.platform === "darwin" }, () => {
  assert.throws(() => sampler("not-run", process.pid), /unsupported outside macOS/);
});

test("the native sampler reads footprint and RSS from a test-owned process", { skip: process.platform !== "darwin" }, async t => {
  const root = mkdtempSync("/private/tmp/bk-metrics-test-");
  const program = join(root, "proc-sample");
  t.after(() => {
    rmSync(program, { force: true });
    rmdirSync(root);
  });
  const source = fileURLToPath(new URL("./macos.c", import.meta.url));
  const env = { PATH: "/usr/bin:/bin", HOME: root, TMPDIR: root };
  const build = spawnSync("/usr/bin/clang", ["-O2", "-Wall", "-Wextra", "-Werror", source, "-o", program],
    { env, encoding: "utf8", timeout: 15_000 });
  assert.ifError(build.error);
  assert.equal(build.status, 0, build.stderr);

  const child = spawn(process.execPath, ["-e", `
    process.on("disconnect", () => {});
    while (process.cpuUsage().user < 75_000) Math.sqrt(Math.random());
    process.send(process.cpuUsage());
  `],
    { env, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  });
  const [usage] = await once(child, "message");
  const sample = sampler(program, child.pid);
  const first = sample(), second = sample();
  for (const { complete, processes } of [first, second]) {
    assert.equal(complete, true);
    assert.deepEqual(processes.map(({ pid, parent }) => [pid, parent]), [[child.pid, process.pid]]);
    assert.ok(processes[0].rssBytes > 0);
    assert.ok(processes[0].footprintBytes > 0);
  }
  assert.equal(first.processes[0].birth, second.processes[0].birth);
  // process.cpuUsage is in microseconds. Mach ticks are much shorter than a
  // nanosecond count on Apple Silicon and cannot be used without conversion.
  const cpu = first.processes[0].cpuUserNs + first.processes[0].cpuSystemNs;
  const reported = (usage.user + usage.system) * 1000;
  assert.ok(cpu >= reported * 0.98 && cpu <= reported * 1.5, "sampled CPU must agree with getrusage");
  const absent = sampler(program, 2_147_483_647)();
  assert.equal(absent.complete, false);
  assert.deepEqual(absent.processes, []);
  assert.equal(summarize([absent], true).tree, unavailable);
});
