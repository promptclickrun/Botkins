// The calls the shell answers itself or takes a part of (desktop/shell/own-calls.mjs, links.mjs).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appCache, createOwnCalls, fileReader } from "../desktop/shell/own-calls.mjs";
import { createLinks } from "../desktop/shell/links.mjs";

const JOIN = "botkins://join?c=ABCDEFGHJK&k=" + "a".repeat(43);

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "bk-own-")));

// A host that has one file of ten bytes.
function fileHost(content = Buffer.from("0123456789"), seen = []) {
  return {
    request: async (method, params, options) => {
      seen.push([method, params]);
      if (method === "window.file") return { name: "clip.txt", mime: "text/plain", size: content.length, version: "v1" };
      if (method === "window.filePart") {
        assert.equal(options?.withBytes, true);
        return { value: null, bytes: content.subarray(params.offset, params.offset + params.length) };
      }
      if (method === "window.app") return { id: params.id, html: "<p>app</p>", data: { n: 1 } };
      throw new Error("not handled " + method);
    },
  };
}

test("a file of a chat is read in pieces as `artifacts.read` was, with the selection beside it", async () => {
  const seen = [];
  const { info, read } = await fileReader(fileHost(undefined, seen), 3, { id: "f1", path: "/p" });
  assert.deepEqual(info, { name: "clip.txt", mime: "text/plain", size: 10, version: "v1" });
  assert.deepEqual(seen[0], ["window.file", { id: "f1", path: "/p", selection: 3 }]);
  const first = await read(0, 4);
  assert.deepEqual(first, { artifact: { name: "clip.txt", mime: "text/plain", size: 10, version: "v1" }, offset: 0, data: Buffer.from("0123").toString("base64"), nextOffset: 4 });
  const last = await read(8, 4);
  assert.equal(Buffer.from(last.data, "base64").toString(), "89");
  assert.equal(last.nextOffset, null);
  assert.deepEqual(seen[1], ["window.filePart", { id: "f1", path: "/p", selection: 3, version: "v1", offset: 0, length: 4 }]);
});

test("a file the host cannot describe is unavailable", async () => {
  await assert.rejects(fileReader({ request: async () => null }, 0, { id: "x" }), /unavailable/);
});

test("the bots' apps are asked of the host, kept, and told of when they change", async () => {
  const cache = appCache(fileHost());
  const changes = [];
  const removed = [];
  cache.onChange = (app, what) => changes.push([app.id, what]);
  cache.onRemove = (ids) => removed.push(ids);
  assert.throws(() => cache.get("a"), /Unknown app/);
  await cache.fetch("a");
  assert.equal(cache.page("a"), "<p>app</p>");
  assert.deepEqual(cache.data("a"), { n: 1 });
  await cache.changed({ id: "a", data: { n: 2 } });
  assert.deepEqual(cache.data("a"), { n: 2 });
  await cache.changed({ id: "a", html: true });
  await cache.changed({ id: "unknown", html: true });
  assert.deepEqual(changes, [["a", { data: true }], ["a", { html: true }]]);
  await cache.changed({ closed: ["a"] });
  assert.deepEqual(removed, [["a"]]);
  assert.throws(() => cache.get("a"), /Unknown app/);
});

