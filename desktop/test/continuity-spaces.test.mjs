// Continuity 13: per-panel SQLite, SQL statement allowlist, 16 MiB cap, versioned builds + atomic
// rollback, space access scoping (memberCanSpaces), static snapshot sharing (no bridge/DB),
// conversion snapshots + node-convert chunked blobs + collision-safe frame ID remapping,
// upkeep isolation, and unified sidebar pin order sync.
import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { fakeClient } from "./fake-copilot.mjs";
import { createHash } from "node:crypto";
import {
  PANEL_DB_MAX_BYTES,
  PANEL_DB_MAX_PAGES,
  PANEL_DB_MAX_ROWS,
  PanelSqliteStore,
  validatePanelSql,
} from "../desktop/panel-sqlite.mjs";
import {
  computeBundleManifest,
  createConversionSnapshot,
  exportBotBundle,
  runConversion,
  undoConversion,
} from "../desktop/node-convert.mjs";
import { mergeUnifiedDesktopSpaces, routeUnifiedCall, scopeId } from "../desktop/unified-hosts.mjs";
import { authorize, spaceCan, spaceView } from "../desktop/link/team.mjs";
import { arrangePin, arrangeStep, hasPanelSqlite } from "../src/spaces.ts";
import { snapshotConfirmBody } from "../src/shared/spacePins.ts";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";

