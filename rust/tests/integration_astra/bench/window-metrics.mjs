// Electron has a process tree of its own in addition to the children of botkins-host.
// Preserve pid + birth time. A reused pid must never look like a drop in CPU usage.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { loadavg } from "node:os";
import { counterDeltas, readSample, unavailable } from "./metrics.mjs";

export const quiet = load => Number.isFinite(load) && load >= 0 && load < 10;
export const idleMs = 600_000;
const key = p => p.pid + ":" + p.birth;

export function checkSwitches(samples, count) {
  const start = samples.findIndex(sample => sample.phase === "first row");
  assert.ok(start >= 0);
  const sequence = samples.slice(start);
  const phases = ["first row"];
  for (let i = 1; i < count; i++) phases.push("open " + i, "first row " + i);
  phases.push("switched 0s", "switched 10s", "switched 30s");
  assert.deepEqual(sequence.map(sample => sample.phase), phases);
  for (const role of ["page", "workspace"]) {
    for (const sample of sequence) {
      assert.ok(sample[role]?.birth && sample[role].pid > 0);
      assert.equal(key(sample[role]), key(sequence[0][role]), role + " changed during " + sample.phase);
    }
  }
}

export function processRole(p, { pid, renderer, program, user }, command) {
  if (p.pid === renderer) return "page";
  if (p.pid === pid) return program ? "shell" : "workspace";
  if (p.engineExecutable) return "Next";
  if (p.engine) return "Next child";
  if (program && command.startsWith(program + " ") && command.includes(user)) {
    assert.doesNotMatch(command, /(?:^|\s)--incomplete(?:\s|$)/);
    return command.match(/ role (workspace|link|harness)\b/)?.[1] ??
      (command.includes(" run --shell") ? "supervisor" : "host helper");
  }
  if (/--type=gpu-process\b/.test(command)) return "GPU";
  if (/--utility-sub-type=network\./.test(command)) return "network";
  return "other helper";
}

export function desktopSampler(sample, pinned, ids, started) {
  const roles = new Map();
  return function record(phase) {
    const atMs = performance.now() - started;
    const load = loadavg()[0];
    const raw = execFileSync(sample, [String(ids.pid), pinned], { encoding: "utf8", timeout: 5000 });
    const { complete, processes } = readSample(raw);
    assert.ok(complete && processes[0]?.pid === ids.pid, "Incomplete application sample at " + phase);
    for (const p of processes) {
      if (!roles.has(key(p))) {
        const cmd = execFileSync("/bin/ps", ["-p", String(p.pid), "-o", "command="], { encoding: "utf8" });
        roles.set(key(p), processRole(p, ids, cmd));
      }
      p.role = roles.get(key(p));
      assert.ok(Number.isFinite(p.footprintBytes), "No physical footprint");
    }
    for (const role of ids.program ? ["page", "shell", "supervisor", "workspace", "link", "harness"] : ["page", "workspace"]) {
      assert.equal(processes.filter(p => p.role === role).length, 1, "Missing or duplicate " + role + " at " + phase);
    }
    return { phase, atMs, load, processes };
  };
}

export function resourcesBetween(before, after, during) {
  assert.ok(after.atMs > before.atMs);
  const points = [before, during, after].filter(Boolean).map(({ processes }) => {
    const rows = new Map(processes.map(p => [key(p), p]));
    assert.equal(rows.size, processes.length, "Duplicate process in desktop sample");
    return rows;
  });
  // Include even a child seen only mid-stream. Only a new process may start at zero.
  const ids = new Set(points.toReversed().flatMap(point => [...point.keys()]));
  return [...ids].map(id => {
    const history = points.map(point => point.get(id));
    const { role, pid } = history.find(Boolean);
    for (const p of history) if (p) assert.equal(p.role, role);
    const counters = counterDeltas(history.map(p => p ? [p] : []));
    const delta = counters === unavailable ? {} : counters;
    const known = value => Number.isSafeInteger(value) ? value : null;
    return {
      role, pid, cpuNs: known(delta.cpuUserNs + delta.cpuSystemNs),
      readBytes: known(delta.readBytes), writtenBytes: known(delta.writtenBytes),
      idleWakeups: known(delta.idleWakeups), interruptWakeups: known(delta.interruptWakeups),
    };
  });
}

export function summarizeDesktop(run) {
  const { screen, before, stream, after, idle, end } = run.desktop;
  assert.ok(run.firstScreenMs > 0 && run.firstScreenMs <= screen.atMs);
  assert.ok(run.firstTextMs > 0 && run.firstTextMs <= stream.atMs - before.atMs);
  for (const process of screen.processes) {
    if (!["page", "workspace", "shell", "harness", "supervisor", "link"].includes(process.role)) continue;
    for (const sample of [before, stream, after, idle, end]) {
      assert.ok(sample.processes.some(p => p.role === process.role && key(p) === key(process)), process.role + " restarted");
    }
  }
  assert.ok(after.atMs > stream.atMs && stream.atMs > before.atMs);
  assert.equal(run.requests, run.inputs.length);
  assert.ok(run.requests === 1 || run.requests === 2);
  assert.ok(run.inputs[0].history);
  if (run.requests === 2) assert.ok(run.inputs[1].summary);
  assert.equal(run.inputs.filter(input => input.prompt).length, 1);
  assert.ok(run.inputs.at(-1).prompt);
  assert.ok(run.suffixes >= 2);
  const engine = stream.processes.filter(p => p.engineExecutable);
  assert.equal(engine.length, 1, "The streamed turn must use the pinned Next executable");
  assert.ok(after.processes.some(p => key(p) === key(engine[0])), "Next exited within the turn");
  assert.ok(end.atMs - idle.atMs >= (run.rehearsal ? 1000 : idleMs));
  const readings = [...run.loads, ...Object.values(run.desktop).map(s => s.load)];
  if (!run.rehearsal) assert.ok(readings.every(quiet), "Load reached 10. Do not compare this run.");
  return {
    maxLoad: Math.max(...readings),
    firstScreenMs: run.firstScreenMs,
    firstTextMs: run.firstTextMs,
    footprint: screen.processes.map(({ role, pid, footprintBytes }) => ({ role, pid, footprintBytes })),
    turn: resourcesBetween(before, after, stream), idle: resourcesBetween(idle, end), idleMs: end.atMs - idle.atMs,
  };
}