function ports(extra = {}) {
  const dir = tmp();
  const log = [];
  const facts = { selection: 0, quickChat: { shortcut: "A" }, holdDictate: { enabled: true, key: "B" } };
  const base = {
    host: () => fileHost(),
    callHost: async (name, args) => (log.push(["callHost", name, args]), null),
    facts: () => facts,
    links: createLinks({ argv: [], showMain: () => log.push(["showMain"]), sendMain: (...args) => log.push(["sendMain", ...args]) }),
    media: { add: (mime, size, read, version) => ({ url: "media-1", mime, size, version, read }), close: (url) => log.push(["closeMedia", url]) },
    filePages: { add: (html) => "page-" + html, close: (id) => log.push(["closePage", id]) },
    apps: { fetch: async (id) => log.push(["fetchApp", id]) },
    appWindows: { show: (id, parent) => log.push(["showApp", id, parent]) },
    dialogs: { save: async (options) => (log.push(["save", options]), join(dir, "saved.out")) },
    paths: { documents: () => join(dir, "Documents"), downloads: () => join(dir, "Downloads"), temp: () => join(dir, "tmp") },
    dataDir: join(dir, "data"),
    capturePage: async (rect) => (log.push(["capture", rect]), Buffer.from("PNG")),
    shell: { openExternal: async (url) => log.push(["openExternal", url]), openPath: async (path) => (log.push(["openPath", path]), ""), showItemInFolder: (path) => log.push(["reveal", path]) },
    pdf: async (html) => Buffer.from("PDF:" + html),
    windows: {
      showMain: () => log.push(["showMain"]),
      tellMain: () => {},
      mainWindow: () => "the main window",
      snapshot: () => ({ snapshot: true }),
      hideQuick: () => log.push(["hideQuick"]),
      openChatInMain: (id) => log.push(["openChat", id]),
      setViewing: (chat) => log.push(["viewing", chat]),
      showHud: () => log.push(["showHud"]),
      hideHud: (delay) => log.push(["hideHud", delay]),
      emoji: () => log.push(["emoji"]),
    },
    quick: { status: () => ({ quick: true }), apply: (value) => (log.push(["quick.apply", value]), { ok: true }) },
    quickField: (value, previous) => ({ ...previous, ...value }),
    hold: {
      status: () => ({ hold: true }),
      pause: (on) => void log.push(["hold.pause", on]),
      apply: (...args) => (log.push(["hold.apply", ...args]), { ok: true }),
      requestPermission: async (kind) => ({ ok: kind === "mic" }),
      deliverTranscript: async (text) => ({ ok: true, inserted: text }),
      systemSettings: { mic: "x-apple.systempreferences:mic" },
    },
    broadcast: { quick: () => log.push(["broadcast.quick"]), hold: () => log.push(["broadcast.hold"]) },
    platform: "darwin",
    ...extra,
  };
  return { ports: base, log, dir, facts, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a card image is cut from the window and saved where the person says", async (t) => {
  const p = ports();
  t.after(p.done);
  const { calls } = createOwnCalls(p.ports);
  assert.deepEqual(await calls.saveCardImage({ x: -5, y: 2.4, width: 0, height: 10.6 }, "My Card!"), { saved: true, path: join(p.dir, "saved.out") });
  assert.deepEqual(p.log[0], ["capture", { x: 0, y: 2, width: 1, height: 11 }]);
  const options = p.log[1][1];
  assert.equal(options.defaultPath, join(p.dir, "Documents", "my-card.png"));
  assert.deepEqual(readFileSync(join(p.dir, "saved.out")), Buffer.from("PNG"));
});

test("a message PDF and a chat export are saved, and a cancelled dialog saves nothing", async (t) => {
  const p = ports();
  t.after(p.done);
  const { calls } = createOwnCalls(p.ports);
  await calls.saveMessagePdf("<p>x</p>", "Hello World");
  assert.equal(readFileSync(join(p.dir, "saved.out"), "utf8"), "PDF:<p>x</p>");
  assert.equal(p.log[0][1].defaultPath, join(p.dir, "Documents", "hello-world.pdf"));
  assert.deepEqual(await calls.saveChatExport({ name: "chat.md", text: "# hi" }), { saved: true, path: join(p.dir, "saved.out") });
  assert.equal(readFileSync(join(p.dir, "saved.out"), "utf8"), "# hi");
  await assert.rejects(calls.saveChatExport({ name: "chat.exe", text: "x" }), /nothing to export/);
  await assert.rejects(calls.saveChatExport({ name: "chat.md", text: 5 }), /nothing to export/);
  const none = ports({ dialogs: { save: async () => null } });
  t.after(none.done);
  assert.deepEqual(await createOwnCalls(none.ports).calls.saveChatExport({ name: "c.txt", text: "x" }), { saved: false });
  assert.deepEqual(await createOwnCalls(none.ports).calls.saveMessagePdf("x", "y"), { saved: false });
});

