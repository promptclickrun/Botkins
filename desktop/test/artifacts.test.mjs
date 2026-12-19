import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { Artifacts } from "../desktop/artifacts.mjs";
import { fileDetails, openChatPath, thumbnail } from "../desktop/artifact-files.mjs";
import { ArtifactMedia } from "../desktop/artifact-media.mjs";
import { Workspace } from "./starter.mjs";
import { fakeClient } from "./fake-copilot.mjs";
import { LinkHost } from "../desktop/link/index.mjs";
import { Providers } from "../desktop/providers/index.mjs";
import { CopilotProvider } from "../desktop/providers/copilot/index.mjs";
import { LinkClient, pair } from "../desktop/remote/link-client.mjs";
import { openRoute } from "../src/shared/htmlFile.ts";
import { readMarkdownFile } from "../src/shared/markdownFile.ts";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "bk-art-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const chats = [{ id: "a", botId: "pip", title: "Brief", messages: [] }, { id: "b", botId: "pip", title: "Next", messages: [] }, { id: "c", botId: "ivy", title: "Private", messages: [] }];
  const ws = { dir, state: { chats, runs: [], bots: [{ id: "pip" }, { id: "ivy" }] }, projects: { folderFor: () => null } };
  const put = (name, body = "sample") => { const path = join(dir, name); writeFileSync(path, body); return path; };
  return { dir, index: new Artifacts(ws), ws, put };
}

test("media previews serve seek ranges and stop reading when closed", async () => {
  const media = new ArtifactMedia("botkins-app");
  const size = 2 * 1024 * 1024;
  const calls = [];
  const url = media.add("video/mp4", size, (offset, length) => {
    calls.push([offset, length]);
    return { artifact: { size }, data: Buffer.alloc(length, 7).toString("base64"), offset };
  });
  const request = (range) => new Request(url, { headers: { Range: range } });
  const part = media.response(request("bytes=100-110"));
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), "bytes 100-110/" + size);
  assert.equal((await part.arrayBuffer()).byteLength, 11);
  assert.deepEqual(calls, [[100, 11]]);
  assert.equal(media.response(request("bytes=3000000-")).status, 416);
  media.close(url);
  assert.equal(media.response(request("bytes=0-")).status, 404);
});

test("an open video stream cannot splice in ranges from a same-size replacement", async () => {
  const media = new ArtifactMedia("botkins-app");
  let version = "old";
  const url = media.add("video/mp4", 4, (offset, length) => ({
    artifact: { size: 4, version }, data: Buffer.alloc(length, 1).toString("base64"), offset,
  }), version);
  const range = (start) => media.response(new Request(url, { headers: { Range: `bytes=${start}-${start + 1}` } })).arrayBuffer();
  assert.equal((await range(0)).byteLength, 2);
  version = "new";
  await assert.rejects(range(2), /changed/);
});

test("media previews normalize m4v/codec MIME types and preserve active handles via LRU up to 64 entries", async () => {
  const media = new ArtifactMedia("botkins-app");
  const size = 16;
  const read = (offset, length) => ({ artifact: { size }, data: Buffer.alloc(length, 1).toString("base64"), offset });
  const m4vUrl = media.add("video/x-m4v", size, read);
  const m4vRes = media.response(new Request(m4vUrl, { method: "HEAD" }));
  assert.equal(m4vRes.status, 200);
  assert.equal(m4vRes.headers.get("content-type"), "video/mp4");

  const codecUrl = media.add('video/mp4; codecs="avc1.42E01E"', size, read);
  assert.equal(media.response(new Request(codecUrl, { method: "HEAD" })).headers.get("content-type"), "video/mp4");

  // Fill to 64 handles while touching m4vUrl so it stays hottest in the LRU cache.
  const extras = [];
  for (let i = 0; i < 62; i++) extras.push(media.add("video/mp4", size, read));
  assert.equal(media.response(new Request(m4vUrl, { method: "HEAD" })).status, 200);
  // Adding one more evicts the oldest untouched handle (codecUrl), not the active m4vUrl.
  media.add("video/webm", size, read);
  assert.equal(media.response(new Request(codecUrl, { method: "HEAD" })).status, 404);
  assert.equal(media.response(new Request(m4vUrl, { method: "HEAD" })).status, 200);
});

