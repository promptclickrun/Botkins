// Every `shell.*` request and event (desktop/shell/services.mjs), with fakes for Electron's parts.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Answer } from "../desktop/shell/ipc.mjs";
import { createKeys, createServices } from "../desktop/shell/services.mjs";
import { ShellState } from "../desktop/shell/state.mjs";

const flush = () => new Promise((resolve) => setImmediate(resolve));

function fakeNotification() {
  const shown = [];
  class Notification extends EventEmitter {
    static isSupported() {
      return Notification.supported;
    }
    constructor(options) {
      super();
      this.options = options;
      shown.push(this);
    }
    show() {
      this.shownAt = true;
    }
  }
  Notification.supported = true;
  return { Notification, shown };
}

function setup(extra = {}) {
  const told = [];
  const calls = [];
  const note = (name) => (...args) => {
    calls.push([name, ...args]);
  };
  const { Notification, shown } = fakeNotification();
  const state = new ShellState();
  const ports = {
    host: () => ({ event: (method, params) => told.push([method, params]) }),
    state,
    windows: {
      changed: note("changed"),
      changedHot: note("changedHot"),
      tell: note("tell"),
      show: note("show"),
      dictate: note("dictate"),
      peerToPeer: note("peerToPeer"),
      fillSecurePage: async (...args) => calls.push(["fillSecurePage", ...args]),
    },
    keys: { wrap: (p) => ({ data: "w:" + p.text }), unwrap: (p) => ({ text: p.data }) },
    Notification,
    dialogs: {
      save: async (options) => (calls.push(["save", options]), "/tmp/out.txt"),
      open: async (options) => (calls.push(["open", options]), ["/a", "/b"]),
      ask: async (options) => (calls.push(["ask", options]), 1),
      error: async (...args) => calls.push(["error", ...args]),
    },
    clipboard: { writeText: note("writeText"), readFilePaths: () => ["/x"] },
    shell: { openExternal: async (url) => calls.push(["openExternal", url]), openPath: async (path) => (calls.push(["openPath", path]), ""), showItemInFolder: note("reveal") },
    theme: { set: note("theme") },
    background: { apply: note("background") },
    cache: { size: async () => 42, clear: async () => calls.push(["clear"]) },
    pdf: async (html) => Buffer.from("pdf:" + html),
    picture: async (html, options) => Buffer.from(`png:${html}:${options.width}:${options.scale}`),
    nativeImage: null,
    facts: note("facts"),
    apps: { changed: note("app") },
    ...extra,
  };
  return { services: createServices(ports), ports, told, calls, shown, state };
}

test("an unknown request is refused as UNKNOWN_METHOD", () => {
  const { services } = setup();
  assert.throws(() => services.request("shell.nonsense", {}), (error) => error.code === "UNKNOWN_METHOD");
  assert.equal(services.event("shell.nonsense", {}), undefined);
});

test("shell.wrap and shell.unwrap go to the keys", async () => {
  const { services } = setup();
  assert.deepEqual(await services.request("shell.wrap", { text: "k" }), { data: "w:k" });
  assert.deepEqual(await services.request("shell.unwrap", { data: "d" }), { text: "d" });
});

test("shell.state applies the patch, hands the whole to the windows, and answers true", async () => {
  const { services, calls, state } = setup();
  assert.equal(await services.request("shell.state", { seq: 1, base: 0, set: { a: 1 } }), true);
  assert.deepEqual(calls[0], ["changed", { a: 1, seq: 1 }]);
  await assert.rejects(async () => services.request("shell.state", { seq: 5, base: 3, set: {} }), (error) => error.code === "BASE");
  assert.equal(calls.length, 1);
  assert.equal(state.seq, 1);
});

test("shell.hot is told to the windows, behind the state before it", async () => {
  const { services, calls } = setup();
  await services.request("shell.state", { seq: 1, base: 0, set: {} });
  await services.event("shell.hot", { hot: 1 });
  assert.deepEqual(calls.map((call) => call[0]), ["changed", "changedHot"]);
});