test("a media file is handed to the media server with a reader that asks the host", async (t) => {
  const p = ports();
  t.after(p.done);
  const { calls } = createOwnCalls(p.ports);
  const added = await calls.artifactMedia("f1");
  assert.equal(added.mime, "text/plain");
  assert.equal(added.size, 10);
  assert.equal(Buffer.from((await added.read(2, 3)).data, "base64").toString(), "234");
  calls.closeArtifactMedia("media-1");
  assert.deepEqual(p.log.at(-1), ["closeMedia", "media-1"]);
});

test("a file of a chat is copied: saved where asked, or opened from a copy in the temporary folder", async (t) => {
  const p = ports();
  t.after(p.done);
  const { calls } = createOwnCalls(p.ports);
  assert.deepEqual(await calls.artifactCopy("f1", "save"), { saved: true, path: join(p.dir, "saved.out") });
  assert.equal(readFileSync(join(p.dir, "saved.out"), "utf8"), "0123456789");
  assert.equal(p.log[0][1].defaultPath, join(p.dir, "Downloads", "clip.txt"));
  const opened = await calls.artifactCopy("f1", "open");
  assert.equal(opened.saved, true);
  assert.ok(opened.path.startsWith(join(p.dir, "tmp", "Botkins artifacts")));
  assert.equal(readFileSync(opened.path, "utf8"), "0123456789");
  // A text file is a document the system may open; anything that can run is only shown.
  assert.deepEqual(p.log.at(-1), ["openPath", opened.path]);
  await assert.rejects(calls.artifactCopy("f1", "delete"), /Unknown file action/);
  await assert.rejects(calls.artifactCopy("", "save"), /Choose a file/);
  await assert.rejects(calls.artifactCopy("f1", "save", 5), /Choose a file/);
});

test("a copy that changed while it was read is refused", async (t) => {
  const p = ports({ host: () => ({ request: async (method, params) => (method === "window.file" ? { name: "a.txt", mime: "text/plain", size: 20, version: "v" } : { value: null, bytes: params.offset > 0 ? Buffer.alloc(0) : Buffer.from("short") }) }) });
  t.after(p.done);
  await assert.rejects(createOwnCalls(p.ports).calls.artifactCopy("f", "save"), /changed/);
});

test("sharing uses the share menu where there is one, and reveals a copy where there is not", async (t) => {
  const shared = [];
  const p = ports({ shareMenu: (path) => shared.push(path) });
  t.after(p.done);
  const result = await createOwnCalls(p.ports).calls.artifactShare("f1");
  assert.deepEqual(result, { shared: true, method: "share-menu" });
  assert.equal(shared.length, 1);
  assert.ok(existsSync(shared[0]));
  const q = ports();
  t.after(q.done);
  const revealed = await createOwnCalls(q.ports).calls.artifactShare("f1");
  assert.equal(revealed.method, "reveal");
  assert.deepEqual(q.log.at(-1), ["reveal", revealed.path]);
});

test("a file that is already on this computer is shared where it is", async (t) => {
  const p = ports();
  t.after(p.done);
  const file = join(p.dir, "here.txt");
  writeFileSync(file, "x");
  const shared = [];
  const host = { request: async (method) => (method === "window.file" ? { name: "here.txt", mime: "text/plain", size: 1, version: "v", path: file } : { value: null, bytes: Buffer.from("x") }) };
  p.ports.host = () => host;
  p.ports.shareMenu = (path) => shared.push(path);
  // `info.path` is what the host says; a host that names a local path is believed only where the file exists.
  await createOwnCalls(p.ports).calls.artifactShare("f1");
  assert.equal(shared.length, 1);
});