test("video thumbnail falls back to ffmpeg on headless/Linux hosts when nativeImage is absent", async (t) => {
  const probe = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
  if (probe.error || probe.status !== 0) return t.skip("ffmpeg not installed");
  const dir = mkdtempSync(join(tmpdir(), "bk-vid-thumb-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mp4 = join(dir, "clip.mp4");
  const gen = spawnSync("ffmpeg", [
    "-v", "error",
    "-f", "lavfi",
    "-i", "color=c=blue:s=320x180:d=0.6",
    "-c:v", "mpeg4",
    "-pix_fmt", "yuv420p",
    "-y", mp4,
  ], { stdio: "ignore" });
  if (gen.status !== 0) return t.skip("ffmpeg mpeg4 encoder unavailable");
  const info = fileDetails(mp4);
  assert.equal(info?.kind, "video");
  const thumb = await thumbnail(info, 256, null);
  assert.ok(thumb, "expected JPEG poster frame from ffmpeg fallback");
  assert.equal(thumb.mime, "image/jpeg");
  const jpeg = Buffer.from(thumb.data, "base64");
  assert.equal(jpeg[0], 0xff);
  assert.equal(jpeg[1], 0xd8);
});

test("artifact provenance survives a restart, filters by bot, chat and media, and prunes missing files", (t) => {
  const { index, ws, put } = fixture(t);
  const pdf = put("brief.pdf");
  const image = put("cat.jpg");
  index.record(pdf, { botId: "pip", chatId: "a", messageIndex: 0, source: "upload", time: 10 });
  index.record(image, { botId: "pip", chatId: "b", source: "tool", time: 20 });
  index.record(put("ivy.md"), { botId: "ivy", chatId: "c", source: "export", time: 30 });
  const after = new Artifacts(ws);
  const all = after.list({ botId: "pip" }).items;
  assert.deepEqual(all.map((i) => i.name), ["cat.jpg", "brief.pdf"]);
  assert.deepEqual(after.list({ botId: "pip", kind: "media" }).items.map((i) => i.kind), ["image"]);
  assert.deepEqual(after.list({ botId: "pip", chatId: "a", kind: "files" }).items.map((i) => i.chatTitle), ["Brief"]);
  // In an owner chat, existing host files resolve directly by path even when another bot created them; missing files return null.
  assert.deepEqual(after.resolve({ chatId: "c", paths: [pdf, image, join(ws.dir, "missing.pdf")] }).items.map((i) => i?.name ?? null), ["brief.pdf", "cat.jpg", null]);
  // In a chat a team member started, resolve stays restricted to indexed artifacts for that bot/chat.
  ws.state.chats.find((c) => c.id === "c").createdBy = "m_1";
  assert.deepEqual(after.resolve({ chatId: "c", paths: [pdf, image] }).items, [null, null]);
  delete ws.state.chats.find((c) => c.id === "c").createdBy;
  assert.equal(after.read(all[1].id, { offset: 1, length: 2 }).data, Buffer.from("am").toString("base64"));
  assert.equal(after.read(all[1].path, { offset: 1, length: 2 }).nextOffset, 3);
  renameSync(put("edited.pdf", "updated"), pdf);
  assert.equal(Buffer.from(after.read(all[1].id).data, "base64").toString(), "updated");
  rmSync(image);
  assert.deepEqual(after.list({ botId: "pip" }).items.map((i) => i.name), ["brief.pdf"]);
  assert.throws(() => after.read(image));
});

test("Markdown opens in the reader, including attachments with generic MIME and files identified by MIME alone", () => {
  for (const file of [{ name: "Guide.MD", mime: "text/plain" }, { path: "C:\\work\\Notes.markdown" }, { name: "post.mdx" }, { name: "intro.mdown" }, { mime: "text/x-markdown; charset=utf-8" }]) {
    assert.equal(openRoute(file, false), "markdown");
    assert.equal(openRoute(file, true), "markdown");
  }
  assert.equal(openRoute({ kind: "folder", name: "notes.md" }, false), "path");
  assert.equal(openRoute({ name: "notes.md", url: "https://example.com" }, true), "link");
});

test("Markdown reads a whole version across a split UTF-8 character and refuses a torn or truncated edit", async (t) => {
  const { index, dir, put } = fixture(t);
  mkdirSync(join(dir, "files"));
  const text = "a".repeat(512 * 1024 - 1) + "\u2603\nend";
  const path = put("files/large.md", text);
  const decode = data => Buffer.from(data, "base64");
  const read = async (offset, length) => index.read(path, { offset, length });
  const doc = await readMarkdownFile(read, decode);
  assert.equal(doc.markdown, text);
  assert.equal(doc.version, fileDetails(path).version);
  await assert.rejects(readMarkdownFile(async (offset, length) => {
    if (offset) put("files/large.md", text + " changed");
    return read(offset, length);
  }, decode), /changed/);
  await assert.rejects(readMarkdownFile(async (...args) => ({ ...await read(...args), nextOffset: null }), decode), /incomplete/i);
});

test("saving Markdown keeps the artifact identity, rejects stale edits and leaves managed plans alone", (t) => {
  const { index, ws, put, dir } = fixture(t);
  ws.notify = t.mock.fn();
  mkdirSync(join(dir, "files"));
  const path = put("files/guide.md", "first");
  if (process.platform !== "win32") chmodSync(path, 0o640);
  const access = () => { const { uid, gid, mode } = statSync(path); return { uid, gid, mode }; };
  const original = access();
  const file = index.record(path, { botId: "pip", chatId: "a", source: "media" });
  const before = index.revision;
  const next = index.saveMarkdown(file.id, { version: file.version, markdown: "# Revised\n" });
  assert.equal(readFileSync(path, "utf8"), "# Revised\n");
  assert.deepEqual(access(), original);
  assert.equal(index.list({ botId: "pip" }).items[0].version, next.version);
  assert.equal(index.revision, before + 1);
  assert.equal(ws.notify.mock.callCount(), 1);
  assert.throws(() => index.saveMarkdown(file.id, { version: file.version, markdown: "stale" }), /changed/);
  assert.equal(readFileSync(path, "utf8"), "# Revised\n");
  index.saveMarkdown(path, { version: next.version, markdown: "" });
  assert.equal(readFileSync(path, "utf8"), "");
  mkdirSync(join(dir, "chat-plans"));
  for (const other of [put("chat-plans/revision.md"), put("files/guide.txt")]) {
    assert.throws(() => index.saveMarkdown(other, { version: fileDetails(other).version, markdown: "changed" }), /read.only|Markdown/);
    assert.equal(readFileSync(other, "utf8"), "sample");
  }
});

test("file versions follow the bytes, not the message or the artifact id", (t) => {
  const { index, put } = fixture(t);
  const path = put("form.pdf", "first");
  utimesSync(path, 1000, 1000);
  const direct = index.read(path).artifact;
  assert.equal(typeof direct.version, "string");
  chmodSync(path, 0o400);
  assert.equal(index.read(path).artifact.version, direct.version, "metadata changes do not invalidate file contents");
  chmodSync(path, 0o600);
  const context = { botId: "pip", chatId: "a", messageIndex: 1, source: "media", time: 10 };
  const sent = index.record(path, context);
  assert.notEqual(sent.id, direct.id);
  assert.equal(sent.version, direct.version);
  const revision = index.revision;
  index.record(path, context);
  assert.equal(index.revision, revision, "revisiting unchanged media is a no-op");

  put("form.pdf", "other");
  utimesSync(path, 2000, 2000);
  const next = index.read(sent.id);
  assert.equal(Buffer.from(next.data, "base64").toString(), "other");
  assert.equal(next.artifact.time, sent.time);
  assert.equal(next.artifact.size, sent.size);
  assert.notEqual(next.artifact.version, sent.version);
  assert.equal(index.list({ botId: "pip" }).items[0].version, next.artifact.version);
  assert.equal(index.resolve({ chatId: "a", paths: [path] }).items[0].version, next.artifact.version);
  assert.equal(index.record(path, context).version, next.artifact.version);
  assert.ok(index.revision > revision, "a rewritten interim attachment notifies clients");
  const resent = index.record(path, { ...context, messageIndex: 2, time: 20 });
  assert.notEqual(resent.id, sent.id);
  assert.equal(resent.version, next.artifact.version);
  assert.equal(index.read(path).artifact.version, resent.version);
});

test("a team member opens the uploads and MEDIA: files of chats they are in, and nothing else", (t) => {
  const { index, ws, dir, put } = fixture(t);
  ws.state.chats.find((c) => c.id === "a").createdBy = "m_1";
  ws.inChat = (chatId, person) => ws.state.chats.find((c) => c.id === chatId)?.createdBy === person;
  const upload = put("upload.png", "png");
  const reply = put("reply.png", "png");
  const other = put("other.png", "png");
  const loose = put("loose.txt", "secret");
  index.record(upload, { botId: "pip", chatId: "a", source: "upload" });
  index.record(reply, { botId: "pip", chatId: "a", source: "media" });
  index.record(other, { botId: "pip", chatId: "b", source: "media" });
  // A MEDIA: line can name a file through a link to its folder (/opt/data -> /srv/hermes on a server).
  const alias = join(realpathSync(dir), "..", "bk-alias-" + Date.now());
  symlinkSync(realpathSync(dir), alias);
  t.after(() => rmSync(alias, { force: true }));

  const names = (answer) => answer.items.map((item) => item?.name ?? null);
  assert.deepEqual(names(index.resolve({ chatId: "a", paths: [upload, join(alias, "reply.png"), other, loose] }, "m_1")), ["upload.png", "reply.png", null, null]);
  assert.throws(() => index.resolve({ chatId: "b", paths: [other] }, "m_1"), /unavailable/);
  const id = index.resolve({ chatId: "a", paths: [reply] }, "m_1").items[0].id;
  assert.equal(Buffer.from(index.read(id, {}, "m_1").data, "base64").toString(), "png");
  assert.equal(Buffer.from(index.read(upload, {}, "m_1").data, "base64").toString(), "png");
  // Another chat's file and any file not in the index are refused to the member, by id or by path.
  assert.throws(() => index.read(other, {}, "m_1"), /unavailable/);
  assert.throws(() => index.read(loose, {}, "m_1"), /unavailable/);
  assert.equal(index.thumbnail(loose, {}, undefined, "m_1"), null);
  assert.equal(index.thumbnail(other, {}, undefined, "m_2"), null);
  // The owner still reads any file by path.
  assert.equal(Buffer.from(index.read(loose).data, "base64").toString(), "secret");
});

test("lookups check only candidate chats, once per request, and recheck after an invite changes", (t) => {
  const { index, ws, put, dir } = fixture(t);
  const visible = new Set(["a", "b"]);
  const checks = [];
  ws.inChat = (chat, person) => { checks.push(chat); return person === "m" && visible.has(chat); };
  const shared = put("shared.txt");
  const other = put("other.txt");
  const first = index.record(shared, { botId: "pip", chatId: "b", source: "upload", time: 1 });
  const second = index.record(other, { botId: "pip", chatId: "b", source: "upload", time: 2 });
  index.record(shared, { botId: "ivy", chatId: "c", source: "tool", time: 3 });
  index.record(shared, { botId: "pip", source: "export", time: 4 });
  ws.state.chats.push({ id: "d", botId: "pip" });
  index.record(put("unrelated.txt"), { botId: "pip", chatId: "d", source: "media" });
  const query = { chatId: "a", paths: [shared, other, join(dir, "missing"), shared] };
  const ids = () => index.resolve(query, "m").items.map(item => item?.id ?? null);
  assert.deepEqual(ids(), [first.id, second.id, null, first.id]);
  assert.deepEqual(checks.splice(0), ["a", "b"]);
  assert.throws(() => index.resolve(query, "stranger"), /unavailable/);
  assert.deepEqual(checks.splice(0), ["a"]);
  assert.equal(index.read(first.id, {}, "m").artifact.id, first.id);
  assert.deepEqual(checks.splice(0), ["b"]);
  visible.delete("b");
  assert.deepEqual(ids(), [null, null, null, null]);
  assert.deepEqual(checks.splice(0), ["a", "b"]);
  assert.throws(() => index.read(first.id, {}, "m"), /unavailable/);
  assert.equal(index.thumbnail(second.id, {}, undefined, "m"), null);
  assert.deepEqual(checks.splice(0), ["b", "b"]);
  visible.add("b");
  assert.equal(ids()[0], first.id);
  visible.delete("a");
  assert.throws(() => ids(), /unavailable/);
});

test("a project attachment grants only its id and loses access as soon as it is detached", (t) => {
  const { index, ws, put } = fixture(t);
  const path = put("project.txt");
  const { id } = index.record(path, { botId: "pip", chatId: "a", source: "upload" });
  ws.inChat = () => false;
  ws.teamOf = () => ({
    members: [{ id: "m", groupId: "g" }], groups: [{ id: "g", roleId: "r" }],
    roles: [{ id: "r", projects: ["p"], perms: { projects: ["view", "files"] } }],
  });
  ws.state.projects = [{ id: "p", artifacts: [id] }];
  assert.equal(index.open(id, "m").artifact.id, id);
  assert.equal(index.open(path, "m"), null);
  ws.state.projects[0].artifacts = [];
  assert.equal(index.open(id, "m"), null);
});

test("same-path matches prefer this chat, then time and id, without reordering unscoped reads", (t) => {
  const { index, ws, put, dir } = fixture(t);
  mkdirSync(join(dir, "docs"));
  const path = realpathSync(put("docs/report.txt"));
  const add = (botId, chatId, time, source) => index.record(path, { botId, chatId, source, time }).id;
  const sibling = add("pip", "b", 50, "media");
  const latest = add("ivy", "c", 100, "media");
  const tied = [add("pip", "a", 1, "media"), add("pip", "a", 1, "upload")];
  const winner = tied.sort((a, b) => a.localeCompare(b))[0];
  ws.inChat = () => true;
  const resolve = (chatId, person) => index.resolve({ chatId, paths: [path] }, person).items[0]?.id;
  assert.equal(resolve("a"), winner);
  assert.equal(resolve("a", "m"), winner);
  assert.equal(resolve("b", "m"), sibling);
  assert.equal(index.open(path, "m").artifact.id, latest);
  const group = { id: "group", botId: "pip" };
  ws.state.chats.push(group);
  assert.equal(resolve(group.id, "m"), sibling);
  group.botIds = ["pip", "ivy"];
  assert.equal(resolve(group.id, "m"), latest);
  assert.equal(resolve("a", "m"), winner);
  symlinkSync(realpathSync(join(dir, "docs")), join(dir, "alias"), "junction");
  const alias = join(dir, "alias", "report.txt");
  assert.equal(index.resolve({ chatId: "a", paths: [alias] }, "m").items[0].id, winner);
  assert.equal(index.open(alias, "m").artifact.id, sibling, "an unscoped alias uses original index order");
});

test("nested shares keep index order for open and chat priority for resolve, including revoked child ids", (t) => {
  const { index, ws, dir, put } = fixture(t);
  mkdirSync(join(dir, "outer", "inner"), { recursive: true });
  const path = realpathSync(put("outer/inner/doc.txt"));
  const invited = new Set(["a", "b"]);
  ws.inChat = chat => invited.has(chat);
  index.record(join(dir, "outer"), { botId: "pip", chatId: "b", source: "tool", time: 2 });
  index.record(join(dir, "outer", "inner"), { botId: "pip", chatId: "a", source: "tool", time: 1 });
  const fromOuter = index.open(path, "m").artifact;
  const resolve = () => index.resolve({ chatId: "a", paths: [path] }, "m").items[0];
  assert.equal(fromOuter.chatId, "b");
  assert.equal(resolve().chatId, "a");
  assert.equal(index.read(fromOuter.id, {}, "m").artifact.path, path);
  invited.delete("b");
  assert.equal(index.open(fromOuter.id, "m"), null);
  assert.equal(index.open(path, "m").artifact.chatId, "a");
  invited.clear();
  assert.equal(index.open(path, "m"), null);
});

test("folder browsing pages children without adding them to the top level or following links outside", (t) => {
  const { index, dir, put } = fixture(t);
  const folder = join(dir, "folder");
  mkdirSync(folder);
  for (let i = 0; i < 52; i++) writeFileSync(join(folder, i + ".txt"), "hello");
  const secret = put("private.txt", "private");
  const elsewhere = join(dir, "outside");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(folder, "pointer"), "junction");
  const { id } = index.record(folder, { botId: "pip", chatId: "a", source: "upload", time: 1 });
  const resolved = index.resolve({ chatId: "a", paths: [folder, folder + "/"] });
  assert.deepEqual(resolved.items.map((item) => item?.id), [id, id]);
  const first = index.list({ botId: "pip", folder: id });
  assert.equal(first.items.length, 50);
  const rest = index.list({ botId: "pip", folder: id, cursor: first.nextCursor });
  assert.equal(rest.items.length, 2);
  assert.equal(new Set([...first.items, ...rest.items].map((i) => i.id)).size, 52);
  assert.equal(index.read(first.items[0].id).data, Buffer.from("hello").toString("base64"));
  assert.equal(index.list({ botId: "pip" }).items.length, 1);
  // Owner reads and folder browsing work on any existing file/folder on the computer (no workspace-only gate),
  // while missing paths and symlinks outside a folder stay rejected.
  assert.equal(Buffer.from(index.read(secret).data, "base64").toString(), "private");
  assert.throws(() => index.read(join(dir, "does-not-exist.txt")), /unavailable/);
  writeFileSync(join(elsewhere, "note.txt"), "outside");
  symlinkSync(secret, join(elsewhere, "link.txt"));
  assert.deepEqual(index.list({ botId: "pip", folder: elsewhere }).items.map((i) => i.name), ["note.txt"]);
  assert.throws(() => index.list({ botId: "ivy", folder: id }));
});

test("a folder's page is folders first then names, says what is left, and looks only at the entries it sends", (t) => {
  const { index, dir } = fixture(t);
  const folder = join(dir, "big");
  mkdirSync(join(folder, "sub"), { recursive: true });
  for (let i = 0; i < 120; i++) writeFileSync(join(folder, "f" + i + ".txt"), "x");
  writeFileSync(join(folder, "pic.png"), "png");
  const { id } = index.record(folder, { botId: "pip", chatId: "a", source: "upload", time: 1 });
  const first = index.list({ botId: "pip", folder: id });
  assert.deepEqual(first.items.slice(0, 4).map((i) => i.name), ["sub", "f0.txt", "f1.txt", "f2.txt"], "folders first, then natural order");
  assert.equal(first.items.length, 50);
  assert.equal(first.remaining, 72);
  assert.equal(first.items.at(-1).name, "f48.txt");
  const names = [...first.items];
  for (let cursor = first.nextCursor; cursor; ) {
    const page = index.list({ botId: "pip", folder: id, cursor });
    names.push(...page.items);
    cursor = page.nextCursor;
    if (!cursor) assert.equal(page.remaining, 0);
  }
  assert.equal(new Set(names.map((i) => i.id)).size, 122, "every entry once");
  // The filter applies inside a folder too, and a cursor for one view is refused in another.
  assert.deepEqual(index.list({ botId: "pip", folder: id, kind: "media" }).items.map((i) => i.name), ["pic.png"]);
  assert.throws(() => index.list({ botId: "pip", folder: id, kind: "files", cursor: first.nextCursor }), /Invalid artifact cursor/);
  // An entry removed above the page's end before the next page: nothing after it is skipped.
  const second = index.list({ botId: "pip", folder: id, cursor: first.nextCursor });
  rmSync(join(folder, "f0.txt"));
  rmSync(join(folder, "f10.txt"));
  const again = index.list({ botId: "pip", folder: id, cursor: first.nextCursor });
  assert.deepEqual(again.items.map((i) => i.id), second.items.map((i) => i.id), "the next page is the same page");
  // Removing the folder after it was listed: the next page says it is gone.
  rmSync(folder, { recursive: true });
  assert.throws(() => index.list({ botId: "pip", folder: id, cursor: first.nextCursor }));
});

test("the open IPC opens documents and folders, reveals executables, and rejects missing paths", async (t) => {
  const { dir, put } = fixture(t);
  const calls = [];
  const shell = { openPath: async (path) => (calls.push(["open", path]), ""), showItemInFolder: (path) => calls.push(["reveal", path]) };
  const doc = put("report.txt");
  const bundle = join(dir, "Test.app");
  mkdirSync(bundle);
  const exe = put("run.command", "#!/bin/sh");
  const renamed = put("renamed.txt", Buffer.from("7f454c46", "hex"));
  chmodSync(exe, 0o755);
  await openChatPath(shell, doc, "open");
  await openChatPath(shell, dir, "open");
  await openChatPath(shell, exe, "open");
  await openChatPath(shell, renamed, "open");
  await openChatPath(shell, bundle, "open");
  await openChatPath(shell, doc, "reveal");
  await assert.rejects(openChatPath(shell, join(dir, "gone"), "open"));
  assert.deepEqual(calls.map(([action]) => action), ["open", "open", "reveal", "reveal", "reveal", "reveal"]);
});

test("an actual workspace turn records uploads, successful tool writes and MEDIA with their originating messages", async (t) => {
  const { dir, put } = fixture(t);
  const upload = put("given.txt");
  const secret = put("unrelated.txt");
  const output = join(dir, "files", "pip", "photo.png");
  const fake = fakeClient(async (_id, _message, sdk) => {
    sdk.emit({ type: "tool.execution_start", data: { toolName: "write", toolCallId: "w", arguments: { file_path: output } } });
    writeFileSync(output, "sample");
    sdk.emit({ type: "tool.execution_complete", data: { toolCallId: "w", success: true } });
    return { data: { content: 'MEDIA:"' + output + '"\nMEDIA:"' + secret + '"' } };
  });
  const ws = new Workspace(dir, fake.client, () => {});
  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Make a photo", { attachments: [upload] });
  const items = ws.artifacts.list({ botId: "pip", chatId }).items;
  assert.deepEqual(items.map((a) => [a.source, a.messageIndex, a.name]).sort(), [
    ["media", 1, "photo.png"], ["media", 1, "unrelated.txt"], ["tool", 0, "photo.png"], ["upload", 0, "given.txt"],
  ]);
  assert.equal(ws.artifacts.resolve({ chatId, paths: [secret] }).items[0]?.name, "unrelated.txt");
});

test("a picture a small model names loosely still shows: a relative path, a Markdown image or a bold label, buried in a long reply", async (t) => {
  const { dir, put } = fixture(t);
  const own = join(dir, "files", "pip");
  mkdirSync(join(own, "shots"), { recursive: true });
  writeFileSync(join(own, "chart.png"), "png");
  writeFileSync(join(own, "shots", "two.png"), "png");
  writeFileSync(join(own, "three.png"), "png");
  const elsewhere = put("elsewhere.png");
  const reply = [
    "Here is a long answer with several paragraphs before the pictures.",
    "",
    "Some more text, then the first one: MEDIA: chart.png and a sentence after it.",
    "",
    "![second](" + join(own, "shots", "two.png") + ")",
    "**MEDIA:** " + join(own, "three.png"),
    "MEDIA: missing.png",
    "MEDIA: ../elsewhere.png",
    "```",
    "MEDIA: chart.png",
    "```",
    "And a closing paragraph.",
  ].join("\n");
  const fake = fakeClient(async () => ({ data: { content: reply } }));
  const ws = new Workspace(dir, fake.client, () => {});
  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Show me the charts");
  const text = ws.chat(chatId).messages.at(-1).text;
  assert.match(text, new RegExp("first one: MEDIA: " + join(own, "chart.png").replace(/[/\\.]/g, "\\$&") + " and a sentence"));
  assert.match(text, /\nMEDIA: .*two\.png\n/);
  assert.match(text, /\nMEDIA: .*three\.png\n/);
  assert.match(text, /MEDIA: missing\.png/, "a name that isn't a file is left as written");
  assert.match(text, /MEDIA: \.\.\/elsewhere\.png/, "a name outside the bot's folder is left as written");
  assert.match(text, /```\nMEDIA: chart\.png\n```/, "a code block is left alone");
  const shown = ws.artifacts.list({ botId: "pip", chatId }).items.filter((a) => a.source === "media").map((a) => a.name).sort();
  assert.deepEqual(shown, ["chart.png", "three.png", "two.png"]);
  assert.equal(ws.artifacts.resolve({ chatId, paths: [elsewhere] }).items[0]?.name, "elsewhere.png");
});

test("every chat's instructions say how to write MEDIA:, with the bot's own folder", (t) => {
  const { dir } = fixture(t);
  const ws = new Workspace(dir, fakeClient().client, () => {});
  const chat = ws.chat(ws.createChat("pip"));
  const { head } = ws.instructionParts(chat, ws.bot("pip")).fixed;
  const folder = join(dir, "files", "pip");
  assert.ok(head.includes("MEDIA: " + join(folder, "report.pdf")), head);
  // Every kind of file goes as a MEDIA: line, not only pictures: bots pasted paths for the rest.
  assert.match(head, /a file of any kind \(picture, audio, video, PDF, HTML, spreadsheet, archive\)/);
  assert.match(head, /any other file as a card that opens it/);
  assert.match(head, /Never send a bare path, a relative path, a Markdown link or a Markdown image instead/);
  assert.ok(head.includes("Save what you make in " + folder));
  assert.match(head, /Any file you send with MEDIA: shows from anywhere on this computer/);
  // A chat a team member started keeps every file to the bot's own folders (desktop/artifact-events.mjs).
  const member = ws.instructionParts({ ...chat, createdBy: "m_1" }, ws.bot("pip")).fixed.head;
  assert.doesNotMatch(member, /show from anywhere/);
  assert.match(member, /Files show only from your folders/);
});

test("a paired client pages and reads indexed artifacts over the link", async (t) => {
  const { dir, put } = fixture(t);
  const ws = new Workspace(dir, fakeClient().client, () => {});
  const chatId = ws.createChat("pip");
  const item = ws.artifacts.record(put("shared.txt", "hello"), { botId: "pip", chatId, source: "export" });
  const exported = { name: "report.csv", text: "one,two\n" };
  assert.deepEqual(ws.artifacts.exported(exported, "pip"), exported);
  const saved = ws.artifacts.list({ botId: "pip" }).items.find((row) => row.name === "report.csv");
  assert.equal(saved.chatId, undefined);
  assert.equal(Buffer.from(ws.artifacts.read(saved.id).data, "base64").toString(), exported.text);
  const methods = { "artifacts.list": (args) => ws.artifacts.list(args), "artifacts.read": (...args) => ws.artifacts.read(...args), "artifacts.resolve": (args) => ws.artifacts.resolve(args), "artifacts.thumbnail": (...args) => ws.artifacts.thumbnail(...args), "artifacts.saveMarkdown": (...args) => ws.artifacts.saveMarkdown(...args) };
  const host = new LinkHost({ dir: join(dir, "wire"), port: 0, relay: false, backend: {
    info: () => ({ app: "botkins" }), capabilities: ["artifacts-v1", "markdown-files-v1"], snapshot: () => ws.snapshot(), subscribe: () => () => {},
    call: (name, args) => methods[name](...args),
  } });
  let phone;
  try {
    await host.setEnabled(true);
    const identity = await pair(fetch, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "Fixture", platform: "ios" });
    phone = new LinkClient(identity, { fetch, onState() {}, onParts() {} });
    const page = await phone.call("artifacts.list", { botId: "pip", chatId });
    assert.equal(page.items[0].id, item.id);
    assert.equal((await phone.call("artifacts.read", item.id, { length: 2 })).nextOffset, 2);
    assert.equal(await phone.call("artifacts.thumbnail", item.id, { size: 160 }), null, "text uses the file icon");
    const outsideFile = put("outside-doc.txt", "readable anywhere");
    const missingFile = join(dir, "missing-doc.txt");
    const resolved = await phone.call("artifacts.resolve", { chatId, paths: [item.path, outsideFile, missingFile] });
    assert.deepEqual(resolved.items.map((i) => i?.id ?? null), [item.id, realpathSync(outsideFile), null]);
    assert.equal(resolved.items[0].version, page.items[0].version);
    writeFileSync(item.path, "world");
    utimesSync(item.path, 1000, 1000);
    const changed = await phone.call("artifacts.read", item.id);
    assert.equal(Buffer.from(changed.data, "base64").toString(), "world");
    assert.notEqual(changed.artifact.version, page.items[0].version);
    assert.equal(Buffer.from((await phone.call("artifacts.read", outsideFile)).data, "base64").toString(), "readable anywhere");
    await assert.rejects(phone.call("artifacts.read", missingFile), /unavailable/);
    mkdirSync(join(dir, "link", "uploads"), { recursive: true });
    const path = put("link/uploads/Phone.md", "# Before\n");
    const { artifact } = await phone.call("artifacts.read", path);
    const text = { version: artifact.version, markdown: "# After\n" };
    const savedFile = await phone.call("artifacts.saveMarkdown", path, text);
    assert.equal(readFileSync(path, "utf8"), text.markdown);
    assert.equal(savedFile.version, fileDetails(path).version);
    await assert.rejects(phone.call("artifacts.saveMarkdown", path, text), /changed/);
    await assert.rejects(phone.call("artifacts.saveMarkdown", path, { markdown: "no revision" }), /version/);
    await assert.rejects(phone.call("openChatPath", item.path, "open"));
  } finally { phone?.stop(); await host.stop(); }
});