test("facts, tell, show, dictate, peer to peer, background and apps reach the windows", async () => {
  const { services, calls } = setup();
  services.event("shell.facts", { a: 1 });
  services.event("shell.tell", { channel: "x:y", value: 3 });
  services.event("shell.tell", { value: 3 });
  services.event("shell.show", { quick: true });
  services.event("shell.dictate", null);
  services.event("shell.peerToPeer", { on: true });
  services.event("shell.peerToPeer", { on: "yes" });
  services.event("shell.app", { id: "a" });
  assert.deepEqual(calls, [["facts", { a: 1 }], ["tell", "x:y", 3], ["show", { quick: true }], ["dictate"], ["peerToPeer", true], ["peerToPeer", false], ["app", { id: "a" }]]);
  assert.deepEqual(await services.request("shell.background", { setting: { keepRunning: true } }), {});
  assert.deepEqual(calls.at(-1), ["background", { keepRunning: true }]);
});

test("the theme is light, dark or system, and nothing else", () => {
  const { services, calls } = setup();
  for (const theme of ["light", "dark", "system", "pink", 3, undefined]) services.event("shell.theme", { theme });
  assert.deepEqual(calls.map((call) => call[1]), ["light", "dark", "system"]);
});

test("shell.copy puts text on the clipboard and refuses what is not text; shell.copiedFiles lists paths", async () => {
  const { services, calls } = setup();
  await services.request("shell.copy", { text: "hi" });
  assert.deepEqual(calls[0], ["writeText", "hi"]);
  assert.throws(() => services.request("shell.copy", { text: 5 }), (error) => error.code === "INVALID");
  assert.deepEqual(await services.request("shell.copiedFiles", null), { paths: ["/x"] });
});

test("the dialogs answer with the path, the paths, or the button", async () => {
  const { services, calls } = setup();
  assert.deepEqual(await services.request("shell.chooseSave", { options: { title: "t" } }), { path: "/tmp/out.txt" });
  assert.deepEqual(await services.request("shell.chooseOpen", { options: { multi: true } }), { paths: ["/a", "/b"] });
  assert.deepEqual(await services.request("shell.ask", { options: { message: "m" } }), { button: 1 });
  assert.deepEqual(calls.map((call) => call[0]), ["save", "open", "ask"]);
  assert.deepEqual(calls[0][1], { title: "t" });
});

test("a cancelled dialog answers null", async () => {
  const { services } = setup({ dialogs: { save: async () => undefined, open: async () => undefined, ask: async () => 0, error: async () => {} } });
  assert.deepEqual(await services.request("shell.chooseSave", {}), { path: null });
  assert.deepEqual(await services.request("shell.chooseOpen", {}), { paths: null });
});

test("shell.fillPage passes the plan, the values and the signal", async () => {
  const { services, calls } = setup();
  const controller = new AbortController();
  await services.request("shell.fillPage", { plan: { p: 1 }, values: { v: 2 } }, { signal: controller.signal });
  assert.deepEqual(calls[0].slice(0, 3), ["fillSecurePage", { p: 1 }, { v: 2 }]);
  assert.equal(calls[0][3], controller.signal);
});

test("shell.open opens web, mail and settings addresses and refuses every other kind", async () => {
  const { services, calls } = setup();
  for (const url of ["https://a.example/x", "http://a.example", "mailto:a@b.example", "x-apple.systempreferences:com.apple.preference.security", "ms-settings:privacy-microphone"]) await services.request("shell.open", { url });
  assert.equal(calls.length, 5);
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "smb://host/share", "app://botkins/", "data:text/html,x", "  https://a.example"]) {
    await assert.rejects(async () => services.request("shell.open", { url }), (error) => error.code === "INVALID", url);
  }
  assert.equal(calls.length, 5);
  await assert.rejects(async () => services.request("shell.open", {}), (error) => error.code === "INVALID");
});

