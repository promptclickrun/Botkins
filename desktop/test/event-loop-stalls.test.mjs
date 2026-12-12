// The startup prune no longer stalls the host, and a stall names its cause in the local log.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { gunzipSync } from "node:zlib";
import { Workspace } from "../desktop/workspace.mjs";
import { compactStore, whenIdle, workspaceIdle } from "../desktop/workspace-prune.mjs";
import { describeWorkspace, inFlight, overlapping, stallLine, startStallWatch, track, tracked } from "../desktop/stall-watch.mjs";
import { scrub, scrubberFor } from "../desktop/link/credentials.mjs";
import { LinkHost } from "../desktop/link/server.mjs";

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
  assert.equal(pragma("auto_vacuum"), 2, "new databases use incremental compaction immediately");
  // Exercise upgrades from an existing store with no pointer map.
  db.exec("PRAGMA auto_vacuum = NONE; VACUUM;");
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
  assert.match(lines[0], /RSS: \d+ MB, heap used: \d+ MB, external: \d+ MB/);
  if (process.platform === "linux" && process.threadCpuUsage) assert.match(lines[0], /main CPU since last beat: \d+ ms/);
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

test("scrub memoizes secret forms and redacts raw, JSON, URL, base64, base64url and regex metacharacters", () => {
  const regexSecret = "tok.^$*+?()[]{}|\\end";
  const shortSecret = "secret1234";
  const longSecret = "prefix-secret1234-suffix";
  const a = scrubberFor([regexSecret, shortSecret, longSecret]);
  const b = scrubberFor([regexSecret, shortSecret, longSecret]);
  assert.equal(a.id, b.id, "identical secret lists reuse the compiled matcher");

  const mutated = [regexSecret, shortSecret];
  const m1 = scrubberFor(mutated);
  mutated.push("brand-new-secret-9999");
  const m2 = scrubberFor(mutated);
  assert.notEqual(m1.id, m2.id, "mutating a secrets array invalidates the matcher");

  const payload = {
    raw: `a=${regexSecret} b=${longSecret} c=${shortSecret}`,
    json: JSON.stringify(regexSecret).slice(1, -1),
    url: encodeURIComponent(regexSecret),
    b64: Buffer.from(regexSecret, "utf8").toString("base64"),
    b64u: Buffer.from(regexSecret, "utf8").toString("base64url"),
    safe: "hello world",
  };
  const out = scrub(payload, [regexSecret, shortSecret, longSecret]);
  assert.equal(out.raw, "a=••• b=••• c=•••");
  assert.equal(out.json, "•••");
  assert.equal(out.url, "•••");
  assert.equal(out.b64, "•••");
  assert.equal(out.b64u, "•••");
  assert.equal(out.safe, "hello world");
  assert.equal(scrub("contains brand-new-secret-9999", mutated), "contains •••");
});

