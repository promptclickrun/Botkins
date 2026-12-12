// Event-loop stall monitor (desktop/perf-monitor.mjs), the read-only sentinel (desktop/sentinel.mjs)
// and MCP call spans (desktop/mcp-spans.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, existsSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createPerfMonitor, shed, MAX_HEALTH_BYTES, SHED_ORDER } from "../desktop/perf-monitor.mjs";
import { createSentinel, redact, signature } from "../desktop/sentinel.mjs";
import { createSpanWriter, serverTimingMs, spanDuration } from "../desktop/mcp-spans.mjs";

function fakeMonitor({ maxMs = 0 } = {}) {
  let t = 1_000_000;
  let active = 0;
  const hist = { max: maxMs * 1e6, percentile: (p) => (p >= 99 ? maxMs : 5) * 1e6, reset() {}, enable() {}, disable() {} };
  const elu = (prev) => (prev ? { active: active - prev.active, idle: 0, utilization: 0.5 } : { active, idle: 0, utilization: 0.5 });
  const monitor = createPerfMonitor({ now: () => t, elu, histogram: hist, timers: { setInterval: () => null, clearInterval() {} } });
  monitor.start();
  return { monitor, hist, advance: (ms, worked) => ((t += ms), (active += worked)) };
}

test("a late tick with little loop work is a sleep, not a stall", () => {
  const { monitor, advance } = fakeMonitor();
  advance(60_000 + 30 * 60_000, 50);
  const bucket = monitor.tick();
  assert.equal(bucket.stalls, 0);
  assert.equal(bucket.sleptMs, 30 * 60_000);
  const health = monitor.health();
  assert.equal(health.stalls, 0);
  assert.equal(health.sleeps, 1);
  assert.equal(health.ok, true);
});

test("a late tick the loop spent working is counted as a stall", () => {
  const { monitor, advance, hist } = fakeMonitor();
  hist.max = 4000 * 1e6;
  advance(60_000 + 4000, 4000 + 200);
  const bucket = monitor.tick();
  assert.equal(bucket.stalls, 1);
  assert.equal(monitor.health().stalls, 1);
  assert.equal(monitor.health().ok, false);
  // A 1.5 s blocking stretch without a late tick is still a stall (histogram max).
  hist.max = 1500 * 1e6;
  advance(60_000, 1500);
  assert.equal(monitor.tick().stalls, 1);
  hist.max = 200 * 1e6;
  advance(60_000, 100);
  assert.equal(monitor.tick().stalls, 0);
});

test("health() keeps to 8 KiB, dropping oldest buckets first, then fields in a fixed order", () => {
  const { monitor, advance, hist } = fakeMonitor();
  for (let i = 0; i < 80; i++) {
    hist.max = (i % 2 ? 1234.5 : 12.3) * 1e6;
    advance(60_000 + (i % 3 ? 0 : 5000), i % 3 ? 10 : 9000);
    monitor.tick();
  }
  const full = monitor.health({ maxBytes: 1e9 });
  assert.equal(full.buckets.length, 60);
  const small = monitor.health({ maxBytes: 3000 });
  assert.ok(JSON.stringify(small).length <= 3000);
  assert.equal(small.truncated, true);
  assert.ok(small.buckets.length < 60 && small.buckets.length > 0);
  assert.deepEqual(small.buckets.at(-1), full.buckets.at(-1), "the newest bucket is kept");
  assert.ok(JSON.stringify(monitor.health()).length <= MAX_HEALTH_BYTES);

  // Past the buckets, fields go in SHED_ORDER.
  const big = { ok: true, stalls: 1, window: { x: 1 }, lastTick: 1, elu: 0.1, recentStalls: ["x".repeat(500)], recentSleeps: ["y".repeat(500)], buckets: [{ a: 1 }] };
  const out = shed(structuredClone(big), JSON.stringify({ ...big, buckets: undefined, recentStalls: undefined, truncated: true }).length);
  assert.equal(out.buckets, undefined);
  assert.equal(out.recentStalls, undefined);
  assert.ok(out.recentSleeps, "the next field in order stays when it fits");
  assert.equal(SHED_ORDER[0], "recentStalls");
  assert.deepEqual(shed({ ok: false, junk: "z".repeat(100) }, 40), { ok: false, truncated: true });
});

test("redact strips URLs, emails, paths, ids and numbers", () => {
  const line = "GET https://api.example.com/v1/x?id=9 by bob@example.com in /home/bob/work/file.txt run 6cc7d118-8f2b-4a8e-9d0e-1a2b3c4d5e6f took 1234ms token toolu_011wPTdEsYbBjdBYyH1GUCRE";
  const out = redact(line);
  for (const leak of ["api.example.com", "bob@", "/home/bob", "6cc7d118", "1234", "toolu_011w"]) assert.ok(!out.includes(leak), leak + " leaked: " + out);
  assert.equal(signature("bash", "rm /tmp/a/b 12"), signature("bash", "rm /var/x/y 99"));
});