test("shell.open opens a document and reveals a folder", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "bk-open-")));
  try {
    const file = join(dir, "note.txt");
    writeFileSync(file, "hello");
    const { services, calls } = setup();
    await services.request("shell.open", { path: file });
    assert.deepEqual(calls.at(-1), ["openPath", file]);
    await services.request("shell.open", { reveal: file });
    assert.equal(calls.at(-1)[0], "reveal");
    await assert.rejects(async () => services.request("shell.open", { path: join(dir, "missing") }), /unavailable/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shell.pdf and shell.picture answer with bytes and a null value", async () => {
  const { services } = setup();
  const pdf = await services.request("shell.pdf", { html: "<p>" });
  assert.ok(pdf instanceof Answer);
  assert.equal(pdf.value, null);
  assert.equal(Buffer.from(pdf.bytes).toString(), "pdf:<p>");
  const png = await services.request("shell.picture", { html: "<b>", width: 400, scale: 1 });
  assert.equal(Buffer.from(png.bytes).toString(), "png:<b>:400:1");
  const other = await services.request("shell.picture", { html: "<b>", width: 400, scale: 7 });
  assert.equal(Buffer.from(other.bytes).toString(), "png:<b>:400:2");
});

test("shell.thumbnail answers null for a path that is not a file", async () => {
  const { services } = setup();
  assert.equal(await services.request("shell.thumbnail", { path: "/no/such/file.png", size: 64 }), null);
  assert.equal(await services.request("shell.thumbnail", {}), null);
});

test("shell.cache says its size and clears when told to", async () => {
  const { services, calls } = setup();
  assert.deepEqual(await services.request("shell.cache", {}), { bytes: 42 });
  assert.deepEqual(await services.request("shell.cache", { clear: true }), { bytes: 42 });
  assert.deepEqual(calls, [["clear"]]);
});

// ── notifications ────────────────────────────────────────────────────────────────────────────

test("a notification is shown with its words cut to size, and kept while it is shown", () => {
  const { services, shown } = setup();
  services.event("shell.notify", { id: "n1", title: "T".repeat(500), body: "B".repeat(5000), actions: ["Reply", "Mute", "c", "d", "e"], silent: true });
  const [note] = shown;
  assert.equal(note.shownAt, true);
  assert.equal(note.options.title.length, 200);
  assert.equal(note.options.body.length, 1000);
  assert.equal(note.options.silent, true);
  assert.deepEqual(note.options.actions.map((action) => action.text), ["Reply", "Mute", "c", "d"]);
  assert.equal(services.notifications.get("n1"), note);
});

test("a click, an action or a close is told once, and the notification is let go", () => {
  const { services, shown, told } = setup();
  services.event("shell.notify", { id: "a", title: "t", body: "b" });
  shown[0].emit("click");
  shown[0].emit("close");
  shown[0].emit("click");
  services.event("shell.notify", { id: "b", title: "t", body: "b", actions: ["Go"] });
  shown[1].emit("action", {}, 0);
  services.event("shell.notify", { id: "c", title: "t", body: "b" });
  shown[2].emit("close");
  services.event("shell.notify", { id: "d", title: "t", body: "b" });
  shown[3].emit("failed");
  assert.deepEqual(told, [
    ["shell.notified", { id: "a", did: "click" }],
    ["shell.notified", { id: "b", did: "action", action: 0 }],
    ["shell.notified", { id: "c", did: "close" }],
    ["shell.notified", { id: "d", did: "close" }],
  ]);
  assert.equal(services.notifications.size, 0);
});

test("a notification shown again under the same id answers only for the newer one", () => {
  const { services, shown, told } = setup();
  services.event("shell.notify", { id: "a", title: "one", body: "" });
  services.event("shell.notify", { id: "a", title: "two", body: "" });
  shown[0].emit("click");
  assert.deepEqual(told, []);
  shown[1].emit("click");
  assert.equal(told.length, 1);
});

test("no more than a hundred notifications are kept", () => {
  const { services } = setup();
  for (let i = 0; i < 130; i += 1) services.event("shell.notify", { id: "n" + i, title: "t", body: "b" });
  assert.equal(services.notifications.size, 100);
  assert.equal(services.notifications.has("n0"), false);
  assert.equal(services.notifications.has("n129"), true);
});