test("an app opens in a window of its own, from what the host holds", async (t) => {
  const p = ports();
  t.after(p.done);
  const { calls } = createOwnCalls(p.ports);
  await calls.openApp("app-1");
  assert.deepEqual(p.log, [["fetchApp", "app-1"], ["showApp", "app-1", "the main window"]]);
  await assert.rejects(calls.openApp(""), /Unknown app/);
});

test("the window's own calls ask the managers", async (t) => {
  const p = ports();
  t.after(p.done);
  const { calls } = createOwnCalls(p.ports);
  assert.deepEqual(calls.snapshot(), { snapshot: true });
  assert.deepEqual(calls.quickChatStatus(), { quick: true });
  assert.deepEqual(calls.holdDictateStatus(), { hold: true });
  calls.quickChatHide();
  calls.quickChatOpenInBotkins("c1");
  calls.showEmojiPanel();
  assert.deepEqual(p.log, [["hideQuick"], ["openChat", "c1"], ["emoji"]]);
  assert.equal(await calls.holdDictateOpenPermissionSettings("mic"), true);
  assert.equal(await calls.holdDictateOpenPermissionSettings("other"), false);
  assert.equal(calls.openFilePage("<b>"), "page-<b>");
});

test("hold to dictate: a new key is read and named, and the old one is paused meanwhile", async (t) => {
  const p = ports();
  t.after(p.done);
  const { calls } = createOwnCalls(p.ports);
  assert.deepEqual([calls.holdDictateKeys(["AltLeft", "KeyD"]).label, calls.holdDictateKeys(["AltLeft", "KeyD"]).key], ["Left Option + D", "keys:58+2"]);
  assert.equal(calls.holdDictateKeys(["KeyD"]).key, null);
  calls.holdDictatePause(true);
  calls.holdDictatePause("yes");
  assert.deepEqual(p.log, [["hold.pause", true], ["hold.pause", false]]);
});

test("hold to dictate: the phase shows or hides the hud; the transcript is delivered", async (t) => {
  const p = ports();
  t.after(p.done);
  const { calls } = createOwnCalls(p.ports);
  calls.holdDictatePhase({ phase: "listening" });
  calls.holdDictatePhase({ phase: "offline", detail: "failed" });
  calls.holdDictatePhase({ phase: "offline" });
  assert.deepEqual(p.log, [["showHud"], ["showHud"], ["hideHud", 3200], ["hideHud", 0]]);
  p.log.length = 0;
  assert.deepEqual(await calls.holdDictateComplete({ cancelled: true }), { ok: true, inserted: false });
  assert.deepEqual(await calls.holdDictateComplete({ text: "  " }), { ok: true, inserted: false });
  assert.deepEqual(await calls.holdDictateComplete({ text: "", error: "mic" }), { ok: false, inserted: false, error: "mic" });
  assert.deepEqual(await calls.holdDictateComplete({ text: "hello" }), { ok: true, inserted: "hello" });
  assert.deepEqual(await calls.holdDictateRequestPermission("mic"), { granted: true, status: { hold: true } });
});

// ── the calls the shell takes a part of ──────────────────────────────────────────────────────────

test("viewing tells the windows which chat is open, then goes on", async (t) => {
  const p = ports();
  t.after(p.done);
  const { first } = createOwnCalls(p.ports);
  assert.equal(await first.viewing(["chat-1"], async () => "host said"), "host said");
  await first.viewing([5], async () => null);
  assert.deepEqual(p.log, [["viewing", "chat-1"], ["viewing", null]]);
});

test("a link the window owns is not sent on, and any other is", async (t) => {
  const p = ports();
  t.after(p.done);
  const { first } = createOwnCalls(p.ports);
  let forwarded = 0;
  const forward = async () => ++forwarded;
  assert.equal(await first.openLink(["botkins://space/work"], forward), undefined);
  assert.equal(forwarded, 0);
  assert.equal(await first.openLink(["https://example.com"], forward), 1);
  assert.deepEqual(p.log.filter((entry) => entry[0] === "sendMain").map((entry) => entry[1]), ["open-space"]);
});