test("a shell tool's file is indexed even when the filesystem reports the write after completion", async (t) => {
  const { dir, put } = fixture(t);
  const unshared = put("unrelated.md");
  const output = join(dir, "files", "pip", "chart.csv");
  const fake = fakeClient(async (_id, _message, sdk) => {
    const event = (type, data) => sdk.emit({ type: "tool.execution_" + type, data });
    event("start", { toolCallId: "shell", toolName: "bash", arguments: { command: "make report" } });
    await delay(15);
    writeFileSync(output, "1,2");
    event("complete", { toolCallId: "shell", success: true });
    event("start", { toolCallId: "mcp", mcpToolName: "write_file", mcpServerName: "fixture", arguments: { path: unshared } });
    event("complete", { toolCallId: "mcp", success: true });
    return { data: { content: "The report is ready." } };
  });
  const ws = new Workspace(dir, fake.client, () => {});
  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Make the report");
  let items;
  for (let i = 0; i < 100; i++) {
    items = ws.artifacts.list({ botId: "pip" }).items;
    if (items.length) break;
    await delay(25);
  }
  assert.deepEqual(items.map((a) => [a.source, a.name]), [["tool", "chart.csv"]]);
});

test("a picture that a bot wrote into its own session's folder shows in that chat, and in no other", async (t) => {
  const { dir, put } = fixture(t);
  // The app as it runs: the model's runtime keeps its sessions in a folder of the app's own, and
  // gives each session a folder for its files. A bot that names no place writes its pictures there.
  const base = join(dir, "copilot");
  const sessionFiles = (sessionId) => join(base, "session-state", sessionId, "files");
  const picture = (sessionId, name) => {
    mkdirSync(join(sessionFiles(sessionId), "duo"), { recursive: true });
    const path = join(sessionFiles(sessionId), "duo", name);
    writeFileSync(path, "png");
    return path;
  };
  let reply = "";
  const fake = fakeClient(async () => ({ data: { content: reply } }));
  const open = () => new Workspace(dir, new Providers([new CopilotProvider({ connect: fake.client, baseDirectory: base })]), () => {});
  let ws = open();
  const chatId = ws.createChat("pip");
  const other = ws.createChat("pip");
  const mine = [picture(chatId, "01-anatomy.png"), picture(chatId, "02-layers.png")];
  const theirs = picture(other, "private.png");
  const unrelated = put("unrelated.png");
  // A link in the session's folder to a file somewhere else is not a file of that folder.
  const linked = join(sessionFiles(chatId), "duo", "linked.png");
  symlinkSync(unrelated, linked);
  reply = [...mine, theirs, unrelated, linked, join(sessionFiles(chatId), "..", "..", other, "files", "duo", "private.png")].map((path) => "MEDIA:" + path).join("\n");
  // In a chat a team member started, only the bot's own folders count: a member can't ask a bot to show the owner's photos.
  ws.chat(chatId).createdBy = "member-1";
  await ws.send(chatId, "Draw the anatomy");
  const shown = (workspace, id) => workspace.artifacts.list({ botId: "pip", chatId: id }).items.map((item) => [item.source, item.name]).sort();
  assert.deepEqual(shown(ws, chatId), [["media", "01-anatomy.png"], ["media", "02-layers.png"]]);
  // What a phone asks for each line: the two pictures are there; the rest stay text.
  assert.deepEqual(ws.artifacts.resolve({ chatId, paths: [...mine, theirs, unrelated, linked] }).items.map((item) => item?.name ?? null), ["01-anatomy.png", "02-layers.png", null, null, null]);
  // The other chat's own picture is its own: named there, it shows there.
  reply = "MEDIA:" + theirs;
  await ws.send(other, "And mine");
  assert.deepEqual(shown(ws, other), [["media", "private.png"]]);
  assert.deepEqual(shown(ws, chatId), [["media", "01-anatomy.png"], ["media", "02-layers.png"]], "and still not in the member's chat");

  // In the owner's own chat any file (media or document) shows from anywhere on the computer.
  const owners = ws.createChat("pip");
  const notes = put("notes.txt", "private notes");
  reply = ["MEDIA:" + unrelated, "MEDIA:" + theirs, "MEDIA:" + notes].join("\n");
  await ws.send(owners, "Show them");
  assert.deepEqual(shown(ws, owners), [["media", "notes.txt"], ["media", "private.png"], ["media", "unrelated.png"]]);
  assert.equal(ws.artifacts.resolve({ chatId: owners, paths: [notes] }).items[0]?.name, "notes.txt", "a non-media file outside the bot's folders resolves in owner chats");
  // A session id is one name. Nothing that is a path, or empty, names a folder.
  const provider = new CopilotProvider({ connect: fake.client, baseDirectory: base });
  assert.equal(provider.sessionFiles(chatId), sessionFiles(chatId));
  for (const id of ["", "..", ".", "../" + other, other + "/..", "a/b", "a\\b", null, undefined, 7, "x".repeat(201)]) assert.equal(provider.sessionFiles(id), null, String(id));
  assert.equal(new CopilotProvider({ connect: fake.client }).sessionFiles(chatId), null, "a runtime with no folder of the app's own has none");

  // A chat from before this rule: its pictures were said and not taken. They are found once the app starts again.
  ws.artifacts.rows.splice(0);
  ws.artifacts.save();
  delete ws.state.mediaPass;
  ws.save();
  await ws.close?.();
  ws = open();
  const names = (id) => shown(ws, id).map(([, name]) => name);
  assert.deepEqual(names(chatId).filter((name) => name !== "private.png" && name !== "unrelated.png"), ["01-anatomy.png", "02-layers.png"]);
  assert.deepEqual(names(other), ["private.png"]);
  assert.deepEqual(names(owners), ["notes.txt", "private.png", "unrelated.png"]);
  // (The older rule stands beside the new one: a file that the bot already has a row for can be
  // named in another chat of that bot. So the first chat, which also named the other's picture,
  // may show it after this look, once that picture is the bot's by its own chat.)
  // That look happens once: the next start reads nothing again.
  assert.equal(ws.state.mediaPass, 5);
  ws.artifacts.rows.splice(0);
  ws.artifacts.save();
  ws.save();
  await ws.close?.();
  ws = open();
  assert.deepEqual(shown(ws, chatId), []);
});