test("a notification the system cannot show, or with no id, is left alone", () => {
  const { services, shown, ports } = setup();
  services.event("shell.notify", { title: "no id" });
  ports.Notification.supported = false;
  services.event("shell.notify", { id: "x", title: "t" });
  assert.equal(shown.length, 0);
});

test("a click after the connection is gone does not throw", () => {
  const { services, shown } = setup({ host: () => null });
  services.event("shell.notify", { id: "a", title: "t" });
  assert.doesNotThrow(() => shown[0].emit("click"));
});

test("shell.error shows the words, cut to size", async () => {
  const { services, calls } = setup();
  services.event("shell.error", { title: "Oops", text: "x".repeat(5000) });
  services.event("shell.error", {});
  await flush();
  assert.equal(calls[0][1], "Oops");
  assert.equal(calls[0][2].length, 2000);
  assert.deepEqual(calls[1], ["error", "Botkins", ""]);
});

// ── the screen ───────────────────────────────────────────────────────────────────────────────

function fakeScreen() {
  const closed = [];
  return {
    closed,
    displays: async () => [{ id: 1, name: "Main" }, { id: 2, name: "Side" }],
    inputBounds: (id) => {
      if (id === 2) throw new Error("gone");
      return { x: 0, y: 0, width: 100, height: 50 };
    },
    capture: async (options) => ({ jpeg: Buffer.from([1, 2, 3]), width: 10, height: 5, options }),
    permissions: async () => ({ screen: "granted" }),
    granted: async () => true,
    request: async (permission) => ({ asked: permission }),
    pointer: async () => ({ x: 1, y: 2 }),
    openVideo: async () => ({ mimeType: "video/webm", read: async () => new Uint8Array([4, 5, 6]), close: () => closed.push("closed") }),
  };
}

test("the screen's displays carry the bounds the page needs, and a display without them is still listed", async () => {
  const { services } = setup({ screen: fakeScreen() });
  const { displays } = await services.request("shell.screen", { op: "displays" });
  assert.deepEqual(displays, [{ id: 1, name: "Main", bounds: { x: 0, y: 0, width: 100, height: 50 } }, { id: 2, name: "Side" }]);
});

test("a capture goes as base64, and the other operations pass through", async () => {
  const { services } = setup({ screen: fakeScreen() });
  assert.deepEqual(await services.request("shell.screen", { op: "capture", display: 1, maxWidth: 800, quality: 0.5 }), { jpeg: "AQID", width: 10, height: 5 });
  assert.deepEqual(await services.request("shell.screen", { op: "permissions" }), { screen: "granted" });
  assert.equal(await services.request("shell.screen", { op: "granted" }), true);
  assert.deepEqual(await services.request("shell.screen", { op: "request", permission: "screen" }), { asked: "screen" });
  assert.deepEqual(await services.request("shell.screen", { op: "pointer" }), { x: 1, y: 2 });
});

test("a screen video is opened, read as bytes in base64, and closed", async () => {
  const screen = fakeScreen();
  const { services } = setup({ screen });
  const opened = await services.request("shell.screen", { op: "openVideo" });
  assert.equal(opened.mimeType, "video/webm");
  assert.deepEqual(await services.request("shell.screen", { op: "videoRead", id: opened.id }), { bytes: "BAUG" });
  assert.deepEqual(await services.request("shell.screen", { op: "videoClose", id: opened.id }), {});
  assert.deepEqual(screen.closed, ["closed"]);
  await assert.rejects(async () => services.request("shell.screen", { op: "videoRead", id: opened.id }), (error) => error.code === "GONE");
});

test("videos are closed when the connection ends, and peer to peer goes off", async () => {
  const screen = fakeScreen();
  const { services, calls } = setup({ screen });
  await services.request("shell.screen", { op: "openVideo" });
  await services.request("shell.screen", { op: "openVideo" });
  services.detached();
  assert.deepEqual(screen.closed, ["closed", "closed"]);
  assert.deepEqual(calls.at(-1), ["peerToPeer", false]);
});

