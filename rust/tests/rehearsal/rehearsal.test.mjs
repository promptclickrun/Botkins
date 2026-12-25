// What the rehearsal must not get wrong: the copy has nothing switched on and no keys, and a pause
// is named after what held the lock.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { copyData, proofOfOff, scrub, STAND_IN } from "./copy.mjs";
import { judge, pausesOf, readLog } from "./report.mjs";

/** A data folder with one of each thing that would act or reach outside. */
function workspace(root) {
  const data = join(root, "data");
  mkdirSync(join(data, "memory"), { recursive: true });
  mkdirSync(join(data, "link"), { recursive: true });
  writeFileSync(join(data, "vault.json"), "{}");
  writeFileSync(join(data, "memory", "note.md"), "kept");
  writeFileSync(join(data, "memory", ".env"), "TOKEN=secret");
  const db = new DatabaseSync(join(data, "workspace.db"));
  db.exec(`CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE routines (id TEXT, enabled INTEGER, next_at INTEGER, data TEXT);
    CREATE TABLE workflows (id TEXT, enabled INTEGER, data TEXT);
    CREATE TABLE workflow_runs (id TEXT, status TEXT, data TEXT);
    CREATE TABLE panels (id TEXT, data TEXT);
    CREATE TABLE tasks (id TEXT, status TEXT, data TEXT);
    CREATE TABLE runs (id TEXT, status TEXT, finished_at INTEGER, data TEXT);
    CREATE TABLE bots (id TEXT, data TEXT);
    CREATE TABLE chats (id TEXT, data TEXT);
    CREATE TABLE projects (id TEXT, data TEXT);`);
  const add = (sql, ...values) => db.prepare(sql).run(...values);
  const kv = (key, value) => add("INSERT INTO kv VALUES (?, ?)", key, JSON.stringify(value));
  kv("settings", { model: { provider: "codex", model: "their-model" }, proactive: { enabled: true }, providers: { codex: { enabled: true } } });
  kv("mcpServers", [{ id: "mail", enabled: true, url: "https://mail.example", headers: { Authorization: "Bearer secret" } }]);
  kv("channels", [{ id: "slack" }]);
  kv("pendingMessages", { chat: ["waiting"] });
  add("INSERT INTO routines VALUES ('r', 1, 5, ?)", JSON.stringify({ enabled: true, nextAt: 5 }));
  add("INSERT INTO workflows VALUES ('w', 1, ?)", JSON.stringify({ enabled: true }));
  add("INSERT INTO panels VALUES ('p', ?)", JSON.stringify({ routine: { enabled: true } }));
  add("INSERT INTO tasks VALUES ('t', 'ready', ?)", JSON.stringify({ status: "ready", model: { provider: "codex", model: "their-model" } }));
  add("INSERT INTO runs VALUES ('x', 'Working', NULL, ?)", JSON.stringify({ status: "Working" }));
  add("INSERT INTO bots VALUES ('b', ?)", JSON.stringify({ model: { provider: "codex", model: "their-model" }, backupModel: { provider: "claude", model: "other" } }));
  db.close();
}

test("the copy has nothing switched on, no keys and only the stand-in's model", async () => {
  const root = mkdtempSync(join(tmpdir(), "rehearsal-test-"));
  try {
    workspace(join(root, "live"));
    const copy = join(root, "copy");
    await copyData(join(root, "live"), copy);
    scrub(join(copy, "data", "workspace.db"));
    assert.deepEqual([existsSync(join(copy, "data", "memory", "note.md")), existsSync(join(copy, "data", "memory", ".env"))], [true, false]);
    assert.deepEqual(Object.values(proofOfOff(copy)).filter(Boolean), []);
    const db = new DatabaseSync(join(copy, "data", "workspace.db"), { readOnly: true });
    const text = ["kv", "bots", "tasks", "routines"].map((table) => JSON.stringify(db.prepare("SELECT * FROM " + table).all())).join();
    db.close();
    assert.ok(!text.includes("Bearer secret") && !text.includes("claude") && !text.includes("their-model"));
    assert.ok(text.includes(STAND_IN.model));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a pause is named after the hold, and a busy computer is not the host's fault", () => {
  const at = Date.parse("2026-01-01T00:00:10.000Z");
  const { holds } = readLog(["2026-01-01T00:00:10.000Z  WARN bk_state::store: [slow] the state was held for 900 ms at crates/bk-a/src/b.rs:7 (after a wait of 0 ms)"]);
  const waited = [at - 800, 790];
  assert.equal(pausesOf(holds, [waited]).at(0).at, "bk-a/src/b.rs:7");
  assert.deepEqual(pausesOf(holds, [[at - 5000, 1]]), [], "a hold in which nobody waited is no pause");
  const unnamed = pausesOf([], [[at, 400]]);
  assert.equal(unnamed.length, 1);
  assert.ok(!unnamed[0].busy);
  assert.ok(pausesOf([], [[at, 400]], [[at + 300, 350]])[0].busy);
});

test("a stall or a slow answer to a phone fails a run without any pause", () => {
  const run = (log, answers) => judge({ version: "1", loadStarted: 0, minutes: 1, limit: "", data: "", hosts: [{ name: "copied", log, samples: [[1, 1]] }], answers, checks: [], sealed: [] });
  assert.ok(run([], [{ what: "phone: send a message", ms: 1000 }, { what: "a reply finishes", ms: 30000 }]).passed);
  assert.ok(!run([], [{ what: "phone: send a message", ms: 7000 }]).passed);
  assert.ok(!run(["2026-01-01T00:00:10.000Z  WARN [stall] event loop blocked 37000 ms"], []).passed);
});
