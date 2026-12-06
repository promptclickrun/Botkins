// The startup prune no longer stalls the host, and a stall names its cause in the local log.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { gunzipSync } from "node:zlib";
import { Workspace } from "../desktop/workspace.mjs";
import { compactStore, whenIdle, workspaceIdle } from "../desktop/workspace-prune.mjs";
import { describeWorkspace, inFlight, overlapping, stallLine, startStallWatch, track, tracked } from "../desktop/stall-watch.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-06T12:00:00Z");

function makeWorkspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "bk-stall-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = new Workspace(dir, async () => ({
    start: async () => {},
    stop: async () => {},
    listModels: async () => [],
    getAuthStatus: async () => ({ isAuthenticated: false }),
    createSession: async () => { throw new Error("unused"); },
    resumeSession: async () => { throw new Error("unused"); },
  }), () => {});
  t.after(() => ws.sqlite?.close?.());
  return { dir, ws };
}

function heavyRun(id, chatId, ageDays) {
  const time = NOW - ageDays * DAY_MS;
  return {
    id, chatId, title: id, time, finished: time + 1000, status: "Completed", detail: "",
    steps: Array.from({ length: 20 }, (_, i) => ({
      id: `${id}-s${i}`, name: "bash", label: "npm test", status: "Done", started: time, finished: time + 10,
      input: JSON.stringify({ command: "npm test", pad: "x".repeat(4000) }), output: "y".repeat(20000),
    })),
  };
}

// The newest run of each chat is always kept, so each seed ends with a fresh one.
function seed(ws, runs) {
  ws.state.chats.push({ id: "c1", title: "Chat", messages: [], botId: ws.state.bots[0]?.id });
  ws.state.runs.push(heavyRun("fresh", "c1", 0), ...runs);
  ws.save(false);
}

test("a prune of many runs never holds the event loop for long, and its archive streams out intact", async (t) => {
  const { dir, ws } = makeWorkspace(t);
  seed(ws, Array.from({ length: 150 }, (_, i) => heavyRun("r" + i, "c1", 30 + i)));
  const histogram = monitorEventLoopDelay({ resolution: 5 });
  histogram.enable();
  // A turn's work keeps getting the loop while the prune runs.
  let ticks = 0;
  const ticker = setInterval(() => ticks++, 1);
  const res = await ws.pruneWorkspace({ keepDays: 14, keepRuns: 0, mode: "trim", dryRun: false }, { now: NOW });
  clearInterval(ticker);
  histogram.disable();
  assert.equal(res.trimmedCount, 150);
  assert.ok(ticks > 0, "timers ran during the prune");
  // Only the final apply (one SQL transaction and one save) is synchronous.
  assert.ok(histogram.max / 1e6 < 1500, `worst block ${Math.round(histogram.max / 1e6)} ms`);
  const archive = JSON.parse(gunzipSync(readFileSync(res.archivePath)).toString("utf8"));
  assert.equal(archive.version, 1);
  assert.equal(archive.count, 150);
  assert.equal(archive.runs.length, 150);
  assert.equal(archive.runs[0].steps[0].output.length, 20000);
  assert.deepEqual(readdirSync(join(dir, "archive")).length, 1);
});

test("a run that starts while the archive streams is kept, and so is one that became active", async (t) => {
  const { ws } = makeWorkspace(t);
  seed(ws, Array.from({ length: 60 }, (_, i) => heavyRun("r" + i, "c1", 30 + i)));
  const pending = ws.pruneWorkspace({ keepDays: 14, keepRuns: 0, mode: "delete", dryRun: false }, { now: NOW });
  // While the prune yields: a new run arrives and an old one becomes active.
  await new Promise((resolve) => setImmediate(resolve));
  ws.state.runs.push(heavyRun("new", "c1", 0));
  // A turn starts in another chat on an old run of its own: every run of an active chat is kept.
  ws.state.chats.push({ id: "c2", title: "Other", messages: [] });
  const old = ws.state.runs.find((run) => run.id === "r5");
  old.chatId = "c2";
  ws.active.set("c2", { run: old });
  const res = await pending;
  ws.active.delete("c2");
  assert.ok(ws.state.runs.some((run) => run.id === "new"), "the new run is kept");
  assert.ok(ws.state.runs.some((run) => run.id === "r5"), "the run that became active is kept");
  assert.equal(res.deletedCount, 59);
  assert.deepEqual(ws.state.runs.map((run) => run.id).sort(), ["fresh", "new", "r5"]);
});

