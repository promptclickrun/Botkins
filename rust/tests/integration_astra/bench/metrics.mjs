import { spawnSync } from "node:child_process";

export const unavailable = "unavailable";
const counters = ["cpuUserNs", "cpuSystemNs", "readBytes", "writtenBytes", "idleWakeups", "interruptWakeups"];
const groups = ["tree", "host", "engine"];
const unsigned = value => /^\d+$/.test(value ?? "") && Number.isSafeInteger(Number(value));
const numeric = value => Number.isFinite(value) && value >= 0;
const uniquePids = rows => new Set(rows.map(row => row.pid)).size === rows.length;

export function readSample(output) {
  const processes = [];
  const pids = new Set();
  let complete = true;
  for (const line of output.trim().split("\n")) {
    const [pidText, parent, birth, inEngine, engineExecutable, rssBytes, ...values] = line.split(" ");
    const pid = Number(pidText);
    if (![counters.length, counters.length + 1].includes(values.length) || !/^\d+$/.test(birth ?? "") ||
      ![inEngine, engineExecutable].every(flag => flag === "0" || flag === "1") ||
      ![pidText, parent, rssBytes, ...values].every(unsigned) || pid <= 0 || pids.has(pid)) {
      complete = false;
      continue;
    }
    pids.add(pid);
    processes.push({
      pid, parent: Number(parent), birth, engine: inEngine === "1", engineExecutable: engineExecutable === "1",
      rssBytes: Number(rssBytes), ...Object.fromEntries(counters.map((name, i) => [name, Number(values[i])])),
      footprintBytes: values.length > counters.length ? Number(values.at(-1)) : unavailable,
    });
  }
  return { complete, processes };
}

export function sampler(program, pid, engine, since = performance.now()) {
  if (process.platform !== "darwin") throw new Error("Process resource sampling is unsupported outside macOS.");
  return () => {
    const atMs = performance.now() - since;
    const result = spawnSync(program, [String(pid), ...(engine ? [engine] : [])], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1_000,
    });
    const sample = result.status === 0 ? readSample(result.stdout) : { complete: false, processes: [] };
    return { atMs, ...sample, complete: sample.complete && sample.processes[0]?.pid === pid };
  };
}

const key = process => `${process.pid}:${process.birth}`;
const total = (rows, field) => rows.reduce((sum, row) => sum + row[field], 0);

export function counterDeltas(points) {
  if (points.length < 2) return unavailable;
  const deltas = Object.fromEntries(counters.map(name => [name, 0]));
  for (let i = 1; i < points.length; i++) {
    const next = new Map(points[i].map(process => [key(process), process]));
    const previous = new Map(points[i - 1].map(process => [key(process), process]));
    // A vanished process's last counters are unknown. Never report sampled survivors as the tree total.
    if ([...previous.keys()].some(id => !next.has(id))) return unavailable;
    for (const [id, process] of next) {
      for (const name of counters) {
        const start = previous.has(id) ? previous.get(id)[name] : 0;
        if (!numeric(start) || !numeric(process[name])) {
          deltas[name] = unavailable;
          continue;
        }
        const increment = process[name] - start;
        const delta = deltas[name] + increment;
        deltas[name] = increment >= 0 && Number.isSafeInteger(delta) ? delta : unavailable;
      }
    }
  }
  return deltas;
}