test("snapshot with 4,000 runs, 150 handoffs, 4,000 artifacts and 10 active secrets stays under 50 ms and keeps idle Link polls stall-free", async (t) => {
  const { dir, ws } = makeWorkspace(t);
  const now = Date.now();
  const botId = ws.state.bots[0]?.id ?? "perf-bot";
  if (!ws.state.bots.length) ws.state.bots.push({ id: botId, name: "PerfBot" });
  const secrets = Array.from({ length: 10 }, (_, i) => `sk-live-botkins-secret-${i}-a.*(b)[c]+/=123456`);
  let active = [...secrets];
  ws.activeSecrets = () => [...active];

  const chats = [];
  for (let i = 0; i < 100; i++) {
    const id = `perf-chat-${i}`;
    ws.state.chats.push({ id, title: `Chat ${i}`, botId, messages: [], time: now - i * 1000 });
    chats.push(id);
  }
  const tasks = [];
  for (let i = 0; i < 150; i++) {
    const taskId = `perf-task-${i}`;
    const taskChatId = `perf-tchat-${i}`;
    const taskRunId = `perf-trun-${i}`;
    ws.state.chats.push({ id: taskChatId, title: `Task ${i}`, botId, taskId, messages: [], time: now - i * 5000 });
    const done = i >= 5;
    ws.state.tasks.push({
      id: taskId,
      title: i === 6 ? `Task with secret ${secrets[0]}` : `Implement slice #${i}`,
      body: `Details for task ${i}`,
      botId,
      chatId: taskChatId,
      runId: taskRunId,
      status: done ? "done" : "working",
      result: done ? (i === 7 ? "Late secret token-added-later-8888" : `Completed slice #${i}`) : undefined,
      createdAt: now - (i + 1) * 60_000,
      updatedAt: now - i * 10_000,
    });
    tasks.push({ taskId, taskChatId, taskRunId, done });
  }
  for (let i = 0; i < 3850; i++) {
    const recent = i < 200;
    const at = recent ? now - i * 60_000 : now - 3 * DAY_MS - i * 60_000;
    const run = {
      id: `perf-run-${i}`,
      chatId: chats[i % chats.length],
      time: at,
      finished: at + 5000,
      status: "Completed",
      steps: [{ id: `ps-${i}`, name: "read", label: `Read file-${i}.mjs`, status: "Done", started: at, finished: at + 50 }],
    };
    if (i < 150) {
      const tk = tasks[i];
      run.taskHandoffs = [{ id: `perf-h-${i}`, taskId: tk.taskId, botId, started: at, ...(tk.done && { finished: at + 4000 }) }];
    }
    if (i < 150) {
      run.agents = [
        { id: `perf-ag-${i}`, childWork: true, name: `Worker ${i}`, status: "Done", started: at, finished: at + 1000, result: i === 8 ? "Agent saw token-added-later-8888" : `Done ${i}` },
      ];
      run.steps.push({ id: `pas-${i}`, agentId: `perf-ag-${i}`, name: "grep", source: "desktop", label: i === 9 ? `Hit ${secrets[1]}` : `Search ${i}`, status: "Done", started: at + 10, finished: at + 100 });
    }
    ws.state.runs.push(run);
  }
  for (let i = 0; i < 150; i++) {
    const tk = tasks[i];
    const at = now - i * 60_000;
    ws.state.runs.push({
      id: tk.taskRunId,
      chatId: tk.taskChatId,
      taskId: tk.taskId,
      time: at,
      finished: tk.done ? at + 4000 : undefined,
      status: tk.done ? "Completed" : "Working",
      steps: Array.from({ length: 10 }, (_, s) => ({
        id: `pts-${i}-${s}`,
        name: "edit",
        source: "desktop",
        label: `Step ${s} for task ${i}`,
        status: "Done",
        started: at + s * 50,
        finished: at + s * 50 + 25,
      })),
    });
  }
  for (let i = 0; i < 4000; i++) {
    ws.artifacts.rows.push({ id: `perf-art-${i}`, botId, chatId: chats[0], path: `/tmp/perf-${i}.txt`, kind: "file", time: now - i });
  }
  ws.state.projects.push({ id: "perf-proj", name: "Perf", artifacts: ["perf-art-0", "perf-art-1"] });

  // Artifacts.known() caches across calls and invalidates on row changes.
  const known1 = ws.artifacts.known();
  const known2 = ws.artifacts.known();
  assert.equal(known1, known2, "artifacts.known() reuses cached predicate when rows are unchanged");
  assert.equal(known1("perf-art-0"), true);
  ws.artifacts.rows.push({ id: "perf-art-extra", botId, chatId: chats[0], path: "/tmp/extra.txt", kind: "file", time: now });
  const known3 = ws.artifacts.known();
  assert.notEqual(known3, known1, "artifacts.known() invalidates when rows change");
  assert.equal(known3("perf-art-extra"), true);

  // First snapshot (cold) scrubs secrets and builds rows; subsequent warm snapshots stay under 50 ms.
  const firstSnap = ws.snapshot();
  assert.ok(!JSON.stringify(firstSnap.childWork).includes(secrets[0]), "handoff title secret must be scrubbed");
  assert.ok(!JSON.stringify(firstSnap.childWork).includes(secrets[1]), "agent step secret must be scrubbed");

  const warmTimes = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    ws.snapshot();
    warmTimes.push(performance.now() - t0);
  }
  const maxWarm = Math.max(...warmTimes);
  assert.ok(maxWarm < 50, `expected warm snapshot under 50 ms, got ${maxWarm.toFixed(1)} ms (${warmTimes.map((x) => x.toFixed(1)).join(", ")})`);

  // Adding a new active secret invalidates cached finished rows immediately.
  active = [...secrets, "token-added-later-8888"];
  const afterSecret = ws.snapshot();
  assert.ok(!JSON.stringify(afterSecret.childWork).includes("token-added-later-8888"), "newly added secret must redact cached finished rows");

  // Mutating a finished task invalidates its cached handoff row immediately.
  const editedTask = ws.state.tasks.find((item) => item.id === "perf-task-6");
  editedTask.title = "Renamed finished task";
  editedTask.updatedAt = now + 1000;
  const afterEdit = ws.snapshot();
  assert.equal(afterEdit.childWork.find((r) => r.id === "perf-h-6")?.label, "Renamed finished task");

  // Idle LinkHost sync polls do not rebuild snapshots or trip the stall watchdog.
  let snapshotCalls = 0;
  const link = new LinkHost({
    dir: join(dir, "link"),
    port: 0,
    relay: false,
    backend: {
      info: () => ({ app: "botkins", version: "0.17.66", platform: process.platform }),
      snapshot: () => { snapshotCalls++; return ws.snapshot(); },
      call: async () => null,
      subscribe: () => () => {},
      spaces: { ensure: async () => ({}) },
    },
  });
  t.after(() => link.spaces.dispose());
  const session = { id: "perf-s1", principal: { kind: "owner" }, seen: new Set(), max: 0, used: Date.now() };
  // First poll initializes spacesMoved / ensured and builds initial parts.
  await link.dispatch(session, { m: "link.sync", a: [{ epoch: link.epoch, have: {}, watch: [], wait: 0 }] }, new Promise(() => {}), "http");
  snapshotCalls = 0;

  const stalls = [];
  const stopWatch = startStallWatch({ thresholdMs: 150, beatMs: 20, log: (line) => stalls.push(line) });
  t.after(() => stopWatch());
  for (let i = 0; i < 10; i++) {
    await link.dispatch(session, { m: "link.sync", a: [{ epoch: link.epoch, have: {}, watch: [], wait: 0 }] }, new Promise(() => {}), "http");
  }
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(snapshotCalls, 0, "idle link.sync polls should not rebuild backend.snapshot()");
  assert.equal(stalls.length, 0, `expected zero stalls when idle, got: ${stalls.join("; ")}`);
});