test("an empty archive is not left behind when nothing is left to trim", async (t) => {
  const { dir, ws } = makeWorkspace(t);
  seed(ws, [heavyRun("a", "c1", 40)]);
  const first = await ws.pruneWorkspace({ keepDays: 14, keepRuns: 0, mode: "trim", dryRun: false }, { now: NOW });
  assert.equal(first.trimmedCount, 1);
  const again = await ws.pruneWorkspace({ keepDays: 14, keepRuns: 0, mode: "trim", dryRun: false }, { now: NOW });
  assert.equal(again.affectedCount, 0);
  assert.equal(again.archivePath, null);
  assert.equal(readdirSync(join(dir, "archive")).length, 1);
});

test("compaction: the automatic prune never runs a full VACUUM; a person's runs one only when worth it, then goes incremental", async (t) => {
  const { ws } = makeWorkspace(t);
  const db = ws.sqlite.db;
  const pragma = (name) => Number(Object.values(db.prepare(`PRAGMA ${name}`).get())[0]);
  assert.equal(pragma("auto_vacuum"), 0);
  // Too little free space: skipped, whoever asked.
  assert.equal((await compactStore(ws, "auto")).kind, "skipped");
  // Make 70+ MB free in a small file.
  db.exec("CREATE TABLE IF NOT EXISTS bench_pad(x BLOB)");
  const insert = db.prepare("INSERT INTO bench_pad VALUES (?)");
  db.exec("BEGIN");
  for (let i = 0; i < 1100; i++) insert.run(Buffer.alloc(64 * 1024));
  db.exec("COMMIT");
  db.exec("DELETE FROM bench_pad");
  assert.ok(pragma("freelist_count") * pragma("page_size") > 64 * 1024 * 1024);
  assert.equal((await compactStore(ws, "light")).kind, "skipped", "the automatic prune leaves it");
  const full = await compactStore(ws, "auto");
  assert.equal(full.kind, "full");
  assert.equal(pragma("auto_vacuum"), 2, "the one VACUUM turns on incremental auto-vacuum");
  assert.equal(pragma("freelist_count"), 0);
  // From now on any prune hands space back in slices, even the automatic one.
  db.exec("BEGIN");
  for (let i = 0; i < 200; i++) insert.run(Buffer.alloc(64 * 1024));
  db.exec("COMMIT");
  db.exec("DELETE FROM bench_pad");
  const light = await compactStore(ws, "light");
  assert.equal(light.kind, "incremental");
  assert.ok(light.freedBytes > 0);
  assert.equal(pragma("freelist_count"), 0);
});

test("the automatic prune waits for no turn to be running, or gives up waiting after the limit", async () => {
  const ws = { active: new Map([["c1", {}]]), queues: new Map() };
  assert.equal(workspaceIdle(ws), false);
  ws.active.clear();
  ws.queues.set("c2", [{ text: "hi" }]);
  assert.equal(workspaceIdle(ws), false);
  ws.queues.set("c2", []);
  assert.equal(workspaceIdle(ws), true);

  let clock = 0;
  const pending = [];
  const timers = { setTimeout: (fn) => (pending.push(fn), {}) };
  ws.active.set("c1", {});
  const waiting = whenIdle(ws, { pollMs: 10, maxWaitMs: 100, now: () => clock, timers });
  clock = 50; pending.shift()();
  assert.equal(pending.length, 1, "still busy: checks again");
  ws.active.clear();
  pending.shift()();
  assert.equal(await waiting, true);

  ws.active.set("c1", {});
  clock = 0;
  const capped = whenIdle(ws, { pollMs: 10, maxWaitMs: 100, now: () => clock, timers });
  clock = 100; pending.shift()();
  assert.equal(await capped, true, "runs anyway after the limit");

  ws.closing = true;
  assert.equal(await whenIdle(ws, { timers }), false, "never while closing");
});