function makeDb(dir) {
  const db = new DatabaseSync(join(dir, "workspace.db"));
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`CREATE TABLE runs (id TEXT PRIMARY KEY, sort_order INTEGER NOT NULL, chat_id TEXT, status TEXT, created_at INTEGER, finished_at INTEGER, data TEXT NOT NULL);
    CREATE TABLE run_steps (run_id TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, name TEXT, status TEXT, started_at INTEGER, finished_at INTEGER, input TEXT, output TEXT, data TEXT NOT NULL, PRIMARY KEY (run_id, id));
    CREATE TABLE messages (chat_id TEXT NOT NULL, seq INTEGER NOT NULL, run_id TEXT, role TEXT, created_at INTEGER, data TEXT NOT NULL, PRIMARY KEY (chat_id, seq));`);
  let seq = 0;
  const addRun = (run, steps = [], askedAt) => {
    db.prepare("INSERT INTO runs VALUES (?,?,?,?,?,?,?)").run(run.id, seq++, run.chatId, run.status, run.time, run.finished, JSON.stringify(run));
    steps.forEach((step, i) => db.prepare("INSERT INTO run_steps VALUES (?,?,?,?,?,?,?,?,?,?)").run(run.id, step.id, i, step.name, step.status, run.time, run.finished, step.input, step.output, "{}"));
    if (askedAt) db.prepare("INSERT INTO messages VALUES (?,?,?,?,?,?)").run(run.chatId, seq++, run.id, "user", askedAt, "{}");
  };
  return { db, addRun };
}