test("macOS Application Support paths with spaces resolve in final and interim MEDIA: lines with the right messageIndex", async (t) => {
  const { dir } = fixture(t);
  const appSupport = join(dir, "Library", "Application Support", "Botkins", "data");
  const own = join(appSupport, "files", "pip");
  mkdirSync(own, { recursive: true });
  const shot = join(own, "botkins-a2ui-desktop.png");
  const interimShot = join(own, "interim preview.png");
  const relativeShot = join(own, "chart with space.png");
  writeFileSync(shot, "png");
  writeFileSync(interimShot, "png");
  writeFileSync(relativeShot, "png");

  let releaseTool;
  const toolStarted = new Promise((resolve) => { releaseTool = resolve; });
  let finishTool;
  const waitTool = new Promise((resolve) => { finishTool = resolve; });

  const fake = fakeClient(async (_id, _message, sdk) => {
    const interimText = `Interim update:\nMEDIA: ${interimShot}`;
    sdk.emit({ type: "assistant.message_delta", data: { messageId: "m1", deltaContent: interimText } });
    sdk.emit({ type: "tool.execution_start", data: { toolCallId: "t1", toolName: "write", arguments: { file_path: shot } } });
    releaseTool();
    await waitTool;
    sdk.emit({ type: "tool.execution_complete", data: { toolCallId: "t1", success: true } });
    return {
      data: {
        content: [
          "Here are the files (not social media: " + shot + ").",
          `MEDIA: ${shot}`,
          `MEDIA: chart with space.png`,
        ].join("\n"),
      },
    };
  });

  const ws = new Workspace(appSupport, fake.client, () => {});
  const chatId = ws.createChat("pip");
  const turn = ws.send(chatId, "Take a screenshot");
  await toolStarted;

  // Interim message (index 1) resolves the macOS-style path with spaces while Working.
  assert.deepEqual(
    ws.artifacts.resolve({ chatId, paths: [interimShot] }).items.map((item) => item?.name ?? null),
    ["interim preview.png"],
  );
  const interimRow = ws.artifacts.rows.find((r) => r.source === "media" && r.name === "interim preview.png");
  assert.equal(interimRow?.messageIndex, 1, "interim MEDIA: row points at the interim assistant message");

  finishTool();
  await turn;

  const chat = ws.chat(chatId);
  assert.equal(chat.messages.length, 3);
  assert.equal(chat.messages[0].role, "user");
  assert.equal(chat.messages[1].role, "assistant");
  assert.equal(chat.messages[1].interim, true);
  assert.equal(chat.messages[2].role, "assistant");
  assert.ok(chat.messages[2].text.includes("MEDIA: " + relativeShot), "relative path with spaces normalized: " + chat.messages[2].text);
  assert.ok(chat.messages[2].text.includes("not social media: " + shot), "prose 'social media:' left intact");

  const resolved = ws.artifacts.resolve({ chatId, paths: [shot, interimShot, relativeShot] }).items;
  assert.deepEqual(resolved.map((item) => item?.name ?? null), ["botkins-a2ui-desktop.png", "interim preview.png", "chart with space.png"]);

  const finalMediaRow = ws.artifacts.rows.find((r) => r.source === "media" && r.name === "botkins-a2ui-desktop.png");
  assert.equal(finalMediaRow?.messageIndex, 2, "final MEDIA: row points at the assistant message, not the user message");
  const toolRow = ws.artifacts.rows.find((r) => r.source === "tool" && r.name === "botkins-a2ui-desktop.png");
  assert.equal(toolRow?.messageIndex, 0, "tool write provenance stays on the user message that triggered the run");
});

