import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, openSync, readdirSync, readFileSync, realpathSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { summarizeDesktop } from "./window-metrics.mjs";

export function fileDigest(file, block = Buffer.allocUnsafe(256 * 1024)) {
  const hash = createHash("sha256");
  const fd = openSync(file, "r");
  try {
    let read;
    while ((read = readSync(fd, block)) > 0) hash.update(block.subarray(0, read));
    return hash.digest("hex");
  } finally { closeSync(fd); }
}

export function readTrials(dir, files) {
  return files.map(({ file, sha256 }) => {
    const raw = readFileSync(join(dir, file));
    assert.equal(createHash("sha256").update(raw).digest("hex"), sha256, "Trial changed after capture");
    return JSON.parse(raw.toString("utf8"));
  });
}

// Hash bytes and relative names in stable order. A renderer rebuild can replace a
// chunk without touching index.html. Follow framework aliases only once.
export function buildDigest(root, inputs) {
  const hash = createHash("sha256");
  const block = Buffer.allocUnsafe(256 * 1024);
  const visited = new Map();
  function visit(name) {
    const file = realpathSync(join(root, name));
    if (visited.has(file)) {
      hash.update(JSON.stringify([name, "alias", visited.get(file)]) + "\n");
      return;
    }
    visited.set(file, name);
    const info = statSync(file);
    if (info.isDirectory()) {
      for (const child of readdirSync(file).sort()) visit(join(name, child));
    } else {
      assert.ok(info.isFile(), "Unexpected build input " + name);
      hash.update(JSON.stringify([name, fileDigest(file, block)]) + "\n");
    }
  }
  for (const input of inputs.toSorted()) visit(input);
  return hash.digest("hex");
}

export function plan(count = 3) {
  assert.ok(Number.isSafeInteger(count) && count > 0, "Pass a positive integer for --pairs");
  return Array.from({ length: count }, (_, i) => (i % 2 ? ["rust", "js"] : ["js", "rust"])
    .map(host => ({ pair: i + 1, host }))).flat();
}

const metrics = {
  firstScreenMs: "First screen (ms)", firstTextMs: "First text (ms)",
  screenMB: "First screen, tree (MB)", pageMB: "First screen, renderer (MB)",
  turnCpuMs: "Turn, tree (CPU ms)", idleCpuMs: "Idle, tree (CPU ms)",
  pageTurnCpuMs: "Turn, renderer (CPU ms)", pageIdleCpuMs: "Idle, renderer (CPU ms)",
  nextTurnCpuMs: "Turn, Next and children (CPU ms)", nextIdleCpuMs: "Idle, Next and children (CPU ms)",
};

function totals(s) {
  const sum = (rows, field, keep = () => true) => {
    const values = rows.filter(keep).map(row => row[field]);
    return values.length && values.every(Number.isFinite) ? values.reduce((a, b) => a + b, 0) / 1e6 : null;
  };
  const page = row => row.role === "page";
  const engine = row => row.role === "Next" || row.role === "Next child";
  return {
    firstScreenMs: s.firstScreenMs, firstTextMs: s.firstTextMs,
    screenMB: sum(s.footprint, "footprintBytes"), pageMB: sum(s.footprint, "footprintBytes", page),
    turnCpuMs: sum(s.turn, "cpuNs"), idleCpuMs: sum(s.idle, "cpuNs"),
    pageTurnCpuMs: sum(s.turn, "cpuNs", page), pageIdleCpuMs: sum(s.idle, "cpuNs", page),
    nextTurnCpuMs: sum(s.turn, "cpuNs", engine), nextIdleCpuMs: sum(s.idle, "cpuNs", engine),
  };
}

function spread(values) {
  if (!values.every(Number.isFinite)) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return { median, min: sorted[0], max: sorted.at(-1) };
}

const byMetric = compute => Object.fromEntries(Object.keys(metrics).map(key => [key, compute(key)]));