test("a Quick Chat shortcut is applied first, and put back if the host refuses it", async (t) => {
  const p = ports();
  t.after(p.done);
  const { first } = createOwnCalls(p.ports);
  await assert.rejects(first.setPreferences([{ quickChat: { shortcut: "C" } }], async () => Promise.reject(new Error("host says no"))), /host says no/);
  const applied = p.log.filter((entry) => entry[0] === "quick.apply").map((entry) => entry[1]);
  assert.deepEqual(applied, [{ shortcut: "C" }, { shortcut: "A" }]);
  assert.equal(p.log.filter((entry) => entry[0] === "broadcast.quick").length, 1);
});

test("a Quick Chat shortcut the system refuses is never sent to the host", async (t) => {
  const p = ports();
  p.ports.quick.apply = () => ({ ok: false, error: "That shortcut is taken." });
  t.after(p.done);
  let forwarded = false;
  await assert.rejects(createOwnCalls(p.ports).first.setPreferences([{ quickChat: { shortcut: "C" } }], async () => (forwarded = true)), /taken/);
  assert.equal(forwarded, false);
});

test("a preference that changes neither shortcut goes straight on", async (t) => {
  const p = ports();
  t.after(p.done);
  assert.equal(await createOwnCalls(p.ports).first.setPreferences([{ appearance: "dark" }], async () => "ok"), "ok");
  assert.deepEqual(p.log, []);
});

test("a hold-to-dictate key that clashes is put back at the host, and the person is told", async (t) => {
  const p = ports();
  p.ports.hold.apply = (value) => (p.log.push(["hold.apply", value]), value?.key === "Z" ? { ok: false, conflict: true, error: "Z is Quick Chat's key." } : { ok: true });
  t.after(p.done);
  const { first } = createOwnCalls(p.ports);
  p.facts.holdDictate = { enabled: true, key: "Z" };
  await assert.rejects(first.setPreferences([{ holdDictate: { key: "Z" } }], async () => "ok"), /Quick Chat's key/);
  assert.deepEqual(p.log.find((entry) => entry[0] === "callHost"), ["callHost", "setPreferences", [{ holdDictate: { enabled: true, key: "Z" } }]]);
});

// ── links ────────────────────────────────────────────────────────────────────────────────────

test("a link on the command line is held until the window takes it, once", () => {
  const links = createLinks({ argv: ["x", JOIN, "botkins://space/work?panel=files"], showMain() {}, sendMain() {} });
  assert.equal(links.takeTeamJoin(), JOIN);
  assert.equal(links.takeTeamJoin(), null);
  assert.deepEqual(links.takeOpenSpace(), { space: "work", panel: "files" });
  assert.equal(links.takeOpenSpace(), null);
  assert.equal(links.hasRecipe, false);
});

test("a link that arrives later shows the window and tells it; a recipe may be told while the page loads", () => {
  const log = [];
  const links = createLinks({ argv: [], showMain: () => log.push("show"), sendMain: (channel, value, options) => log.push([channel, value, options]) });
  assert.equal(links.openSystemLink(JOIN), true);
  assert.equal(links.openSystemLink("botkins://space/a"), true);
  assert.equal(links.openSystemLink("botkins://recipe/import#abc"), true);
  assert.equal(links.openSystemLink("https://example.com"), false);
  assert.equal(links.openSystemLink("botkins://nothing"), false);
  assert.deepEqual(log, [
    "show",
    ["open-team-join", JOIN, { evenWhileLoading: false }],
    "show",
    ["open-space", { space: "a" }, { evenWhileLoading: false }],
    "show",
    ["open-recipe", undefined, { evenWhileLoading: true }],
  ]);
  assert.equal(links.hasRecipe, true);
});

test("a prefill is taken once", () => {
  const links = createLinks({ argv: [], showMain() {}, sendMain() {} });
  links.prefill({ chat: "c", text: "t" });
  assert.deepEqual(links.takePrefill(), { chat: "c", text: "t" });
  assert.equal(links.takePrefill(), null);
});