test("interim assistant messages record and normalize MEDIA: both during and after a Working run without breaking finishReply or security rules", async (t) => {
  const { dir, put } = fixture(t);
  const own = join(dir, "files", "pip");
  mkdirSync(own, { recursive: true });
  const shot = join(own, "chart.png");
  writeFileSync(shot, "png");
  const elsewhereImage = put("elsewhere.png", "png");
  const secretDoc = put("secret.txt", "private");

  // 1) Owner chat: relative MEDIA: and an off-folder picture in an interim message are normalized
  // and indexed while the run is still Working, and finishReply still strips a cumulative provider prefix.
  let releaseTool;
  const toolStarted = new Promise((resolve) => { releaseTool = resolve; });
  let finishTool;
  const waitTool = new Promise((resolve) => { finishTool = resolve; });

  const ownerFake = fakeClient(async (_id, _message, sdk) => {
    const interimText = `Here is the first chart:\nMEDIA: chart.png\nMEDIA: ${elsewhereImage}\nMEDIA: ${secretDoc}`;
    sdk.emit({ type: "assistant.message_delta", data: { messageId: "m1", deltaContent: interimText } });
    sdk.emit({ type: "tool.execution_start", data: { toolCallId: "t1", toolName: "bash", arguments: { command: "echo ok" } } });
    releaseTool();
    await waitTool;
    sdk.emit({ type: "tool.execution_complete", data: { toolCallId: "t1", success: true } });
    return { data: { content: `${interimText}\n\nAll done.` } };
  });
  const ws = new Workspace(dir, ownerFake.client, () => {});
  const ownerChat = ws.createChat("pip");
  const turnPromise = ws.send(ownerChat, "Check and chart");
  await toolStarted;

  // Trigger checkpoint/indexing while the run is still Working — even before save() runs,
  // commitInterim at tool.execution_start should already normalize and record MEDIA:.
  const liveInterim = ws.chat(ownerChat).messages.find((m) => m.interim);
  assert.ok(liveInterim, "interim message exists while Working");
  assert.ok(liveInterim.text.includes("MEDIA: " + shot), "relative MEDIA: is normalized while Working: " + liveInterim.text);
  assert.deepEqual(
    ws.artifacts.resolve({ chatId: ownerChat, paths: [shot, elsewhereImage, secretDoc] }).items.map((item) => item?.name ?? null),
    ["chart.png", "elsewhere.png", "secret.txt"],
    "owner chat indexes bot-folder and off-folder files immediately on commitInterim during Working",
  );
  ws.save();

  finishTool();
  await turnPromise;
  const msgs = ws.chat(ownerChat).messages.filter((m) => m.role === "assistant");
  assert.equal(msgs.length, 2, "cumulative provider text did not duplicate the interim message");
  assert.equal(msgs[0].interim, true);
  assert.ok(msgs[0].text.includes("MEDIA: " + shot));
  assert.equal(msgs[1].interim, undefined);
  assert.equal(msgs[1].text, "All done.");
  assert.deepEqual(
    ws.artifacts.resolve({ chatId: ownerChat, paths: [shot, elsewhereImage, secretDoc] }).items.map((item) => item?.name ?? null),
    ["chart.png", "elsewhere.png", "secret.txt"],
  );

  // 2) Team member chat: interim MEDIA: only resolves files in the bot's own folders, not off-folder images.
  const memberElsewhere = put("member-elsewhere.png", "png");
  let releaseMember;
  const memberStarted = new Promise((resolve) => { releaseMember = resolve; });
  let finishMember;
  const waitMember = new Promise((resolve) => { finishMember = resolve; });
  const memberFake = fakeClient(async (_id, _message, sdk) => {
    const interimText = `Preview:\nMEDIA: ${shot}\nMEDIA: ${memberElsewhere}`;
    sdk.emit({ type: "assistant.message_delta", data: { messageId: "m2", deltaContent: interimText } });
    sdk.emit({ type: "tool.execution_start", data: { toolCallId: "t2", toolName: "bash", arguments: { command: "echo ok" } } });
    releaseMember();
    await waitMember;
    sdk.emit({ type: "tool.execution_complete", data: { toolCallId: "t2", success: true } });
    return { data: { content: "Member done." } };
  });
  const ws2 = new Workspace(dir, memberFake.client, () => {});
  const memberChat = ws2.createChat("pip");
  ws2.chat(memberChat).createdBy = "m_member";
  const memberTurn = ws2.send(memberChat, "Show preview");
  await memberStarted;
  assert.deepEqual(
    ws2.artifacts.resolve({ chatId: memberChat, paths: [shot, memberElsewhere] }).items.map((item) => item?.name ?? null),
    ["chart.png", null],
    "team chat never indexes off-folder images from interim MEDIA:",
  );
  ws2.save();
  finishMember();
  await memberTurn;
  assert.deepEqual(
    ws2.artifacts.resolve({ chatId: memberChat, paths: [shot, memberElsewhere] }).items.map((item) => item?.name ?? null),
    ["chart.png", null],
  );
});