test("no screen adapter, or an unknown operation, is refused", async () => {
  const none = setup({ screen: null });
  await assert.rejects(async () => none.services.request("shell.screen", { op: "displays" }), (error) => error.code === "UNAVAILABLE");
  const { services } = setup({ screen: fakeScreen() });
  await assert.rejects(async () => services.request("shell.screen", { op: "dance" }), (error) => error.code === "UNKNOWN_METHOD");
});

// ── keys ─────────────────────────────────────────────────────────────────────────────────────

function keyPorts({ available = true, plain = (data) => (data.startsWith("own:") ? data.slice(4) : null), earlierOpens = {}, confirm = true } = {}) {
  const log = { confirms: 0, opens: [] };
  return {
    log,
    options: {
      available: () => available,
      own: { wrap: (text) => "own:" + text, unwrap: plain },
      earlier: {
        has: () => true,
        confirm: async () => (log.confirms++, confirm),
        open: async (items) => (log.opens.push(items), new Map(items.filter((item) => item in earlierOpens).map((item) => [item, earlierOpens[item]]))),
      },
      defer: setImmediate,
    },
  };
}

test("a key is wrapped and opened with the app's own entry", async () => {
  const { options } = keyPorts();
  const keys = createKeys(options);
  const { data } = keys.wrap({ text: "secret" });
  assert.deepEqual(await keys.unwrap({ data }), { text: "secret" });
  assert.equal(keys.adopted, false);
});

test("wrapping with no key store is refused, and opening answers null", async () => {
  const keys = createKeys(keyPorts({ available: false }).options);
  assert.throws(() => keys.wrap({ text: "x" }), (error) => error.code === "UNAVAILABLE");
  assert.deepEqual(await keys.unwrap({ data: "own:x" }), { text: null });
  assert.deepEqual(await keys.unwrap({}), { text: null });
});

test("junk from the wrong entry counts as not opened", async () => {
  const { options, log } = keyPorts({ plain: () => "ab\uFFFDcd", earlierOpens: { old1: "good" } });
  const keys = createKeys(options);
  assert.deepEqual(await keys.unwrap({ data: "old1" }), { text: "good", earlier: true });
  assert.equal(log.confirms, 1);
});

test("keys the earlier entry opens are opened by one helper after one question, and are remembered", async () => {
  const { options, log } = keyPorts({ earlierOpens: { a: "A", b: "B" } });
  const keys = createKeys(options);
  const [one, two, three] = await Promise.all([keys.unwrap({ data: "a" }), keys.unwrap({ data: "b" }), keys.unwrap({ data: "c" })]);
  assert.deepEqual(one, { text: "A", earlier: true });
  assert.deepEqual(two, { text: "B", earlier: true });
  assert.deepEqual(three, { text: null });
  assert.equal(log.confirms, 1);
  assert.equal(log.opens.length, 1);
  assert.deepEqual(log.opens[0].sort(), ["a", "b", "c"]);
  assert.equal(keys.adopted, true);
  // A later one needs no second helper for what it already has.
  assert.deepEqual(await keys.unwrap({ data: "a" }), { text: "A", earlier: true });
  assert.equal(log.opens.length, 1);
});

test("when the person says not now, the earlier entry is not asked again in this run", async () => {
  const { options, log } = keyPorts({ confirm: false, earlierOpens: { a: "A" } });
  const keys = createKeys(options);
  assert.deepEqual(await keys.unwrap({ data: "a" }), { text: null });
  assert.deepEqual(await keys.unwrap({ data: "a" }), { text: null });
  assert.equal(log.confirms, 1);
  assert.equal(log.opens.length, 0);
});

test("a helper that fails answers null for what it was asked", async () => {
  const { options } = keyPorts();
  options.earlier.open = async () => {
    throw new Error("helper failed");
  };
  const keys = createKeys(options);
  assert.deepEqual(await keys.unwrap({ data: "a" }), { text: null });
});