test("a prune keeps the right payloads when the newest run is prepended during archival", async (t) => {
  const { ws } = makeWorkspace(t);
  const old = Array.from({ length: 12 }, (_, i) => heavyRun("old" + i, "c1", 30 + i));
  seed(ws, old);
  const pending = ws.pruneWorkspace({ keepDays: 14, keepRuns: 0, mode: "trim", dryRun: false }, { now: NOW });
  await new Promise((resolve) => setImmediate(resolve));
  const changed = { ...old[3], summary: "updated" };
  ws.state.runs[ws.state.runs.indexOf(old[3])] = changed;
  ws.state.runs.unshift(heavyRun("arrived", "c1", 0));
  const result = await pending;
  assert.equal(result.trimmedCount, old.length - 1);
  assert.equal(ws.state.runs.find((run) => run.id === changed.id), changed);
  assert.deepEqual(ws.state.runs.map((run) => run.id), ["arrived", "fresh", ...old.map((run) => run.id)]);
  const archive = JSON.parse(gunzipSync(readFileSync(result.archivePath)).toString("utf8"));
  assert.deepEqual(archive.runs.map((run) => run.id), old.map((run) => run.id));
});

test("a delete prune drains old cache rows in bounded transactions and keeps the cutoff", async (t) => {
  const { ws } = makeWorkspace(t);
  seed(ws, [heavyRun("old", "c1", 45)]);
  const cutoff = NOW - 14 * DAY_MS;
  ws.sqlite.db.exec("BEGIN");
  for (let i = 0; i <= 1200; i++) {
    ws.sqlite.insertCacheWindow({ chat_id: "c1", run_id: "r" + i, at: cutoff - i });
  }
  ws.sqlite.db.exec("COMMIT");
  const batches = t.mock.method(ws.sqlite, "pruneCacheWindowsBefore");
  await ws.pruneWorkspace({ keepDays: 14, keepRuns: 0, mode: "delete", dryRun: false }, { now: NOW });
  assert.deepEqual(batches.mock.calls.map((call) => call.result), [500, 500, 200]);
  assert.deepEqual(ws.sqlite.listCacheWindows("c1").map((row) => row.at), [cutoff]);
});

test("previewing or archiving lazy teammate transcripts leaves the originals cold", async (t) => {
  const { ws } = makeWorkspace(t);
  const old = heavyRun("cold", "c1", 60);
  const output = "transcript".repeat(15_000);
  old.teamwork = [{ id: "helper", reply: "ok", steps: [{ id: "nested", name: "bash", output }] }];
  seed(ws, [old]);
  ws.state.runs = ws.sqlite.load().runs;
  const original = ws.state.runs.find((row) => row.id === "cold");
  const lazy = () => typeof Object.getOwnPropertyDescriptor(original, "teamwork").get === "function";
  assert.ok(lazy());
  const options = { keepDays: 14, keepRuns: 0, mode: "trim" };
  const preview = await ws.pruneWorkspace({ ...options, dryRun: true }, { now: NOW });
  assert.equal(preview.trimmedCount, 1);
  assert.ok(lazy(), "preview must not retain every helper payload");
  const result = await ws.pruneWorkspace({ ...options, dryRun: false }, { now: NOW });
  assert.ok(lazy(), "streamed payloads should be released after each run");
  assert.equal(result.trimmedCount, 1);
  const archive = JSON.parse(gunzipSync(readFileSync(result.archivePath)).toString("utf8"));
  assert.equal(archive.runs[0].teamwork[0].steps[0].output, output);
  assert.equal(ws.sqlite.load({ hydrateAllSteps: true }).runs.find((row) => row.id === "cold").teamwork[0].steps[0].output, undefined);
});