function median(values) {
  if (!values.length) return unavailable;
  const sorted = values.sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function group(samples, match, completedTurns) {
  const points = samples.map(sample => sample.processes.filter(match));
  if (!points.some(rows => rows.length)) return unavailable;
  const rss = points.map(rows => total(rows, "rssBytes"));
  const deltas = counterDeltas(points);
  const { cpuUserNs, cpuSystemNs } = deltas === unavailable ? {} : deltas;
  const cpuNs = cpuUserNs + cpuSystemNs;
  const elapsedMs = samples.at(-1).atMs - samples[0].atMs;
  const cpuMs = Number.isSafeInteger(cpuNs) ? cpuNs / 1e6 : unavailable;
  let footprintBytes = unavailable;
  if (points.every(rows => rows.every(row => numeric(row.footprintBytes)))) {
    // macOS charges footprint to tasks; this is not a unique-page inventory or an RSS sum.
    const footprint = points.map(rows => total(rows, "footprintBytes"));
    footprintBytes = { steadyMedian: median(footprint.slice(1, -1)), peak: Math.max(...footprint) };
    const visible = samples.findIndex(sample => sample.firstText);
    if (visible >= 0) footprintBytes.firstText = footprint[visible];
  }
  return {
    rssBytes: { first: rss[0], last: rss.at(-1), peak: Math.max(...rss) },
    footprintBytes,
    counters: deltas,
    cpuMs,
    // A whole core for the complete window is 100%, including on multi-core hosts.
    cpuPercent: numeric(cpuMs) && numeric(elapsedMs) && elapsedMs > 0 ? cpuMs * 100 / elapsedMs : unavailable,
    cpuNsPerTurn: Number.isSafeInteger(cpuNs) &&
      Number.isSafeInteger(completedTurns) && completedTurns > 0 ? cpuNs / completedTurns : unavailable,
  };
}

export function summarize(samples, hasFixtureEngine, completedTurns = 0) {
  if (!samples.length || samples.some(sample => !sample.complete || !uniquePids(sample.processes))) {
    return { tree: unavailable, host: unavailable, engine: unavailable };
  }
  return {
    tree: group(samples, () => true, completedTurns),
    host: hasFixtureEngine ? group(samples, process => !process.engine, completedTurns) : unavailable,
    engine: hasFixtureEngine ? group(samples, process => process.engine, completedTurns) : unavailable,
  };
}

export function pairedDeltas(jsPhases, rustPhases) {
  const byName = new Map(rustPhases.map(phase => [phase.name, phase]));
  if (new Set(jsPhases.map(phase => phase.name)).size !== jsPhases.length ||
    byName.size !== rustPhases.length || jsPhases.length !== rustPhases.length) {
    throw new Error("Paired resource deltas require the same unique phase names.");
  }
  const delta = (js, rust) => numeric(js) && numeric(rust) ? rust - js : unavailable;
  return jsPhases.map(js => {
    const rust = byName.get(js.name);
    if (!rust || rust.width !== js.width || rust.turns?.length !== js.turns?.length) {
      throw new Error(`Paired resource deltas require matching workloads for ${js.name}.`);
    }
    return {
      name: js.name,
      elapsedMs: delta(js.elapsedMs, rust.elapsedMs),
      p95FirstTextMs: delta(js.p95FirstTextMs, rust.p95FirstTextMs),
      p95CompleteMs: delta(js.p95CompleteMs, rust.p95CompleteMs),
      metrics: Object.fromEntries(groups.map(name => {
        const left = js.metrics?.[name], right = rust.metrics?.[name];
        return [name, {
          footprintBytes: {
            steadyMedian: delta(left?.footprintBytes?.steadyMedian, right?.footprintBytes?.steadyMedian),
            peak: delta(left?.footprintBytes?.peak, right?.footprintBytes?.peak),
            ...(js.name === "first-turn" && { firstText: delta(left?.footprintBytes?.firstText, right?.footprintBytes?.firstText) }),
          },
          cpuNsPerTurn: delta(left?.cpuNsPerTurn, right?.cpuNsPerTurn),
          cpuPercent: delta(left?.cpuPercent, right?.cpuPercent),
        }];
      })),
    };
  });
}

export function p95(samples) {
  if (!samples.length) return unavailable;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.95) - 1];
}

export async function measure(sample, sampleMs, work, start = sample()) {
  const samples = [start];
  const began = performance.now();
  const timer = setInterval(() => samples.push(sample()), sampleMs);
  try {
    const result = await work(() => samples.push({ ...sample(), firstText: true }));
    const elapsedMs = performance.now() - began;
    samples.push(sample());
    return { elapsedMs, samples, result };
  } finally {
    clearInterval(timer);
  }
}
