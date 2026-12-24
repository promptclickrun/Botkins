import { accessSync, constants, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { buildMacTools, isolatedEnv, requireBench } from "./bench/macos.mjs";
import { sampler, summarize, unavailable } from "./bench/metrics.mjs";

const sampleIntervalMs = 1_000;
const maxDurationMs = 300_000;
const matches = {
  tree: () => true,
  host: row => !row.engine,
  engine: row => row.engine,
};
const identity = ({ pid, birth, parent, engine, engineExecutable }) => ({ pid, birth, parent, engine, engineExecutable });
const key = ({ pid, birth }) => `${pid}:${birth}`;

function processChanges(samples) {
  const changes = [];
  let previous, fromSample;
  for (const [toSample, sample] of samples.entries()) {
    if (!sample.complete) continue;
    const next = new Map(sample.processes.map(row => [key(row), identity(row)]));
    if (previous) {
      const appeared = [...next].filter(([id]) => !previous.has(id)).map(([, row]) => row);
      const disappeared = [...previous].filter(([id]) => !next.has(id)).map(([, row]) => row);
      const changed = [];
      for (const [id, after] of next) {
        const before = previous.get(id);
        if (before && (before.parent !== after.parent || before.engine !== after.engine ||
          before.engineExecutable !== after.engineExecutable)) changed.push({ before, after });
      }
      if (appeared.length || disappeared.length || changed.length) {
        changes.push({ fromSample, toSample, appeared, disappeared, changed });
      }
    }
    previous = next;
    fromSample = toSample;
  }
  return changes;
}

function memoryRange(points, field, summary) {
  if (summary === unavailable) return unavailable;
  const totals = points.map(rows => rows.reduce((sum, row) => sum + row[field], 0));
  if (!totals.every(value => Number.isSafeInteger(value) && value >= 0)) return unavailable;
  return { ...summary, first: totals[0], last: totals.at(-1), min: Math.min(...totals) };
}

function idleMetrics(metric, samples, match, elapsedMs) {
  if (metric === unavailable) return unavailable;
  const points = samples.map(sample => sample.processes.filter(match));
  const initial = new Set(points[0].map(key));
  const stable = points.every(rows => rows.length === initial.size && rows.every(row => initial.has(key(row))));
  // A new member's pre-observation counters cannot be distinguished from interval work.
  const counters = stable && metric.counters !== unavailable ? metric.counters : {};
  const {
    cpuUserNs = unavailable, cpuSystemNs = unavailable, readBytes = unavailable, writtenBytes = unavailable,
    idleWakeups = unavailable, interruptWakeups = unavailable,
  } = counters;
  const cpuNs = cpuUserNs + cpuSystemNs;
  return {
    rssBytes: memoryRange(points, "rssBytes", metric.rssBytes),
    footprintBytes: memoryRange(points, "footprintBytes", metric.footprintBytes),
    cpu: {
      userNs: cpuUserNs, systemNs: cpuSystemNs,
      oneCorePercent: Number.isSafeInteger(cpuNs) ? cpuNs / (elapsedMs * 10_000) : unavailable,
    },
    io: { readBytes, writtenBytes },
    wakeups: {
      idleWakeups, interruptWakeups,
      attribution: idleWakeups > 0 || interruptWakeups > 0 ? "unexplained" :
        idleWakeups === 0 && interruptWakeups === 0 ? "none-observed" : unavailable,
    },
  };
}

// The caller owns the supervised process and the idle point. The engine is already version-validated.
export async function observeIdle({ root, pid, engine, durationMs = 60_000 }) {
  requireBench(process.platform === "darwin", "Idle resource sampling requires macOS.");
  requireBench(Number.isInteger(pid) && pid > 1 && pid <= 2_147_483_647 && pid !== process.pid,
    "Idle sampling requires a supervised child PID.");
  requireBench(Number.isSafeInteger(durationMs) && durationMs >= sampleIntervalMs && durationMs <= maxDurationMs,
    `Idle duration must be an integer from ${sampleIntervalMs} to ${maxDurationMs} ms.`);
  requireBench(typeof engine === "string" && isAbsolute(engine), "Idle sampling requires an absolute pinned engine path.");
  engine = realpathSync(engine);
  requireBench(statSync(engine).isFile(), "The pinned engine must be an executable file.");
  accessSync(engine, constants.X_OK);

  root = realpathSync(root);
  const directory = statSync(root);
  requireBench(directory.isDirectory() && directory.uid === process.getuid() && (directory.mode & 0o077) === 0,
    "Idle sampling requires a private directory owned by the driver.");
  accessSync(root, constants.W_OK | constants.X_OK);

  const toolsRoot = mkdtempSync(join(root, "idle-tools-"));
  try {
    const { sample: program } = buildMacTools(toolsRoot, isolatedEnv(toolsRoot));
    const since = performance.now();
    const sample = sampler(program, pid, engine, since);
    const samples = [sample()];
    const start = samples[0].atMs;
    let target = sampleIntervalMs;
    while (samples.at(-1).atMs - start < durationMs) {
      let remaining;
      while ((remaining = since + start + target - performance.now()) > 0) await sleep(Math.ceil(remaining));
      samples.push(sample());
      const next = (Math.floor((performance.now() - since - start) / sampleIntervalMs) + 1) * sampleIntervalMs;
      target = Math.min(next, durationMs);
    }

    const rootRow = ({ processes: [row] }) => row?.pid === pid && row.parent === process.pid ? row : null;
    const baseline = rootRow(samples[0]);
    const missingSnapshots = [];
    const engines = new Map();
    for (const [index, snapshot] of samples.entries()) {
      const row = rootRow(snapshot);
      const reason = !row ? "root identity unavailable" :
        !baseline ? "baseline root identity unavailable" :
        row.birth !== baseline.birth ? "root birth changed" :
        row.engine ? "root is the pinned engine" :
        !snapshot.complete ? "incomplete snapshot" : null;
      if (reason) missingSnapshots.push({ index, atMs: snapshot.atMs, reason });
      else for (const member of snapshot.processes) {
        if (member.engineExecutable) engines.set(key(member), identity(member));
      }
    }

    const elapsedMs = samples.at(-1).atMs - start;
    const metrics = summarize(missingSnapshots.length ? [] : samples, true);
    return {
      summary: {
        requestedDurationMs: durationMs, elapsedMs, sampleIntervalMs,
        root: { pid, birth: baseline?.birth ?? unavailable },
        engine: {
          status: engines.size ? "observed" : missingSnapshots.length ? unavailable : "not-observed",
          identities: [...engines.values()],
        },
        missingSnapshots,
        identityChanges: processChanges(samples),
        metrics: Object.fromEntries(Object.entries(matches).map(([name, match]) =>
          [name, idleMetrics(metrics[name], samples, match, elapsedMs)])),
        limitations: [
          "Short-lived processes may run entirely between samples. Memory ranges cover sampled points only.",
          "RSS sums can count shared pages more than once. Footprint is the sum of macOS task charges.",
          "I/O covers disk bytes, not network traffic. Wakeup counts do not identify their cause or establish an energy threshold.",
        ],
      },
      samples,
    };
  } finally {
    rmSync(toolsRoot, { recursive: true, force: true });
  }
}
