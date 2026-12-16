// Phone uploads with an uploadId, and reference-aware cleanup (desktop/link/uploads.mjs, desktop/upload-references.mjs).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Uploads, UploadFailure } from "../desktop/link/uploads.mjs";
import { uploadReferences } from "../desktop/upload-references.mjs";

const b64 = (text) => Buffer.from(text).toString("base64");
const WEEK = 7 * 24 * 60 * 60_000;

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "link-uploads-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function uploads(t, options = {}) {
  const made = new Uploads({ dir: scratch(t), ...options });
  t.after(() => made.dispose());
  return made;
}
const used = (u, device) => u.files(device).reduce((sum, file) => sum + file.size, 0);
const age = (path, ms) => {
  const when = new Date(Date.now() - ms);
  utimesSync(path, when, when);
};

test("a file sent again with the same uploadId returns the same record and counts once", async (t) => {
  const u = uploads(t);
  const uploadId = randomUUID();
  const first = await u.put("phone", { uploadId, name: "a.txt", data: b64("x".repeat(20)) });
  assert.equal(first.uploadId, uploadId);
  assert.ok(first.path.endsWith(uploadId + "-a.txt"));
  assert.equal(statSync(first.path).mode & 0o777, 0o600);
  const again = await u.put("phone", { uploadId, name: "a.txt", data: b64("x".repeat(20)) });
  assert.equal(again.path, first.path);
  assert.equal(again.size, 20);
  assert.equal(used(u, "phone"), 20, "kept once");
  assert.deepEqual(readdirSync(join(u.root, "phone")), [uploadId + "-a.txt"], "no .partial left");

  // In parts, too: the retry's parts aren't counted on top of the kept file.
  const parted = randomUUID();
  const p1 = await u.put("phone", { uploadId: parted, name: "b.txt", data: b64("abc"), last: false });
  await u.put("phone", { id: p1.id, data: b64("def"), last: true });
  const r1 = await u.put("phone", { uploadId: parted, name: "b.txt", data: b64("abc"), last: false });
  const done = await u.put("phone", { id: r1.id, data: b64("def"), last: true });
  assert.equal(readFileSync(done.path, "utf8"), "abcdef");
  assert.equal(used(u, "phone"), 26);
});

test("concurrent commits of one uploadId keep one file", async (t) => {
  const u = uploads(t);
  const uploadId = randomUUID();
  const [a, b] = await Promise.all([u.put("phone", { uploadId, name: "c.txt", data: b64("same") }), u.put("phone", { uploadId, name: "c.txt", data: b64("same") })]);
  assert.equal(a.path, b.path);
  assert.deepEqual(readdirSync(join(u.root, "phone")), [uploadId + "-c.txt"]);
});

test("different bytes under a kept uploadId are refused with 409", async (t) => {
  const u = uploads(t);
  const uploadId = randomUUID();
  const kept = await u.put("phone", { uploadId, name: "d.txt", data: b64("one") });
  await assert.rejects(u.put("phone", { uploadId, name: "d.txt", data: b64("two") }), (error) => error instanceof UploadFailure && error.status === 409);
  assert.equal(readFileSync(kept.path, "utf8"), "one");
  assert.deepEqual(readdirSync(join(u.root, "phone")), [uploadId + "-d.txt"]);
});