function makeWorkspace(t, suffix = "c13-") {
  const dir = mkdtempSync(join(tmpdir(), suffix));
  t.after(() => {
    try { ws.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  const ws = new Workspace(dir, fakeClient().client, () => {});
  if (!ws.state.bots.some((b) => b.id === "pip")) {
    ws.state.bots.push({
      id: "pip",
      name: "Pip",
      role: "Builder",
      instructions: "Build panels",
      harness: "copilot",
    });
    ws.save();
  }
  return { dir, ws };
}

test("SQLite allowlist permits safe SELECT/WITH and table DML/DDL while rejecting ATTACH, PRAGMA, VACUUM, stacked statements, and extensions", () => {
  // Valid read-only queries (including JOIN aliases and explicit main. schema)
  assert.ok(validatePanelSql("SELECT id, name FROM tasks WHERE done = ?", "query"));
  assert.ok(validatePanelSql("SELECT a.id, b.tag FROM main.tasks a JOIN main.tags b ON a.id = b.task_id", "query"));
  assert.ok(validatePanelSql("WITH active AS (SELECT * FROM tasks WHERE done = 0) SELECT COUNT(*), SUM(CASE WHEN id > 0 THEN 1 ELSE 0 END) FROM active", "query"));
  assert.ok(validatePanelSql("SELECT REPLACE(title, 'a', 'b') FROM tasks;", "query"));
  assert.ok(validatePanelSql("/* comment */ SELECT 'ATTACH DATABASE foo' AS note FROM tasks", "query"));

  // Valid exec DML/DDL
  assert.ok(validatePanelSql("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, label TEXT)", "exec"));
  assert.ok(validatePanelSql("CREATE UNIQUE INDEX IF NOT EXISTS idx_items_label ON items (label)", "exec"));
  assert.ok(validatePanelSql("ALTER TABLE items ADD COLUMN priority INTEGER DEFAULT 0", "exec"));
  assert.ok(validatePanelSql("INSERT INTO items (label) VALUES (?)", "exec"));
  assert.ok(validatePanelSql("UPDATE items SET label = ? WHERE id = ?", "exec"));
  assert.ok(validatePanelSql("DELETE FROM items WHERE id = ?", "exec"));
  assert.ok(validatePanelSql("DROP INDEX IF EXISTS idx_items_label", "exec"));
  assert.ok(validatePanelSql("DROP TABLE IF EXISTS old_items", "exec"));

  // Rejected statements in BOTH query and exec
  const alwaysForbidden = [
    "ATTACH DATABASE '/tmp/pwn.db' AS pwn",
    "/* bypass */ ATTACH '/tmp/pwn.db' AS pwn",
    "DETACH DATABASE pwn",
    "PRAGMA journal_mode = OFF",
    "PRAGMA writable_schema = ON",
    "PRAGMA table_info(items)",
    "VACUUM",
    "VACUUM INTO '/tmp/leak.db'",
    "SELECT load_extension('/tmp/evil.so')",
    "SELECT * FROM pragma_table_info('items')",
    "SELECT 1; DROP TABLE items",
    "INSERT INTO items (label) VALUES ('ok'); ATTACH '/tmp/x.db' AS x",
    "CREATE TRIGGER evil AFTER INSERT ON items BEGIN SELECT 1; END",
    "CREATE VIEW leak AS SELECT * FROM items",
    "CREATE VIRTUAL TABLE v USING fts5(x)",
    "BEGIN TRANSACTION",
    "COMMIT",
    "ROLLBACK",
    "SAVEPOINT s1",
    "REINDEX",
    "SELECT 1\0",
    // P1 #1: temp schema bypass, non-main schema qualifiers, and blob allocation bombs
    "CREATE TEMP TABLE t (x BLOB)",
    "CREATE TEMPORARY TABLE t (x BLOB)",
    "CREATE TABLE temp.t (x BLOB)",
    'CREATE TABLE "temp".t (x BLOB)',
    "INSERT INTO temp.t VALUES (1)",
    'INSERT INTO "temp".t VALUES (1)',
    "SELECT * FROM temp.t",
    "CREATE TABLE other.t (x INT)",
    "SELECT * FROM other.t",
    "UPDATE other.t SET x = 1",
    "DELETE FROM other.t",
    "DROP TABLE other.t",
    "SELECT zeroblob(1000000)",
    "SELECT randomblob(1000000)",
    "INSERT INTO items (label) VALUES (zeroblob(1000000))",
  ];
  for (const sql of alwaysForbidden) {
    assert.throws(() => validatePanelSql(sql, "query"), `query should reject: ${sql}`);
    assert.throws(() => validatePanelSql(sql, "exec"), `exec should reject: ${sql}`);
  }

  // Rejected mutations in query mode
  for (const sql of [
    "INSERT INTO items (label) VALUES ('x')",
    "UPDATE items SET label = 'x'",
    "DELETE FROM items",
    "CREATE TABLE t (x INT)",
    "DROP TABLE items",
    "WITH c AS (SELECT 1) INSERT INTO items (label) SELECT * FROM c",
  ]) {
    assert.throws(() => validatePanelSql(sql, "query"), `query should reject mutation: ${sql}`);
  }
});

test("per-panel SQLite enforces the 16 MiB cap cleanly without corrupting existing data", (t) => {
  assert.equal(PANEL_DB_MAX_BYTES, 16 * 1024 * 1024);
  assert.equal(PANEL_DB_MAX_PAGES, 4096);

  const dir = mkdtempSync(join(tmpdir(), "c13-cap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Use a small custom cap to exercise the exact SQLite max_page_count path rapidly.
  const store = new PanelSqliteStore(dir, { maxBytes: 128 * 1024 });
  t.after(() => store.closeAll());
  const fid = "11111111-1111-4111-8111-111111111111";
  store.ensure(fid);
  store.exec(fid, "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)");
  store.exec(fid, "INSERT INTO notes (body) VALUES (?)", ["seed-row"]);

  // Write exceeding the cap fails cleanly with a descriptive error.
  assert.throws(
    () => store.exec(fid, "INSERT INTO notes (body) VALUES (?)", ["x".repeat(300_000)]),
    /size limit/i,
  );

  // Existing data remains intact and queryable.
  const after = store.query(fid, "SELECT body FROM notes");
  assert.deepEqual(after.rows, [{ body: "seed-row" }]);

  // P1 #1: PRAGMA trusted_schema is OFF, and query streams lazily via iterate() with row cap.
  const db = store.open(fid);
  assert.equal(Number(db.prepare("PRAGMA trusted_schema;").get().trusted_schema), 0);

  const bigStore = new PanelSqliteStore(dir);
  t.after(() => bigStore.closeAll());
  const fid2 = "22222222-2222-4222-8222-222222222222";
  bigStore.ensure(fid2);
  bigStore.exec(fid2, "CREATE TABLE nums (n INTEGER PRIMARY KEY)");
  // Insert PANEL_DB_MAX_ROWS + 50 rows using a recursive CTE via exec.
  bigStore.exec(
    fid2,
    `INSERT INTO nums (n) WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < ${PANEL_DB_MAX_ROWS + 50}) SELECT x FROM cnt`,
  );
  const res = bigStore.query(fid2, "SELECT n FROM nums ORDER BY n");
  assert.equal(res.rows.length, PANEL_DB_MAX_ROWS);
  assert.equal(res.truncated, true);
});

test("versioned builds preserve frameId, capture pre-update DB snapshots, roll back HTML and DB atomically, reject traversal, and clean up on delete", (t) => {
  const { dir, ws } = makeWorkspace(t);

  // Publish v1 with opt-in SQLite.
  const v1Html = "<h1>Tracker v1</h1><script>window.v = 1;</script>";
  const res1 = ws.panels.write("pip", "c1", {
    key: "tracker",
    title: "Tracker",
    sqlite: true,
    blocks: [{ type: "html", html: v1Html, data: { build: 1 }, sqlite: true }],
  });
  const panel = ws.state.panels.find((p) => p.key === res1.key);
  const frameId = panel.blocks[0].frame;
  assert.equal(ws.frames.hasSqlite(frameId), true);
  assert.equal(existsSync(join(dir, "frames", `${frameId}.db`)), true);
  assert.equal(existsSync(join(dir, "frames", `${frameId}.versions`, "v1", "index.html")), true);
  assert.equal(readFileSync(join(dir, "frames", `${frameId}.versions`, "live"), "utf8"), "v1");

  // Populate v1 data via panel SQLite bridge (and verify bot tool works too).
  ws.spaces.dbExec(panel.id, "CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT)");
  ws.spaces.dbExec(panel.id, "INSERT INTO tasks (title) VALUES (?)", ["alpha"]);
  assert.deepEqual(ws.spaces.dbQuery(panel.id, "SELECT title FROM tasks").rows, [{ title: "alpha" }]);

  // Update panel to v2: preserves frameId, captures pre-update DB snapshot in v1/db.sqlite, sets live = v2.
  const v2Html = "<h1>Tracker v2</h1><script>window.v = 2;</script>";
  ws.panels.write("pip", "c1", {
    key: "tracker",
    title: "Tracker v2",
    revision: panel.revision,
    blocks: [{ type: "html", html: v2Html, data: { build: 2 } }],
  });
  assert.equal(panel.blocks[0].frame, frameId, "frameId is preserved across updates");
  assert.equal(readFileSync(join(dir, "frames", `${frameId}.versions`, "live"), "utf8"), "v2");

  // Migrate v2 schema and add v2-only data.
  ws.spaces.dbExec(panel.id, "ALTER TABLE tasks ADD COLUMN tag TEXT DEFAULT 'v2'");
  ws.spaces.dbExec(panel.id, "INSERT INTO tasks (title, tag) VALUES (?, ?)", ["beta", "new"]);
  assert.equal(ws.spaces.dbQuery(panel.id, "SELECT COUNT(*) AS n FROM tasks").rows[0].n, 2);

  // Inspect version list (newest first).
  const listed = ws.spaces.versions(panel.id);
  assert.equal(listed.liveVersion, 2);
  assert.equal(listed.hasSqlite, true);
  assert.deepEqual(
    listed.versions.map((v) => ({ id: v.id, live: v.live, hasDbSnapshot: v.hasDbSnapshot })),
    [
      { id: "v2", live: true, hasDbSnapshot: true },
      { id: "v1", live: false, hasDbSnapshot: true },
    ],
  );

  // Path traversal & invalid version IDs are rejected.
  for (const bad of ["../v1", "v1/../v2", "v0", "v1/index.html", "..", "v1\0"]) {
    assert.throws(() => ws.spaces.rollback(panel.id, bad), /Invalid panel version/);
  }
  // Symlink escape inside versions dir is rejected.
  const outside = mkdtempSync(join(tmpdir(), "c13-sym-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, "index.html"), "<p>escaped</p>");
  symlinkSync(outside, join(dir, "frames", `${frameId}.versions`, "v99"));
  assert.throws(() => ws.spaces.rollback(panel.id, "v99"), /Invalid panel version path/);
  rmSync(join(dir, "frames", `${frameId}.versions`, "v99"), { force: true });

  // Rollback to v1 restores HTML, data, AND pre-update v1 DB atomically, and bumps revision + frameRev.
  const revBefore = panel.revision;
  const frameRevBefore = panel.frameRev;
  const rolled = ws.spaces.rollback(panel.id, "v1");
  assert.equal(rolled.versionId, "v1");
  assert.equal(rolled.restoredDb, true);
  assert.equal(panel.revision, revBefore + 1);
  assert.equal(panel.frameRev, frameRevBefore + 1);
  assert.equal(ws.frames.html(frameId), v1Html);
  assert.deepEqual(ws.frames.data(frameId), { build: 1 });
  assert.equal(readFileSync(join(dir, "frames", `${frameId}.versions`, "live"), "utf8"), "v1");
  // v2 schema column & row are gone; v1 row 'alpha' is restored!
  assert.deepEqual(ws.spaces.dbQuery(panel.id, "SELECT title FROM tasks").rows, [{ title: "alpha" }]);
  assert.throws(() => ws.spaces.dbQuery(panel.id, "SELECT tag FROM tasks"), /no such column/i);

  // Deleting the panel removes .db, -wal, -shm, .html, .json, and .versions/.
  ws.panels.change(panel.id, "delete");
  assert.equal(existsSync(join(dir, "frames", `${frameId}.db`)), false);
  assert.equal(existsSync(join(dir, "frames", `${frameId}.db-wal`)), false);
  assert.equal(existsSync(join(dir, "frames", `${frameId}.db-shm`)), false);
  assert.equal(existsSync(join(dir, "frames", `${frameId}.versions`)), false);
  assert.equal(existsSync(join(dir, "frames", `${frameId}.html`)), false);
});

test("space access scoping enforces memberCanSpaces, spaceCan, and seesBot across SQLite, versions, rollback, and snapshots", (t) => {
  const { ws } = makeWorkspace(t);
  const sharedId = ws.spaces.create({ name: "Shared Ops" });
  ws.panels.write("pip", "c1", {
    key: "ops",
    space: sharedId,
    title: "Ops Board",
    sqlite: true,
    blocks: [{ type: "html", html: "<p>v1</p>", sqlite: true }],
  });
  const opsPanel = ws.state.panels.find((p) => p.key === "ops");
  ws.spaces.dbExec(opsPanel.id, "CREATE TABLE k (v TEXT)");
  ws.spaces.dbExec(opsPanel.id, "INSERT INTO k VALUES (?)", ["ok"]);
  ws.panels.write("pip", "c1", {
    key: "ops",
    space: sharedId,
    title: "Ops Board",
    revision: 1,
    blocks: [{ type: "html", html: "<p>v2</p>" }],
  });

  // Configure team roles & space sharing:
  // - viewer: can view space, role allows today:view only
  // - editor: can edit space, role allows today:view + today:use (NO manage)
  // - manager: can edit space, role allows today:view + today:use + today:manage
  // - outsider: not granted space access
  // - noSpaceRole: granted space access, but role lacks today:view
  ws.teamOf = () => ({
    roles: [
      { id: "r-view", name: "Viewer", bots: "all", perms: { agents: ["view"], today: ["view"] } },
      { id: "r-edit", name: "Editor", bots: "all", perms: { agents: ["view"], today: ["view", "use"] } },
      { id: "r-mgr", name: "Manager", bots: "all", perms: { agents: ["view"], today: ["view", "use", "manage"] } },
      { id: "r-none", name: "NoSpaces", bots: "all", perms: { agents: ["view"], today: [] } },
      { id: "r-nobot", name: "NoBot", bots: ["other-bot"], perms: { agents: ["view"], today: ["view", "use", "manage"] } },
    ],
    groups: [
      { id: "g-view", name: "Viewers", roleId: "r-view" },
      { id: "g-edit", name: "Editors", roleId: "r-edit" },
      { id: "g-mgr", name: "Managers", roleId: "r-mgr" },
      { id: "g-none", name: "NoSpaces", roleId: "r-none" },
      { id: "g-nobot", name: "NoBot", roleId: "r-nobot" },
    ],
    members: [
      { id: "m-view", name: "Viewer", groupId: "g-view" },
      { id: "m-view-use", name: "ViewerWithUseRole", groupId: "g-edit" },
      { id: "m-edit", name: "Editor", groupId: "g-edit" },
      { id: "m-mgr", name: "Manager", groupId: "g-mgr" },
      { id: "m-out", name: "Outsider", groupId: "g-mgr" },
      { id: "m-nospace", name: "NoSpace", groupId: "g-none" },
      { id: "m-nobot", name: "HiddenBot", groupId: "g-nobot" },
    ],
    spaces: {
      [sharedId]: {
        access: "members",
        grants: [
          { id: "m-view", can: "view" },
          { id: "m-view-use", can: "view" },
          { id: "m-edit", can: "edit" },
          { id: "m-mgr", can: "edit" },
          { id: "m-nospace", can: "edit" },
          { id: "m-nobot", can: "edit" },
        ],
      },
    },
  });
  ws.spaceCanOf = (space, person) => spaceCan(ws.teamOf(), space, person);

  // View-only member: query, versions, snapshot allowed; exec & rollback refused.
  assert.deepEqual(ws.spaces.dbQuery(opsPanel.id, "SELECT v FROM k", undefined, "m-view").rows, [{ v: "ok" }]);
  assert.equal(ws.spaces.versions(opsPanel.id, "m-view").versions.length, 2);
  assert.ok(ws.spaces.exportSnapshot(opsPanel.id, "m-view").html.includes("<!doctype html>"));
  assert.throws(() => ws.spaces.dbExec(opsPanel.id, "INSERT INTO k VALUES (?)", ["no"], "m-view"), /not change it/);
  assert.throws(() => ws.spaces.rollback(opsPanel.id, "v1", "m-view"), /not change it/);

  // Editor without manage role: can exec, cannot rollback.
  ws.spaces.dbExec(opsPanel.id, "INSERT INTO k VALUES (?)", ["from-editor"], "m-edit");
  assert.throws(() => ws.spaces.rollback(opsPanel.id, "v1", "m-edit"), /team role/i);

  // Manager with manage role: can rollback.
  const rb = ws.spaces.rollback(opsPanel.id, "v1", "m-mgr");
  assert.equal(rb.versionId, "v1");

  // Unauthorized callers (outsider + role without today:view + role hiding bot) get standard not-found refusal.
  for (const who of ["m-out", "m-nospace", "m-nobot"]) {
    assert.throws(() => ws.spaces.dbQuery(opsPanel.id, "SELECT 1", undefined, who), /This panel no longer exists/);
    assert.throws(() => ws.spaces.dbExec(opsPanel.id, "INSERT INTO k VALUES ('x')", undefined, who), /This panel no longer exists/);
    assert.throws(() => ws.spaces.versions(opsPanel.id, who), /This panel no longer exists/);
    assert.throws(() => ws.spaces.rollback(opsPanel.id, "v1", who), /This panel no longer exists/);
    assert.throws(() => ws.spaces.exportSnapshot(opsPanel.id, who), /This panel no longer exists/);
  }

  // P0 #2: Hidden panel visibility must apply equally on direct reads (spaces.mjs + link/team.mjs)
  // for view-only members retaining a panel ID from before Hide, while authorized editors keep access.
  const teamSnap = ws.teamOf();
  const spaceRec = ws.state.spaces.find((s) => s.id === sharedId);
  const viewerPrincipal = { kind: "member", memberId: "m-view" };
  const editorPrincipal = { kind: "member", memberId: "m-edit" };
  const lookups = {
    space: (id) => (id === spaceRec.id ? spaceRec : null),
    panel: (id) => (id === opsPanel.id ? opsPanel : null),
  };
  // Before Hide: viewer can read via both spaces.mjs and link/team.mjs authorize().
  assert.equal(authorize(viewerPrincipal, teamSnap, "spaces.dbQuery", [opsPanel.id, "SELECT 1"], lookups), "");
  assert.equal(authorize(viewerPrincipal, teamSnap, "spaces.versions", [opsPanel.id], lookups), "");
  assert.equal(authorize(viewerPrincipal, teamSnap, "spaces.exportSnapshot", [opsPanel.id], lookups), "");

  // Hide the panel!
  ws.panels.change(opsPanel.id, "hide");
  assert.equal(opsPanel.hidden, true);

  // After Hide: view-only member with retained panel ID receives standard not-found refusal on ALL calls.
  assert.throws(() => ws.spaces.dbQuery(opsPanel.id, "SELECT v FROM k", undefined, "m-view"), /This panel no longer exists/);
  assert.throws(() => ws.spaces.dbExec(opsPanel.id, "INSERT INTO k VALUES ('no')", undefined, "m-view"), /This panel no longer exists/);
  assert.throws(() => ws.spaces.versions(opsPanel.id, "m-view"), /This panel no longer exists/);
  assert.throws(() => ws.spaces.rollback(opsPanel.id, "v1", "m-view"), /This panel no longer exists/);
  assert.throws(() => ws.spaces.exportSnapshot(opsPanel.id, "m-view"), /This panel no longer exists/);
  assert.match(authorize(viewerPrincipal, teamSnap, "spaces.dbQuery", [opsPanel.id, "SELECT 1"], lookups), /no longer exists/);
  assert.match(authorize(viewerPrincipal, teamSnap, "spaces.versions", [opsPanel.id], lookups), /no longer exists/);
  assert.match(authorize(viewerPrincipal, teamSnap, "spaces.exportSnapshot", [opsPanel.id], lookups), /no longer exists/);
  assert.match(authorize(viewerPrincipal, teamSnap, "spaces.dbExec", [opsPanel.id, "INSERT INTO k VALUES ('x')"], lookups), /team role/i);
  const viewWithUsePrincipal = { kind: "member", memberId: "m-view-use" };
  assert.match(authorize(viewWithUsePrincipal, teamSnap, "spaces.dbExec", [opsPanel.id, "INSERT INTO k VALUES ('x')"], lookups), /no longer exists/);
  assert.match(authorize(viewWithUsePrincipal, teamSnap, "spaces.dbQuery", [opsPanel.id, "SELECT 1"], lookups), /no longer exists/);

  // Authorized editor still has full access to hidden panel on direct reads and writes.
  assert.deepEqual(ws.spaces.dbQuery(opsPanel.id, "SELECT v FROM k", undefined, "m-edit").rows, [{ v: "ok" }]);
  assert.equal(ws.spaces.versions(opsPanel.id, "m-edit").versions.length, 2);
  assert.ok(ws.spaces.exportSnapshot(opsPanel.id, "m-edit").html.includes("<!doctype html>"));
  ws.spaces.dbExec(opsPanel.id, "INSERT INTO k VALUES (?)", ["hidden-edit-ok"], "m-edit");
  assert.equal(authorize(editorPrincipal, teamSnap, "spaces.dbQuery", [opsPanel.id, "SELECT 1"], lookups), "");
  assert.equal(authorize(editorPrincipal, teamSnap, "spaces.versions", [opsPanel.id], lookups), "");
  assert.equal(authorize(editorPrincipal, teamSnap, "spaces.exportSnapshot", [opsPanel.id], lookups), "");
  assert.equal(authorize(editorPrincipal, teamSnap, "spaces.dbExec", [opsPanel.id, "INSERT INTO k VALUES ('x')"], lookups), "");
});

test("static snapshot sharing exports strictly inert allowlisted HTML (script-src 'none') and verifies offline browser isolation for both single-HTML and multi-block exports", async (t) => {
  const { dir, ws } = makeWorkspace(t);

  // Hostile active/navigation markup embedded inside an untrusted panel.
  const hostileMarkup =
    `<!DOCTYPE html><!-- <head> -->` +
    `<meta http-equiv="refresh" content="0;url=https://evil.example/meta">` +
    `<script>window.__pwned = true; location.href = "https://evil.example/script";</script>` +
    `<base href="https://evil.example/">` +
    `<div id="app"><h2>Budget Summary</h2>` +
    `<a href="https://evil.example/link">Visit</a>` +
    `<form action="https://evil.example/form"><button>Send</button></form>` +
    `<img src="https://evil.example/pixel.png" onerror="window.__pwned = true; location='https://evil.example/img'">` +
    `<svg onload="window.__pwned = true" viewBox="0 0 10 10"><rect x="0" y="0" width="10" height="10" fill="#222"/><a xlink:href="https://evil.example/svg">bad</a></svg>` +
    `</div>`;

  // 1. Single-HTML SQLite panel
  ws.panels.write("pip", "c1", {
    key: "budget-single",
    title: "Budget Single",
    sqlite: true,
    blocks: [{ type: "html", html: hostileMarkup, data: { currency: "USD" }, sqlite: true }],
  });
  const singlePanel = ws.state.panels.find((p) => p.key === "budget-single");
  ws.spaces.patchState(singlePanel.id, { filter: "open" });
  ws.spaces.dbExec(singlePanel.id, "CREATE TABLE ledger (item TEXT, amount INT)");
  ws.spaces.dbExec(singlePanel.id, "INSERT INTO ledger VALUES (?, ?)", ["Coffee", 5]);

  // 2. Multi-block panel with a LATER (second) SQLite HTML frame (P1 #6 + P0 #1 multi-block branch)
  ws.panels.write("pip", "c1", {
    key: "budget-multi",
    title: "Budget Multi",
    blocks: [
      { type: "metric", label: "Total", value: "$42" },
      { type: "html", html: "<p>Static summary block</p>" },
      { type: "html", html: hostileMarkup, data: { quarter: "Q4" }, sqlite: true },
    ],
  });
  const multiPanel = ws.state.panels.find((p) => p.key === "budget-multi");
  ws.spaces.dbExec(multiPanel.id, "CREATE TABLE expenses (vendor TEXT, cost INT)");
  ws.spaces.dbExec(multiPanel.id, "INSERT INTO expenses VALUES (?, ?)", ["Roastery", 19]);

  // P1 #6: space read metadata detects SQLite on the SECOND HTML frame and drives disclosure copy!
  const spaceRead = ws.spaces.read(multiPanel.spaceId);
  const multiView = spaceRead.panels.find((p) => p.id === multiPanel.id);
  assert.equal(multiView.sqlite, true, "spaces.read marks sqlite: true even when only a later HTML frame uses SQLite");
  assert.match(snapshotConfirmBody(multiView), /database table rows/i);
  assert.doesNotMatch(snapshotConfirmBody({ title: "Plain", sqlite: false }), /database table rows/i);

  const singleSnap = ws.spaces.exportSnapshot(singlePanel.id);
  const multiSnap = ws.spaces.exportSnapshot(multiPanel.id);
  assert.equal(singleSnap.includesSqlite, true);
  assert.equal(multiSnap.includesSqlite, true);

  for (const [label, snap, expectedCell] of [
    ["single-HTML", singleSnap, "Coffee"],
    ["multi-block", multiSnap, "Roastery"],
  ]) {
    assert.equal(snap.html.startsWith("<!doctype html>"), true, `${label} starts with doctype`);
    assert.equal((snap.html.match(/<!doctype html>/gi) ?? []).length, 1, `${label} has single doctype`);
    assert.match(snap.html, /script-src 'none'/, `${label} enforces script-src 'none'`);
    assert.match(snap.html, /connect-src 'none'/, `${label} enforces connect-src 'none'`);
    assert.match(snap.html, /navigate-to 'none'/, `${label} enforces navigate-to 'none'`);
    assert.doesNotMatch(snap.html, /<script\b/i, `${label} contains zero script tags`);
    assert.doesNotMatch(snap.html, /http-equiv="refresh"/i, `${label} strips meta refresh`);
    assert.doesNotMatch(snap.html, /\bon(?:load|error|click)\s*=/i, `${label} strips event handlers`);
    assert.doesNotMatch(snap.html, /\b(?:href|action|xlink:href)\s*=/i, `${label} strips navigation links and forms`);
    assert.doesNotMatch(snap.html, /window\.botkins|postMessage|ReactNativeWebView|botkins-app:\/\//, `${label} strips all bridge references`);
    assert.ok(snap.html.includes(expectedCell), `${label} visibly includes baked SQLite row ${expectedCell}`);
  }

  // Real offline headless Chromium check (intercepting ALL network requests & navigations) on BOTH branches.
  const { chromium } = await import("playwright-core");
  // The installed Chromium or Chrome (Playwright's own download is not on every CI runner).
  const chromeBin = findChromiumExecutable();
  if (!chromeBin) return t.skip("Chromium or Google Chrome is not installed");
  const browser = await chromium.launch({
    headless: true,
    executablePath: chromeBin,
    args: ["--no-sandbox", "--disable-gpu"],
  });
  t.after(() => browser.close().catch(() => {}));

  for (const [label, snap, expectedRows] of [
    ["single-HTML", singleSnap, ["Budget Summary", "Coffee", "5", "USD", "open"]],
    ["multi-block", multiSnap, ["$42", "Static summary block", "Roastery", "19", "Q4"]],
  ]) {
    const htmlFile = join(dir, `${label}.html`);
    writeFileSync(htmlFile, snap.html, "utf8");
    const context = await browser.newContext({ offline: true });
    const page = await context.newPage();
    const externalRequests = [];
    const navigations = [];
    await page.route("**/*", (route) => {
      const url = route.request().url();
      if (!url.startsWith("file://")) {
        externalRequests.push(url);
        return route.abort();
      }
      return route.continue();
    });
    page.on("framenavigated", (frame) => {
      navigations.push(frame.url());
    });
    await page.goto("file://" + htmlFile, { waitUntil: "load" });
    await page.waitForTimeout(150);

    const state = await page.evaluate(() => ({
      pwned: window.__pwned,
      botkins: window.botkins,
      scriptCount: document.querySelectorAll("script").length,
      linkCount: document.querySelectorAll("a[href], form[action], meta[http-equiv='refresh']").length,
      text: document.body.innerText,
    }));
    assert.equal(externalRequests.length, 0, `${label}: zero external requests`);
    assert.deepEqual(navigations, ["file://" + htmlFile], `${label}: zero redirected navigations`);
    assert.equal(state.pwned, undefined, `${label}: zero inline script or handler execution`);
    assert.equal(state.botkins, undefined, `${label}: zero window.botkins bridge`);
    assert.equal(state.scriptCount, 0, `${label}: zero script elements in DOM`);
    assert.equal(state.linkCount, 0, `${label}: zero navigation links, forms, or meta refresh`);
    for (const token of expectedRows) {
      assert.ok(state.text.includes(token), `${label}: visible text includes "${token}"`);
    }
    await context.close();
  }

  // Space link snapshot (spaces.snapshot) never includes raw SQLite database files or db data.
  const linkSnap = JSON.stringify(ws.spaces.snapshot(singlePanel.spaceId));
  assert.doesNotMatch(linkSnap, /SQLite format 3|\.db\b|Coffee/);
});

test("conversion snapshots and node-convert chunked blobs carry SQLite DBs and versions with collision-safe frame ID remapping, and upkeep never reads them", async (t) => {
  const { dir: srcDir, ws: src } = makeWorkspace(t, "c13-src-");
  const { dir: dstDir, ws: dst } = makeWorkspace(t, "c13-dst-");

  // Create versioned SQLite panel (v1 with 'alpha', v2 with 'beta') on source.
  src.panels.write("pip", "c1", {
    key: "inventory",
    title: "Inventory",
    sqlite: true,
    blocks: [{ type: "html", html: "<p>inv v1</p>", data: { ver: 1 }, sqlite: true }],
  });
  const panel = src.state.panels.find((p) => p.key === "inventory");
  const srcFrameId = panel.blocks[0].frame;
  src.spaces.dbExec(panel.id, "CREATE TABLE stock (sku TEXT)");
  src.spaces.dbExec(panel.id, "INSERT INTO stock VALUES (?)", ["v1-sku"]);
  src.panels.write("pip", "c1", {
    key: "inventory",
    title: "Inventory v2",
    revision: panel.revision,
    blocks: [{ type: "html", html: "<p>inv v2</p>", data: { ver: 2 } }],
  });
  src.spaces.dbExec(panel.id, "INSERT INTO stock VALUES (?)", ["v2-sku"]);

  // 1. Conversion snapshot + undo restores SQLite DB and versions intact.
  const snapInfo = createConversionSnapshot(src, "job-c13-1");
  src.spaces.dbExec(panel.id, "DELETE FROM stock");
  assert.equal(src.spaces.dbQuery(panel.id, "SELECT COUNT(*) AS n FROM stock").rows[0].n, 0);
  await undoConversion(src, { snapshotId: snapInfo.id });
  assert.deepEqual(
    src.spaces.dbQuery(panel.id, "SELECT sku FROM stock ORDER BY sku").rows,
    [{ sku: "v1-sku" }, { sku: "v2-sku" }],
  );

  // 2. Plant a colliding frame with the EXACT SAME frameId on destination!
  mkdirSync(join(dstDir, "frames"), { recursive: true, mode: 0o700 });
  writeFileSync(join(dstDir, "frames", `${srcFrameId}.html`), "<p>existing unrelated frame</p>");
  dst.state.frames.push({ id: srcFrameId, owner: "chat:other", botId: "other" });
  dst.save();

  // Export bundle v2: verify raw binary DB is NOT inlined into JSON (carried as blob descriptors only).
  const exported = exportBotBundle(src, "pip", { serverId: "srv-src", name: "Source" }, [], { schemaVersion: 2 });
  const exportedJson = JSON.stringify(exported.payload);
  assert.doesNotMatch(exportedJson, /SQLite format 3/);
  const exportedFrame = exported.payload.frames[srcFrameId];
  assert.equal(exportedFrame.sqlite, true);
  assert.equal(exportedFrame.liveVersion, "v2");
  assert.ok(exportedFrame.blobs.some((b) => b.relPath === "db.sqlite"));
  assert.ok(exportedFrame.blobs.some((b) => b.relPath === "versions/v1/db.sqlite"));

  // Stream through real node-convert peer RPCs (begin -> blob.start/chunk/commit -> commit -> verify).
  const peerInfo = {
    profileId: "owner-profile",
    serverId: "srv-src",
    serverKey: "source-key",
    targetId: "srv-dst",
    targetKey: "target-key",
    name: "Source Mac",
    targetName: "Target Mac",
    verify: async () => {},
  };
  const calls = [];
  const peers = {
    available: () => true,
    hosts: async () => [{ serverId: "srv-dst", name: "Target Mac", pin: "pin-dst" }],
    call: async (_hostId, op, payload) => {
      calls.push(op);
      if (op === "capabilities") return dst.nodeHost.capabilities();
      return dst.nodeHost.receive(peerInfo, op, payload);
    },
  };
  const keepIds = src.state.bots.filter((b) => b.id !== "pip").map((b) => b.id);
  const txResult = await runConversion(
    src,
    {
      nodeName: "Source Node",
      botActions: [
        ...keepIds.map((id) => ({ botId: id, action: "keep" })),
        { botId: "pip", action: "move", targetHostId: "srv-dst" },
      ],
    },
    { peers },
  );
  assert.equal(txResult.job.status, "completed", JSON.stringify(txResult.job, null, 2));
  assert.ok(calls.includes("migrate.blob.start"));
  assert.ok(calls.includes("migrate.blob.chunk"));
  assert.ok(calls.includes("migrate.blob.commit"));

  // Verify collision-safe frame ID remapping: existing frame untouched, imported panel points to new frameId!
  assert.equal(readFileSync(join(dstDir, "frames", `${srcFrameId}.html`), "utf8"), "<p>existing unrelated frame</p>");
  const dstPanel = dst.state.panels.find((p) => p.key === "inventory");
  assert.ok(dstPanel);
  const dstFrameId = dstPanel.blocks[0].frame;
  assert.notEqual(dstFrameId, srcFrameId, "colliding frameId was remapped cleanly");

  // Verify target can query live v2 SQLite DB AND roll back to v1 restoring v1 HTML + v1 DB!
  assert.deepEqual(
    dst.spaces.dbQuery(dstPanel.id, "SELECT sku FROM stock ORDER BY sku").rows,
    [{ sku: "v1-sku" }, { sku: "v2-sku" }],
  );
  const dstRb = dst.spaces.rollback(dstPanel.id, "v1");
  assert.equal(dstRb.versionId, "v1");
  assert.equal(dstRb.restoredDb, true);
  assert.equal(dst.frames.html(dstFrameId), "<p>inv v1</p>");
  assert.deepEqual(dst.spaces.dbQuery(dstPanel.id, "SELECT sku FROM stock").rows, [{ sku: "v1-sku" }]);

  // 3. Upkeep isolation: verify none of the upkeep modules reference panel SQLite databases or frames/.
  for (const file of ["upkeep.mjs", "upkeep-memory.mjs", "feed-upkeep.mjs", "upkeep-staging.mjs"]) {
    const code = readFileSync(join(process.cwd(), "desktop", file), "utf8");
    assert.doesNotMatch(code, /panel-sqlite|\.versions|frames\//, `${file} must never read panel SQLite or version dirs`);
  }
});

test("node-convert rejects corrupt SQLite frame blobs and symlinked frame target paths", async (t) => {
  const { dir: dstDir, ws: dst } = makeWorkspace(t, "c13-corrupt-");
  const peerInfo = {
    profileId: "owner-profile",
    serverId: "srv-src",
    serverKey: "source-key",
    targetId: "srv-dst",
    targetKey: "target-key",
    name: "Source Mac",
    targetName: "Target Mac",
    verify: async () => {},
  };

  // 1. Corrupt SQLite blob uploaded through migrate.blob.* is rejected on commit with integrity error.
  const corruptBytes = Buffer.from("not a valid sqlite database payload!", "utf8");
  const corruptSha = createHash("sha256").update(corruptBytes).digest("hex");
  const fid = "33333333-3333-4333-8333-333333333333";
  const dummyPayload = Buffer.from(JSON.stringify({ version: 2, bot: { id: "pip", name: "Pip" } }), "utf8");
  const dummySha = createHash("sha256").update(dummyPayload).digest("hex");
  await dst.nodeHost.receive(peerInfo, "migrate.begin", {
    transferId: "tx-corrupt",
    jobId: "job-corrupt",
    botId: "pip",
    manifest: { contentSha256: dummySha, extendedSha256: dummySha },
    payloadSha256: dummySha,
    totalChunks: 1,
    totalBytes: dummyPayload.length,
  });
  await dst.nodeHost.receive(peerInfo, "migrate.blob.start", {
    transferId: "tx-corrupt",
    kind: "frame",
    frameId: fid,
    relPath: "db.sqlite",
    totalBytes: corruptBytes.length,
    totalChunks: 1,
    sha256: corruptSha,
  });
  await dst.nodeHost.receive(peerInfo, "migrate.blob.chunk", {
    transferId: "tx-corrupt",
    kind: "frame",
    frameId: fid,
    relPath: "db.sqlite",
    index: 0,
    data: corruptBytes.toString("base64"),
    sha256: corruptSha,
  });
  await assert.rejects(
    () =>
      dst.nodeHost.receive(peerInfo, "migrate.blob.commit", {
        transferId: "tx-corrupt",
        kind: "frame",
        frameId: fid,
        relPath: "db.sqlite",
        sha256: corruptSha,
      }),
    /corrupt|integrity/i,
  );

  // 2. Symlinked target path inside dstDir/frames/ fails atomically without mutating state or disk, and retry succeeds cleanly (P1 #5).
  const escapeDir = mkdtempSync(join(tmpdir(), "c13-esc-"));
  t.after(() => rmSync(escapeDir, { recursive: true, force: true }));
  mkdirSync(join(dstDir, "frames"), { recursive: true, mode: 0o700 });
  const symlinkPath = join(dstDir, "frames", `${fid}.html`);
  symlinkSync(join(escapeDir, "pwn.html"), symlinkPath);
  const botsBefore = dst.state.bots.map((b) => b.id);
  const framesBefore = dst.state.frames.map((f) => f.id);
  const panelsBefore = dst.state.panels.map((p) => p.id);
  const filesBefore = readdirSync(join(dstDir, "frames")).sort();

  const symBundle = {
    version: 2,
    bot: { id: "sym-bot", name: "Sym", role: "Test", instructions: "Test", harness: "copilot" },
    panels: [{ id: "p-sym", key: "sym-k", title: "Sym Panel", botId: "sym-bot", blocks: [{ type: "html", frame: fid, height: 200 }] }],
    chats: [],
    runs: [],
    frames: { [fid]: { id: fid, owner: "panel:p-sym", html: "<p>x</p>" } },
  };
  const symManifest = computeBundleManifest(symBundle);
  const symPayload = Buffer.from(JSON.stringify(symBundle), "utf8");
  const symSha = createHash("sha256").update(symPayload).digest("hex");
  await dst.nodeHost.receive(peerInfo, "migrate.begin", {
    transferId: "tx-sym",
    jobId: "job-sym",
    botId: "sym-bot",
    manifest: symManifest,
    payloadSha256: symSha,
    totalChunks: 1,
    totalBytes: symPayload.length,
  });
  await dst.nodeHost.receive(peerInfo, "migrate.chunk", {
    transferId: "tx-sym",
    index: 0,
    data: symPayload.toString("base64"),
    sha256: symSha,
  });
  await assert.rejects(
    () => dst.nodeHost.receive(peerInfo, "migrate.commit", { transferId: "tx-sym" }),
    /symbolic link|symlink/i,
  );
  // Target workspace state and files are completely unchanged after failed import.
  assert.deepEqual(dst.state.bots.map((b) => b.id), botsBefore, "bots unchanged after failed import");
  assert.deepEqual(dst.state.frames.map((f) => f.id), framesBefore, "frames unchanged after failed import");
  assert.deepEqual(dst.state.panels.map((p) => p.id), panelsBefore, "panels unchanged after failed import");
  assert.deepEqual(readdirSync(join(dstDir, "frames")).sort(), filesBefore, "frames dir unchanged after failed import");
  assert.equal(dst.nodeHost.imports["tx-sym"], undefined, "no import record persisted on failure");

  // Removing the symlink allows a clean retry of the exact same transfer to succeed.
  rmSync(symlinkPath, { force: true });
  await dst.nodeHost.receive(peerInfo, "migrate.begin", {
    transferId: "tx-sym",
    jobId: "job-sym",
    botId: "sym-bot",
    manifest: symManifest,
    payloadSha256: symSha,
    totalChunks: 1,
    totalBytes: symPayload.length,
  });
  await dst.nodeHost.receive(peerInfo, "migrate.chunk", {
    transferId: "tx-sym",
    index: 0,
    data: symPayload.toString("base64"),
    sha256: symSha,
  });
  const retryRes = await dst.nodeHost.receive(peerInfo, "migrate.commit", { transferId: "tx-sym" });
  assert.equal(retryRes.status, "imported");
  assert.equal(dst.state.bots.filter((b) => b.id === "sym-bot").length, 1);
  assert.equal(readFileSync(join(dstDir, "frames", `${fid}.html`), "utf8"), "<p>x</p>");
});

test("P1 #4: node-convert recovers committed WAL rows from an unopened post-restart SQLite database", async (t) => {
  const { dir: rawDir, ws: rawWs } = makeWorkspace(t, "c13-wal-raw-");
  rawWs.panels.write("pip", "c1", {
    key: "walpanel",
    title: "WAL Panel",
    sqlite: true,
    blocks: [{ type: "html", html: "<p>wal</p>", sqlite: true }],
  });
  const rawPanel = rawWs.state.panels.find((p) => p.key === "walpanel");
  const fid = rawPanel.blocks[0].frame;
  rawWs.spaces.dbExec(rawPanel.id, "CREATE TABLE entries (val TEXT)");
  rawWs.spaces.dbExec(rawPanel.id, "INSERT INTO entries VALUES (?)", ["in-main"]);
  rawWs.frames.sqlite.checkpoint(fid, { requireComplete: true });
  // Write a new committed row that lives ONLY in `-wal` right before copying the raw dir (simulating crash/restart).
  rawWs.spaces.dbExec(rawPanel.id, "INSERT INTO entries VALUES (?)", ["only-in-wal"]);
  const dbPath = join(rawDir, "frames", `${fid}.db`);
  assert.equal(existsSync(dbPath + "-wal"), true, "WAL file exists before simulated restart");

  const crashedDir = mkdtempSync(join(tmpdir(), "c13-wal-restarted-"));
  t.after(() => rmSync(crashedDir, { recursive: true, force: true }));
  // Copy raw workspace state + raw `.db` + `.db-wal` + `.db-shm` BEFORE closing rawWs so `-wal` stays uncheckpointed.
  rawWs.save();
  for (const name of readdirSync(rawDir)) {
    const srcP = join(rawDir, name);
    const dstP = join(crashedDir, name);
    if (name === "frames") {
      mkdirSync(dstP, { recursive: true, mode: 0o700 });
      for (const f of readdirSync(srcP)) {
        const sf = join(srcP, f);
        const df = join(dstP, f);
        if (f.endsWith(".versions")) {
          mkdirSync(df, { recursive: true, mode: 0o700 });
          for (const v of readdirSync(sf)) {
            const sv = join(sf, v);
            const dv = join(df, v);
            if (v === "live") copyFileSync(sv, dv);
            else {
              mkdirSync(dv, { recursive: true, mode: 0o700 });
              for (const vf of readdirSync(sv)) copyFileSync(join(sv, vf), join(dv, vf));
            }
          }
        } else {
          copyFileSync(sf, df);
        }
      }
    } else if (name.endsWith(".json") || name.endsWith(".db") || name.endsWith(".db-wal") || name.endsWith(".db-shm")) {
      copyFileSync(srcP, dstP);
    }
  }
  rawWs.close();

  // Open restarted workspace with ZERO open panel SQLite handles (`restartedWs.frames.sqlite.handles.size === 0`).
  const restartedWs = new Workspace(crashedDir, fakeClient().client, () => {});
  t.after(() => restartedWs.close());
  assert.equal(restartedWs.frames.sqlite.handles.size, 0, "panel DB handle is unopened after restart");

  const { ws: dst } = makeWorkspace(t, "c13-wal-dst-");
  const peerInfo = {
    profileId: "owner-profile",
    serverId: "srv-wal-src",
    serverKey: "k1",
    targetId: "srv-wal-dst",
    targetKey: "k2",
    name: "Restarted Mac",
    targetName: "Dest Mac",
    verify: async () => {},
  };
  const peers = {
    available: () => true,
    hosts: async () => [{ serverId: "srv-wal-dst", name: "Dest Mac", pin: "pin" }],
    call: async (_h, op, payload) => (op === "capabilities" ? dst.nodeHost.capabilities() : dst.nodeHost.receive(peerInfo, op, payload)),
  };
  const keepIds = restartedWs.state.bots.filter((b) => b.id !== "pip").map((b) => b.id);
  const res = await runConversion(
    restartedWs,
    {
      nodeName: "WAL Node",
      botActions: [...keepIds.map((id) => ({ botId: id, action: "keep" })), { botId: "pip", action: "move", targetHostId: "srv-wal-dst" }],
    },
    { peers },
  );
  assert.equal(res.job.status, "completed", JSON.stringify(res.job));

  // Verify actual destination SQLite rows (not just hashes!) include the WAL-only row.
  const dstPanel = dst.state.panels.find((p) => p.key === "walpanel");
  assert.ok(dstPanel);
  assert.deepEqual(
    dst.spaces.dbQuery(dstPanel.id, "SELECT val FROM entries ORDER BY val").rows,
    [{ val: "in-main" }, { val: "only-in-wal" }],
  );
});

test("P1 #7: interrupted rollback recovers cleanly to wholly old state before commit or wholly new state after commit", (t) => {
  const { dir, ws } = makeWorkspace(t, "c13-atomic-rb-");
  ws.panels.write("pip", "c1", {
    key: "atomic",
    title: "Atomic",
    sqlite: true,
    blocks: [{ type: "html", html: "<p>v1 html</p>", data: { v: 1 }, sqlite: true }],
  });
  const panel = ws.state.panels.find((p) => p.key === "atomic");
  const fid = panel.blocks[0].frame;
  ws.spaces.dbExec(panel.id, "CREATE TABLE log (entry TEXT)");
  ws.spaces.dbExec(panel.id, "INSERT INTO log VALUES (?)", ["v1-row"]);

  ws.panels.write("pip", "c1", {
    key: "atomic",
    title: "Atomic v2",
    revision: panel.revision,
    blocks: [{ type: "html", html: "<p>v2 html</p>", data: { v: 2 } }],
  });
  ws.spaces.dbExec(panel.id, "INSERT INTO log VALUES (?)", ["v2-row"]);

  // Case A: Interrupted BEFORE atomic commit point -> recovery yields wholly OLD (v2) state.
  assert.throws(() => ws.frames.rollback(fid, "v1", { _failAt: "beforeCommit" }), /before rollback commit/i);
  ws.frames.recoverPendingRollback(fid);
  assert.equal(ws.frames.html(fid), "<p>v2 html</p>");
  assert.deepEqual(ws.frames.data(fid), { v: 2 });
  assert.equal(ws.frames.readLiveVersionId(fid), "v2");
  assert.deepEqual(ws.spaces.dbQuery(panel.id, "SELECT entry FROM log ORDER BY entry").rows, [{ entry: "v1-row" }, { entry: "v2-row" }]);

  // Case B: Interrupted AFTER DB restore and BEFORE HTML/JSON/live restore -> restart recovery completes wholly NEW (v1) state!
  assert.throws(() => ws.frames.rollback(fid, "v1", { _failAt: "afterDb" }), /after database restore/i);
  // Before recovery, HTML on disk is still v2 while rollback.pending.json is committed.
  assert.equal(existsSync(join(dir, "frames", `${fid}.versions`, "rollback.pending.json")), true);
  ws.close();

  // Simulated process restart: fresh Workspace constructor runs recoverAllPendingRollbacks()!
  const restarted = new Workspace(dir, fakeClient().client, () => {});
  t.after(() => restarted.close());
  assert.equal(existsSync(join(dir, "frames", `${fid}.versions`, "rollback.pending.json")), false, "pending journal cleaned up");
  assert.equal(restarted.frames.html(fid), "<p>v1 html</p>");
  assert.deepEqual(restarted.frames.data(fid), { v: 1 });
  assert.equal(restarted.frames.readLiveVersionId(fid), "v1");
  const restartedPanel = restarted.state.panels.find((p) => p.key === "atomic");
  assert.deepEqual(restarted.spaces.dbQuery(restartedPanel.id, "SELECT entry FROM log ORDER BY entry").rows, [{ entry: "v1-row" }]);
});

test("P0 #3: desktop unified DB/version/snapshot routing routes strictly by panel ID, preserves payloads, and fails closed when host is unavailable", () => {
  // Local panel with hostile SQL & params containing another host's scoped ID stays local and untouched.
  const spoofedB = scopeId("srv-b", "leak");
  const spoofedParam = scopeId("srv-b", "secret");
  const localSql = `SELECT '${spoofedB}' AS x WHERE tag = ?`;
  const localParams = [spoofedParam];
  for (const method of ["spaces.dbQuery", "spaces.dbExec"]) {
    const r = routeUnifiedCall(method, ["p_local", localSql, localParams], { availableHostIds: ["srv-b"] });
    assert.deepEqual(r, { kind: "local", args: ["p_local", localSql, localParams] });
  }

  // Remote panel unscopes ONLY args[0] and preserves SQL & params verbatim.
  const remotePanelScoped = scopeId("srv-b", "p_remote");
  const remoteSql = `SELECT '${scopeId("srv-b", "keep")}' AS a, '${scopeId("srv-c", "keep")}' AS b WHERE x = ?`;
  const remoteParams = [scopeId("srv-b", "keep-param")];
  const remoteRoute = routeUnifiedCall("spaces.dbQuery", [remotePanelScoped, remoteSql, remoteParams], {
    availableHostIds: ["srv-b"],
  });
  assert.deepEqual(remoteRoute, {
    kind: "remote",
    hostId: "srv-b",
    name: "spaces.dbQuery",
    args: ["p_remote", remoteSql, remoteParams],
  });

  // Unavailable remote host fails closed (never falls back to local).
  const offlinePanelScoped = scopeId("srv-offline", "p_remote");
  for (const method of ["spaces.dbQuery", "spaces.dbExec", "spaces.versions", "spaces.rollback", "spaces.exportSnapshot"]) {
    const down = routeUnifiedCall(method, [offlinePanelScoped, "SELECT 1"], { availableHostIds: ["srv-b"] });
    assert.equal(down.kind, "unavailable");
    assert.equal(down.hostId, "srv-offline");
  }
});

test("desktop hasPanelSqlite gates SQLite/versions/snapshot controls on remote and unified hosts", () => {
  assert.equal(hasPanelSqlite({ spaces: [], remote: { using: { capabilities: ["spaces-v1"] } } }), false);
  assert.equal(hasPanelSqlite({ spaces: [], remote: { using: { capabilities: ["spaces-v1", "panel-sqlite-v1"] } } }), true);
  assert.equal(
    hasPanelSqlite({ spaces: [], remote: { using: null, hosts: [{ id: "srv-old", capabilities: ["spaces-v1"] }] } }, "srv-old"),
    false,
  );
  assert.equal(
    hasPanelSqlite({ spaces: [], remote: { using: null, hosts: [{ id: "srv-new", capabilities: ["spaces-v1", "panel-sqlite-v1"] }] } }, "srv-new"),
    true,
  );
});

test("unified sidebar pin order syncs the exact same pinned order across hosts for desktop and phone", () => {
  // Single-host pin & move produce canonical pinned-first order.
  const list = [
    { id: "today", pinned: true },
    { id: "feed", pinned: true },
    { id: "launch", pinned: false },
    { id: "money", pinned: false },
  ];
  assert.deepEqual(arrangePin(list, "money", true), {
    order: ["today", "feed", "money", "launch"],
    pinned: ["today", "feed", "money"],
  });
  assert.deepEqual(arrangeStep(list, "feed", -1), {
    order: ["feed", "today", "launch", "money"],
    pinned: ["feed", "today"],
  });

  // Multi-host unified pin order synced via team.views[person].spaces.pinOrder -> pinRank.
  const pinOrder = ["host:srv-b:custom-b", "builtin:today", "host:srv-a:custom-a"];
  const teamA = { views: { owner: { spaces: { order: ["s-today-a", "custom-a"], pinned: ["s-today-a", "custom-a"], pinOrder } } } };
  const teamB = { views: { owner: { spaces: { order: ["custom-b", "s-today-b"], pinned: ["custom-b", "s-today-b"], pinOrder } } } };

  const recordsA = [
    { id: "s-today-a", name: "Today", builtin: "today", createdBy: "owner", rev: 1, updatedAt: 100, items: [] },
    { id: "custom-a", name: "Alpha", createdBy: "owner", rev: 1, updatedAt: 100, items: [] },
  ];
  const recordsB = [
    { id: "s-today-b", name: "Today", builtin: "today", createdBy: "owner", rev: 1, updatedAt: 100, items: [] },
    { id: "custom-b", name: "Beta", createdBy: "owner", rev: 1, updatedAt: 100, items: [] },
  ];

  const viewA = spaceView(teamA, recordsA, "owner", { serverId: "srv-a" });
  const viewB = spaceView(teamB, recordsB, "owner", { serverId: "srv-b" });

  assert.equal(viewA.find((s) => s.id === "s-today-a").pinRank, 1);
  assert.equal(viewA.find((s) => s.id === "custom-a").pinRank, 2);
  assert.equal(viewB.find((s) => s.id === "custom-b").pinRank, 0);
  assert.equal(viewB.find((s) => s.id === "s-today-b").pinRank, 1);

  const merged = mergeUnifiedDesktopSpaces([
    { hostId: "local", hostName: "Mac", online: true, spaces: viewA },
    {
      hostId: "srv-b",
      hostName: "Linux",
      online: true,
      spaces: viewB.map((s) => ({ ...s, id: "srv-b~" + s.id, hostId: "srv-b", hostName: "Linux" })),
    },
  ]);
  assert.deepEqual(
    merged.filter((s) => s.pinned).map((s) => s.id),
    ["srv-b~custom-b", "unified~builtin~today", "custom-a"],
  );
});