export function checkTrials(trials, count, builds, check) {
  const expected = plan(count);
  assert.equal(trials.length, expected.length, "Missing or extra desktop trial");
  assert.match(builds.revision, /^[0-9a-f]{40}$/);
  for (const name of ["js", "rust", "engine", "electron", "fixture"]) {
    assert.match(builds[name].sha256, /^[0-9a-f]{64}$/);
  }
  for (const name of ["js", "rust"]) assert.match(builds[name].revision, /^[0-9a-f]{40}$/);
  for (const [i, { host, pair }] of expected.entries()) {
    const run = trials[i];
    assert.equal(run.host, host);
    assert.equal(run.pair, pair);
    assert.equal(run.rehearsal, check);
    assert.equal(run.mode, check ? "small" : "full");
    assert.deepEqual(run.builds, builds, "A build or revision changed");
    assert.deepEqual(run.seed, trials[0].seed);
    assert.deepEqual(run.inputs, trials[0].inputs, "Different summary or history");
    assert.deepEqual(run.summary, summarizeDesktop(run));
    const births = new Map();
    for (const sample of Object.values(run.desktop)) {
      for (const p of sample.processes) {
        if (births.has(p.pid)) assert.equal(births.get(p.pid), p.birth, "PID reused across phases");
        births.set(p.pid, p.birth);
      }
    }
  }
  if (check) return { kind: "rehearsal" };
  const pairs = [];
  for (let i = 0; i < trials.length; i += 2) {
    const [a, b] = trials.slice(i, i + 2);
    const js = totals((a.host === "js" ? a : b).summary);
    const rust = totals((a.host === "rust" ? a : b).summary);
    const difference = byMetric(key => js[key] === null || rust[key] === null ? null : rust[key] - js[key]);
    pairs.push({ pair: a.pair, order: [a.host, b.host], js, rust, difference });
  }
  if (count === 1) return { kind: "diagnostic", builds, pairs };
  return { kind: "comparison", builds, pairs, spread: byMetric(key => spread(pairs.map(p => p.difference[key]))) };
}

// Identical process names need not mean identical work. In particular the JS
// main process includes the workspace. Preserve each PID and compare whole trees.
export function report(trials, result) {
  const { pairs, builds, spread } = result;
  const number = value => Number.isFinite(value) ? value.toFixed(2) : "unknown";
  const lines = [
    spread ? "# Desktop window comparison" : "# Single desktop pair · diagnostic only",
    "",
    "Each trial starts a fresh Electron app with the same seeded history. First screen includes sign-in simulation, welcome bypass and reload through the first chat header. First text ends when the renderer receives the first nonempty reply fragment. It includes any history summary and excludes the final paint.",
    "",
    "Memory is macOS physical footprint in decimal MB. CPU includes user and system time through the saved reply, then separately over ten idle minutes after ten seconds to settle. The JS main process includes its workspace. Processes that start and exit between samples can be missed. A dash means absent. Missing final counters make the affected total and spread unknown.",
    "",
    "## Paired differences",
    "",
    "Each column shows Rust minus JavaScript for one pair. Negative values mean Rust used less or finished sooner." +
      (spread ? " The range runs from the lowest to the highest paired difference." : " One pair cannot show repeatability."),
    "",
    "| Metric | " + pairs.map(p => "Pair " + p.pair).join(" | ") + (spread ? " | Median | Range" : "") + " |",
    "|---|" + "---:|".repeat(pairs.length + (spread ? 2 : 0)),
  ];
  for (const [key, label] of Object.entries(metrics)) {
    const cells = [label, ...pairs.map(p => number(p.difference[key]))];
    if (spread) {
      const s = spread[key];
      cells.push(number(s?.median), s ? number(s.min) + " to " + number(s.max) : "unknown");
    }
    lines.push("| " + cells.join(" | ") + " |");
  }
  lines.push("", "## Trials", "",
    "| Pair | Host | First screen (ms) | First text (ms) | Idle (s) | Max load | Raw samples |",
    "|---:|---|---:|---:|---:|---:|---|");
  for (const { pair, host, summary: s } of trials) {
    const raw = pair + "-" + host + ".json";
    lines.push("| " + [pair, host, number(s.firstScreenMs), number(s.firstTextMs), number(s.idleMs / 1000),
      number(s.maxLoad), "[" + raw + "](" + raw + ")"].join(" | ") + " |");
  }
  lines.push("", "## Processes", "",
    "| Pair | Host | Process | PID | First screen (MB) | One turn (CPU ms) | Idle (CPU ms) |",
    "|---:|---|---|---:|---:|---:|---:|");
  for (const { pair, host, summary: s, desktop } of trials) {
    const procs = new Map();
    for (const sample of Object.values(desktop)) for (const p of sample.processes) procs.set(p.pid, p.role);
    for (const [pid, role] of procs) {
      const metric = (rows, key) => {
        const row = rows.find(r => r.pid === pid);
        return !row ? "—" : row[key] === null ? "unknown" : number(row[key] / 1e6);
      };
      lines.push("| " + [pair, host, role, pid, metric(s.footprint, "footprintBytes"),
        metric(s.turn, "cpuNs"), metric(s.idle, "cpuNs")].join(" | ") + " |");
    }
  }
  lines.push("", "## Inputs", "", "Runner checkout " + builds.revision, "",
    "| Input | Base revision or version | SHA-256 |", "|---|---|---|");
  for (const name of ["js", "rust", "engine", "electron", "fixture"]) {
    const input = builds[name];
    lines.push("| " + [name, input.revision ?? input.version ?? "—", input.sha256].join(" | ") + " |");
  }
  return lines.join("\n") + "\n";
}
