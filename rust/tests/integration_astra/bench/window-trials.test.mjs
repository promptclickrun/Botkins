import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { idleMs, summarizeDesktop } from "./window-metrics.mjs";
import { buildDigest, checkTrials, fileDigest, plan, readTrials, report } from "./window-trials.mjs";

const version = { revision: "a".repeat(40), sha256: "f".repeat(64) };
const builds = { revision: version.revision, js: version, rust: version, engine: version, electron: version, fixture: version };
function fake({ pair, host }) {
  const point = (atMs, next = false) => {
    const row = (role, pid, engineExecutable = false) => ({
      pid, birth: "123", role, engineExecutable, footprintBytes: 1e6,
      cpuUserNs: atMs * 1000, cpuSystemNs: pid,
    });
    const processes = [row("page", 1), row("workspace", 2)];
    if (host === "rust") processes.push(row("link", 3), row("supervisor", 4), row("harness", 5), row("shell", 6));
    if (next) processes.push(row("Next", 7, true));
    return { atMs, load: 2, processes };
  };
  const result = {
    host, pair, builds: structuredClone(builds), rehearsal: false, mode: "full",
    seed: { messages: 300_000, bytes: 193_050_000 },
    firstScreenMs: 15 + pair + (host === "rust" ? [-4, 2, -1][pair - 1] : 0),
    firstTextMs: 5, requests: 1, suffixes: 2, inputs: [{ prompt: true, history: true }], loads: [2, 3],
    desktop: { screen: point(40), before: point(50), stream: point(60, true), after: point(80, true),
      idle: point(100, true), end: point(100 + idleMs, true) },
  };
  result.summary = summarizeDesktop(result);
  return result;
}

test("three alternating pairs use each same-pair baseline, including when Rust runs first", () => {
  const trials = plan().map(fake);
  assert.deepEqual(trials.map(t => t.host), ["js", "rust", "rust", "js", "js", "rust"]);
  const result = checkTrials(trials, 3, builds, false);
  assert.equal(result.kind, "comparison");
  assert.deepEqual(result.pairs.map(p => p.difference.firstScreenMs), [-4, 2, -1]);
  assert.deepEqual(result.spread.firstScreenMs, { median: -1, min: -4, max: 2 });
  assert.deepEqual(result.spread.screenMB, { median: 4, min: 4, max: 4 });
  assert.equal(result.spread.turnCpuMs.median, 0.12);
  assert.equal(result.spread.idleCpuMs.median, 2400);
  assert.match(report(trials, result), /Rust minus JavaScript/);
});

test("one complete pair is diagnostic only, with no spread", () => {
  const trials = plan(1).map(fake);
  const result = checkTrials(trials, 1, builds, false);
  assert.equal(result.kind, "diagnostic");
  assert.equal(result.spread, undefined);
  assert.match(report(trials, result), /[Dd]iagnostic/);
  assert.throws(() => plan(0));
  assert.throws(() => plan(1.5));
});

test("missing, duplicated, reordered, mixed or inconsistent repeats cannot publish a comparison", () => {
  for (const change of [
    rows => rows.pop(), rows => rows.splice(0, 2), rows => rows.reverse(),
    rows => rows[4] = rows[0], rows => rows[1].builds.rust.sha256 = "1".repeat(64),
    rows => rows[4].builds.js.revision = "2".repeat(40), rows => delete rows[4].builds,
    rows => rows[5].summary.firstScreenMs++, rows => rows[3].desktop.end.atMs--,
    rows => rows[3].rehearsal = true, rows => rows[3].seed.messages--,
    rows => rows[0].desktop.end.processes[0].birth = "changed",
  ]) {
    const trials = plan().map(fake);
    change(trials);
    assert.throws(() => checkTrials(trials, 3, builds, false));
  }
});

test("an exited engine leaves idle CPU unknown, including the aggregate", () => {
  const rows = plan().map(fake);
  rows[3].desktop.end.processes.pop();
  rows[3].summary = summarizeDesktop(rows[3]);
  const result = checkTrials(rows, 3, builds, false);
  assert.equal(result.pairs[1].difference.idleCpuMs, null);
  assert.equal(result.spread.idleCpuMs, null);
});

test("a helper seen only while streaming has no final CPU counter", () => {
  const rows = plan(2).map(fake);
  const helper = { ...rows[0].desktop.stream.processes[0], pid: 17, role: "other helper" };
  rows[0].desktop.stream.processes.push(helper);
  rows[0].summary = summarizeDesktop(rows[0]);
  const result = checkTrials(rows, 2, builds, false);
  assert.equal(result.pairs[0].difference.turnCpuMs, null);
  assert.equal(result.spread.turnCpuMs, null);
  assert.equal(result.spread.pageTurnCpuMs.median, 0);
});

test("the raw trials must still be present and byte identical at publication", t => {
  const dir = mkdtempSync(join(tmpdir(), "bk-trials-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = plan(2).map(info => {
    const file = info.pair + "-" + info.host + ".json";
    writeFileSync(join(dir, file), JSON.stringify(fake(info)));
    return { file, sha256: fileDigest(join(dir, file)) };
  });
  const finish = () => checkTrials(readTrials(dir, files), 2, builds, false);
  assert.equal(finish().spread.firstScreenMs.median, -1);
  const first = join(dir, files[0].file);
  writeFileSync(first, "{}");
  assert.throws(finish, /changed after capture/);
  rmSync(first);
  assert.throws(finish, { code: "ENOENT" });
});

test("a changed renderer chunk fails identity even at the same size and mtime", t => {
  const dir = mkdtempSync(join(tmpdir(), "bk-inputs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist/index.html"), "unchanged");
  const chunk = join(dir, "dist/main.js");
  const digest = text => {
    writeFileSync(chunk, text);
    utimesSync(chunk, 10, 10);
    return buildDigest(dir, ["dist"]);
  };
  const original = digest("aaaa");
  assert.equal(digest("aaaa"), original);
  assert.notEqual(digest("bbbb"), original);
});