test("sentinel: retryLoop, cost, queueWait, turnStop and toolError fire once each, read-only", () => {
  const dir = mkdtempSync(join(tmpdir(), "sentinel-"));
  try {
    const { db, addRun } = makeDb(dir);
    const t = 1_800_000_000_000;
    const fail = (id, path) => ({ id, name: "bash", status: "Failed", input: JSON.stringify({ command: "cat " + path }), output: "No such file " + path });
    addRun({ id: "r1", chatId: "c1", time: t, finished: t + 10, status: "Needs you", ending: "failed", detail: "Connection timed out to http://127.0.0.1:4313/x" }, [fail("s1", "/a/b/c1"), fail("s2", "/a/b/c2"), fail("s3", "/d/e/f3")]);
    addRun({ id: "r2", chatId: "c1", time: t + 400_000, finished: t + 400_010, status: "Completed", usage: { cost: 7.5, model: "opus" } }, [], t);
    addRun({ id: "r3", chatId: "c1", time: t + 1, finished: t + 20, status: "Stopped", ending: "stopped", usage: { cost: 1 } }, [fail("s9", "/x/y/z")]);
    const dbBytes = readFileSync(join(dir, "workspace.db"));
    const sentinel = createSentinel({ dataDir: dir, now: () => t + 1e6 });
    assert.equal(createSentinel({ dataDir: dir, dir: join(dir, "other"), now: () => t + 2 * 86_400_000 }).scan().alerts.length, 0, "a first pass looks back one day only");
    const first = sentinel.scan();
    const by = (name) => first.alerts.filter((alert) => alert.detector === name);
    assert.equal(by("retryLoop").length, 1);
    assert.equal(by("retryLoop")[0].attempts, 3);
    assert.equal(by("cost").length, 1);
    assert.equal(by("cost")[0].runId, "r2");
    assert.equal(by("queueWait").length, 1);
    assert.equal(by("queueWait")[0].waitS, 400);
    assert.deepEqual(by("turnStop").map((a) => a.runId), ["r1"], "a person's Stop is not an alert");
    assert.ok(!by("turnStop")[0].reason.includes("127.0.0.1"));
    assert.equal(by("toolError").length, 1, "the same failure with other paths is one alert");
    assert.equal(by("toolError")[0].kind, "shell");
    const lines = readFileSync(sentinel.issuesFile, "utf8").trim().split("\n");
    assert.equal(lines.length, first.alerts.length);
    assert.deepEqual(readFileSync(join(dir, "workspace.db")), dbBytes, "workspace.db is never written");

    // Unchanged files: short-circuit on the fingerprint.
    assert.equal(sentinel.scan().skipped, true);
    // The same run touched again (mtime bump) does not alert twice; a new failed run does.
    const later = new Date(Date.now() + 5000);
    utimesSync(join(dir, "workspace.db"), later, later);
    const again = createSentinel({ dataDir: dir, now: () => t + 2e6 }).scan();
    assert.equal(again.skipped, false);
    assert.equal(again.alerts.length, 0);
    addRun({ id: "r4", chatId: "c2", time: t + 500, finished: t + 999_999, status: "Interrupted", ending: "interrupted", detail: "The session behind this turn is no longer running." });
    db.close();
    const third = createSentinel({ dataDir: dir, now: () => t + 3e6 }).scan();
    assert.deepEqual(third.alerts.map((a) => a.detector + ":" + a.runId), ["turnStop:r4"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sentinel tails JSONL logs from a byte cursor and leaves a half-written line", () => {
  const dir = mkdtempSync(join(tmpdir(), "sentinel-log-"));
  try {
    const log = join(dir, "spans.jsonl");
    appendFileSync(log, JSON.stringify({ turn: "r1", server: "S", tool: "t", start: 10, durationMs: 5, ok: false }) + "\n");
    const sentinel = createSentinel({ dataDir: dir, logs: () => [log] });
    assert.equal(sentinel.scan().alerts.length, 1);
    appendFileSync(log, JSON.stringify({ turn: "r1", server: "S", tool: "t", start: 20, durationMs: 5, ok: true }) + "\n" + '{"partial":');
    assert.equal(sentinel.scan().alerts.length, 0);
    const state = JSON.parse(readFileSync(join(dir, "sentinel", "state.json"), "utf8"));
    const cursor = state.cursors[log];
    assert.equal(cursor.ino, statSync(log).ino);
    assert.ok(cursor.offset < statSync(log).size, "a half-written line is left for the next pass");
    assert.equal(cursor.hwm, 20);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP spans: the server's figure is used only within 3 s of the client's", () => {
  assert.equal(serverTimingMs('app;dur=12.5, total;dur=840;desc="all"'), 840);
  assert.equal(serverTimingMs("db;dur=30, app;dur=90"), 90);
  assert.equal(serverTimingMs("cache;desc=hit"), null);
  assert.deepEqual(spanDuration(1000, 3900), { durationMs: 3900, source: "server" });
  assert.deepEqual(spanDuration(1000, 4100), { durationMs: 1000, source: "client" });
  assert.deepEqual(spanDuration(1000, null), { durationMs: 1000, source: "client" });

  const dir = mkdtempSync(join(tmpdir(), "spans-"));
  try {
    const writer = createSpanWriter({ dir, timers: { setTimeout: () => null, clearTimeout() {} } });
    writer.record({ turn: "r1", server: "S", tool: "a", start: Date.UTC(2026, 11, 3, 23), clientMs: 500, serverMs: 420 });
    writer.record({ turn: "r1", server: "S", tool: "b", start: Date.UTC(2026, 11, 4, 1), clientMs: 500, serverMs: 9000 });
    assert.equal(writer.pending(), 2);
    writer.flush();
    assert.deepEqual(readdirSync(dir).sort(), ["mcp-spans-2026-12-03.jsonl", "mcp-spans-2026-12-04.jsonl"]);
    const a = JSON.parse(readFileSync(join(dir, "mcp-spans-2026-12-03.jsonl"), "utf8"));
    assert.equal(a.durationMs, 420);
    assert.equal(a.source, "server");
    const b = JSON.parse(readFileSync(join(dir, "mcp-spans-2026-12-04.jsonl"), "utf8"));
    assert.equal(b.source, "client");
    assert.ok(!existsSync(join(dir, "x")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scheduled sentinel scans run off the host loop, serialize passes and keep the cursor", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sentinel-worker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db, addRun } = makeDb(dir);
  const now = 1_800_000_000_000;
  const input = "g-".repeat(16_000) + " toolu_011abcdef789012";
  addRun({ id: "r", chatId: "c", time: now - 100, finished: now, status: "Completed" },
    Array.from({ length: 18 }, (_, i) => ({ id: "s" + i, name: "bash", status: "Failed", input, output: "failed" })));
  db.close();
  const timers = {
    setTimeout(fn) { this.first = fn; return 1; },
    setInterval(fn) { this.repeat = fn; return 2; },
    clearTimeout(id) { assert.equal(id, 1); this.first = null; },
    clearInterval(id) { assert.equal(id, 2); this.repeat = null; },
  };
  const sentinel = createSentinel({ dataDir: dir, timers, now: () => now }).start();
  timers.first();
  timers.repeat();
  assert.equal(sentinel.status().passes, 0, "the timer returns before reading the database");
  await t.waitFor(() => assert.equal(sentinel.status().passes, 1, sentinel.status().lastError ?? undefined), { timeout: 10_000 });
  assert.equal(sentinel.status().alerts, 2);
  assert.equal(sentinel.status().skipped, 0);
  const lines = readFileSync(sentinel.issuesFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines.find((row) => row.detector === "retryLoop").attempts, 18);
  assert.equal(JSON.parse(readFileSync(join(dir, "sentinel", "state.json"), "utf8")).runHwm, now);
  assert.equal(createSentinel({ dataDir: dir, now: () => now }).scan().alerts.length, 0);
  sentinel.stop();
  assert.equal(timers.first, null);
  assert.equal(timers.repeat, null);
});