test("low disk space refuses the full size and drops only the failing partial if space changes", async (t) => {
  let free = 13;
  const u = uploads(t, { limits: { file: 4, reserve: 5 }, available: () => free });
  const kept = await u.put("phone", { name: "kept", data: b64("keep") });
  const part = { uploadId: randomUUID(), name: "f.bin", data: b64("abc"), totalBytes: 9, last: false };
  await assert.rejects(u.put("phone", part, "http"), { status: 507 });
  free = 14;
  const first = await u.put("phone", part, "http");
  free = 10;
  await assert.rejects(u.put("phone", { id: first.id, offset: 3, totalBytes: 9, data: b64("defghi"), last: true }, "http"), { status: 507 });
  assert.deepEqual(readdirSync(join(u.root, "phone")), [basename(kept.path)]);
  free = 5;
  await assert.rejects(u.put("phone", { name: "new", data: b64("x") }), { status: 507 });
  await assert.rejects(u.put("phone", { uploadId: "not-a-uuid", name: "g.bin", data: b64("x") }), /can't be sent/);
});

test("direct totals are immutable across paths, retries, pauses and the final receipt", async t => {
  let now = Date.now();
  const u = uploads(t, { now: () => now, limits: { file: 4 } });
  const start = { uploadId: randomUUID(), name: "video", data: b64("abcd"), totalBytes: 8, last: false };
  await assert.rejects(u.put("phone", { ...start, via: "peer" }, "relay"), /direct/);
  const first = await u.put("phone", start, "peer");
  const end = { id: first.id, offset: 4, totalBytes: 8, data: b64("efgh"), last: true };
  for (const totalBytes of [undefined, 4, 8]) await assert.rejects(u.put("phone", { ...end, totalBytes }, "relay"));
  await assert.rejects(u.put("phone", { ...end, totalBytes: 9 }, "http"));
  await assert.rejects(u.put("phone", { ...end, data: b64("e") }, "http"));
  now += 15 * 60_000;
  u.sweep();
  const result = await u.put("phone", end, "http");
  assert.equal(readFileSync(result.path, "utf8"), "abcdefgh");
  await assert.rejects(u.put("phone", end, "relay"), /direct/);
  assert.deepEqual(await u.put("phone", end, "peer"), result);
  const next = await u.put("phone", { ...start, uploadId: randomUUID() }, "peer");
  now += 25 * 60 * 60_000;
  u.sweep();
  assert.ok(!existsSync(next.path + ".partial"));
});

test("pages, SVG and scripts are kept as inert .bin files", async (t) => {
  const u = uploads(t);
  const html = await u.put("phone", { name: "page.html", data: b64("<script>1</script>") });
  assert.ok(html.path.endsWith("-page.html.bin"), html.path);
  const svg = await u.put("phone", { uploadId: randomUUID(), name: "pic", type: "image/svg+xml", data: b64("<svg/>") });
  assert.equal(svg.name, "pic.bin");
  for (const type of ["application/javascript", "text/javascript", "application/xhtml+xml"]) {
    assert.ok((await u.put("phone", { name: "x", type, data: b64("1") })).name.endsWith(".bin"), type);
  }
  assert.equal((await u.put("phone", { name: "photo.png", type: "image/png", data: b64("png") })).name, "photo.png");
});

test("a phone without uploadId works as before: no .partial, one id, a part at a time", async (t) => {
  const u = uploads(t);
  const one = await u.put("phone", { name: "notes.txt", data: b64("hello") });
  assert.equal(one.uploadId, undefined);
  assert.ok(one.path.endsWith(one.id + "-notes.txt"));
  const first = await u.put("phone", { name: "big.bin", data: b64("AAA"), last: false });
  assert.ok(existsSync(first.path), "written in place");
  const last = await u.put("phone", { id: first.id, data: b64("BBB"), last: true });
  assert.equal(readFileSync(last.path, "utf8"), "AAABBB");
  assert.ok(!readdirSync(join(u.root, "phone")).some((file) => file.endsWith(".partial")));
});

function workspaceDb(t, messages) {
  const file = join(scratch(t), "workspace.db");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE messages (chat_id TEXT NOT NULL, seq INTEGER NOT NULL, run_id TEXT, role TEXT, created_at INTEGER, data TEXT NOT NULL, PRIMARY KEY (chat_id, seq))");
  const add = db.prepare("INSERT INTO messages (chat_id, seq, role, data) VALUES (?, ?, 'user', ?)");
  messages.forEach((message, seq) => add.run("chat", seq, JSON.stringify(message)));
  db.close();
  return file;
}

test("old uploads a chat still names are kept; the rest go", async (t) => {
  const dir = scratch(t);
  const seed = new Uploads({ dir });
  seed.dispose();
  const kept = await seed.put("phone", { name: "kept.txt", data: b64("k") });
  const gone = await seed.put("phone", { name: "gone.txt", data: b64("g") });
  const partial = join(dir, "uploads", "phone", randomUUID() + "-left.txt.partial");
  const fresh = await seed.put("phone", { name: "fresh.txt", data: b64("f") });
  writeFileSync(partial, "half");
  for (const path of [kept.path, gone.path]) age(path, WEEK + 60_000);
  age(partial, 11 * 60_000);
  // Many rows, so the check reads more than one 64-row slice.
  const filler = Array.from({ length: 150 }, (_, i) => ({ role: "user", text: "message " + i }));
  const dbFile = workspaceDb(t, [...filler, { role: "user", attachments: [{ name: "kept.txt", path: kept.path, kind: "file" }] }]);
  const u = new Uploads({ dir, referenced: (paths) => uploadReferences(paths, { dbFile }) });
  t.after(() => u.dispose());
  assert.ok(!existsSync(partial), "a stale .partial goes on its own TTL");
  await u.collecting;
  assert.ok(existsSync(kept.path), "referenced");
  assert.ok(!existsSync(gone.path), "unreferenced and old");
  assert.ok(existsSync(fresh.path), "young");
});

test("cleanup removes nothing when the chats can't be read", async (t) => {
  const dir = scratch(t);
  const seed = new Uploads({ dir });
  seed.dispose();
  const a = await seed.put("phone", { name: "a.txt", data: b64("a") });
  const b = await seed.put("phone", { name: "b.txt", data: b64("b") });
  for (const path of [a.path, b.path]) age(path, WEEK + 60_000);
  const dbFile = workspaceDb(t, Array.from({ length: 100 }, (_, i) => ({ text: String(i) })));
  let reads = 0;
  const failing = (file) => {
    const db = new DatabaseSync(file, { readOnly: true });
    return {
      prepare: (sql) => {
        const statement = db.prepare(sql);
        return { all: (...args) => (++reads === 2 ? (() => { throw new Error("database is locked"); })() : statement.all(...args)) };
      },
      close: () => db.close(),
    };
  };
  const logged = [];
  const u = new Uploads({ dir, log: (line) => logged.push(line), referenced: (paths) => uploadReferences(paths, { dbFile, open: failing }) });
  t.after(() => u.dispose());
  await u.collecting;
  assert.equal(reads, 2, "failed on the second slice");
  assert.ok(existsSync(a.path) && existsSync(b.path), "nothing removed");
  assert.match(logged.join("\n"), /couldn't be checked/);
});

test("a host without a reference check removes old uploads by age, as before", async (t) => {
  const dir = scratch(t);
  const seed = new Uploads({ dir });
  seed.dispose();
  const stale = await seed.put("phone", { name: "stale.txt", data: b64("s") });
  age(stale.path, WEEK + 60_000);
  new Uploads({ dir }).dispose();
  assert.ok(!existsSync(stale.path));
});