test("auto-prune asks for light compaction", async (t) => {
  const { ws } = makeWorkspace(t);
  ws.state.settings.workspacePrune = { auto: true, keepDays: 14, mode: "trim" };
  let seen;
  ws.pruneWorkspace = async (options, extra) => (seen = { options, extra });
  await ws.runAutoPrune();
  assert.equal(seen.extra.compact, "light");
  assert.equal(seen.options.dryRun, false);
});

test("tracked work: in flight while running, listed as overlapping once done", async () => {
  const done = track("workspace.save");
  assert.ok(inFlight().some((item) => item.label === "workspace.save"));
  const from = performance.now();
  done();
  done();
  assert.ok(!inFlight().some((item) => item.label === "workspace.save"));
  assert.ok(overlapping(from - 1000, performance.now()).some((item) => item.label === "workspace.save"));
  assert.equal(await tracked("tool:edit", async () => 7), 7);
  assert.throws(() => tracked("tool:boom", () => { throw new Error("x"); }));
  assert.ok(!inFlight().some((item) => item.label.startsWith("tool:")));
});

test("a stall is logged with what was in flight when it began, the turns and the locks", async () => {
  const lines = [];
  const stop = startStallWatch({ thresholdMs: 150, beatMs: 20, log: (line) => lines.push(line), describe: () => ({ turns: [{ chat: "abc12345", harness: "botkins", kind: "task", ms: 9000 }], locks: ["workspace"] }) });
  await new Promise((resolve) => setTimeout(resolve, 60));
  const done = track("prune.vacuum");
  const end = Date.now() + 300;
  while (Date.now() < end) {} // a 300 ms stall
  done();
  await new Promise((resolve) => setTimeout(resolve, 60));
  stop();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[stall\] event loop blocked \d+ ms/);
  assert.match(lines[0], /ran across it: prune\.vacuum/);
  assert.match(lines[0], /task abc12345 on botkins/);
  assert.match(lines[0], /locks: workspace/);
});

test("the stall line holds only fixed names and numbers", () => {
  const line = stallLine({ ms: 3781.4, before: [{ label: "tool:edit", ms: 10 }], during: [], context: {} });
  assert.equal(line, "[stall] event loop blocked 3781 ms; in flight: tool:edit (10 ms); ran across it: none; turns: none; locks: none");
});

test("describeWorkspace names turns by harness and kind, and the workspace lock", () => {
  const ws = {
    state: { chats: [{ id: "chat-task-1", taskId: "t1", sessionProvider: "botkins" }] },
    active: new Map([["chat-task-1", { run: { time: Date.now() - 5000 }, route: { via: "botkins" } }]]),
    locks: new Map([["__workspace__", Promise.resolve()]]),
  };
  const out = describeWorkspace(ws);
  assert.equal(out.turns[0].kind, "task");
  assert.equal(out.turns[0].harness, "botkins");
  assert.ok(out.turns[0].ms >= 5000);
  assert.deepEqual(out.locks, ["workspace"]);
});

test("with stack samples on, a stall names the function that held the loop", { timeout: 20000 }, async () => {
  const lines = [];
  const stop = startStallWatch({ thresholdMs: 300, beatMs: 20, stacks: true, log: (line) => lines.push(line) });
  await new Promise((resolve) => setTimeout(resolve, 500)); // the watchdog starts
  function holdTheLoop() {
    const end = Date.now() + 1200;
    while (Date.now() < end) {}
  }
  holdTheLoop();
  await new Promise((resolve) => setTimeout(resolve, 100));
  stop();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /stack: holdTheLoop \S*:\d+/);
});
