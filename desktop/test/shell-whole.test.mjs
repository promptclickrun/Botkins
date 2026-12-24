// The shell's parts together, as main.mjs wires them, against the fake host in Node: a whole start, attach, state,
// notifications, a call and its bytes, a reconnect, and a quit. Electron's parts are fakes.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HostProcess } from "../desktop/shell/host-process.mjs";
import { createKeys, createServices } from "../desktop/shell/services.mjs";
import { ShellState } from "../desktop/shell/state.mjs";
import { decodeBytes, encodeBytes } from "../desktop/shell/routes.mjs";

const FAKE = fileURLToPath(new URL("./fixtures/fake-host.mjs", import.meta.url));
const until = async (check, what, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("Timed out: " + what);
};

function boot() {
  const dir = mkdtempSync(join(tmpdir(), "bk-whole-"));
  const state = new ShellState();
  const seen = { changed: [], hot: [], facts: [], attached: 0, detached: 0, problems: [] };
  const notes = [];
  class Notification extends EventEmitter {
    static isSupported = () => true;
    constructor(options) {
      super();
      notes.push(this);
      this.options = options;
    }
    show() {}
  }
  let host = null;
  let wrapped = 0;
  const keys = createKeys({ available: () => true, own: { wrap: (text) => (wrapped++, "own:" + text), unwrap: (data) => (data.startsWith("own:") ? data.slice(4) : null) }, earlier: { has: () => false } });
  const services = createServices({
    host: () => host?.peer ?? null,
    state,
    windows: { changed: (whole) => seen.changed.push(whole), changedHot: (m) => seen.hot.push(m), tell() {}, show() {}, dictate() {}, peerToPeer() {}, fillSecurePage: async () => {} },
    keys,
    Notification,
    dialogs: { save: async () => null, open: async () => null, ask: async () => 0, error: async () => {} },
    clipboard: { writeText() {}, readFilePaths: () => [] },
    shell: { openExternal: async () => {}, openPath: async () => "", showItemInFolder() {} },
    theme: { set() {} },
    background: { apply() {} },
    cache: { size: async () => 0, clear: async () => {} },
    pdf: async () => Buffer.alloc(0),
    picture: async () => Buffer.alloc(0),
    facts: (facts) => seen.facts.push(facts),
  });
  host = new HostProcess({
    program: process.execPath,
    prefix: [FAKE],
    root: join(dir, "root"),
    trial: true,
    version: "9.9.9",
    logDir: join(dir, "logs"),
    handlers: { request: (method, params, context) => services.request(method, params, context), event: (method, params) => services.event(method, params) },
    attach: () => ({ version: "9.9.9", adopted: keys.adopted }),
    onAttached: () => (seen.attached += 1),
    onDetached: () => {
      seen.detached += 1;
      services.detached();
    },
    onProblem: (problem) => seen.problems.push(problem),
    quitMs: 2000,
    inputMs: 1500,
  });
  const call = async (name, ...args) => decodeBytes(name, await host.peer.request("window.call", { from: "main", name, args: encodeBytes(args) }));
  return { host, seen, notes, state, call, keys, wrapped: () => wrapped, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a whole run: start, attach with a key, state and hot in order, a notification answered, a call, a reconnect, and a quit", async (t) => {
  const s = boot();
  t.after(async () => {
    await s.host.stop();
    s.done();
  });
  const first = await s.host.start();
  assert.ok(first);
  // The workspace's key went through the real key logic.
  assert.equal(s.wrapped(), 1);

  // The page asks for a whole: the host sends it, and the windows are given it.
  await s.host.peer.request("window.whole");
  await until(() => s.seen.changed.length === 1, "the whole state");
  assert.equal(s.seen.changed[0].seq, 1);
  assert.deepEqual(s.seen.changed[0].chats, [{ id: "a", title: "A" }]);

  // A patch and the live part behind it arrive in the order they were sent.
  await s.call("fake.state", { seq: 2, base: 1, set: { settings: { appearance: "dark" } } });
  await s.call("fake.hot", { typing: "c1" });
  await until(() => s.seen.hot.length === 1, "the hot message");
  assert.equal(s.seen.changed.at(-1).settings.appearance, "dark");
  assert.deepEqual(s.seen.hot, [{ typing: "c1" }]);

  // The host shows a notification; a click goes back to it.
  await s.call("fake.event", "shell.notify", { id: "n1", title: "Hello", body: "World", actions: ["Reply"] });
  await until(() => s.notes.length === 1, "the notification");
  s.notes[0].emit("click");
  await until(async () => (await s.call("fake.log")).some((entry) => entry.event === "shell.notified"), "the click told to the host");
  const told = (await s.call("fake.log")).find((entry) => entry.event === "shell.notified");
  assert.deepEqual(told.params, { id: "n1", did: "click" });

  // A call with bytes in its arguments reaches the host as base64; an answer with audio gets its bytes back.
  const echoed = await s.call("send", new Uint8Array([1, 2, 3]), { nested: Buffer.from("hi") });
  assert.deepEqual(echoed.args, ["AQID", { nested: "aGk=" }]);
  const spoken = await s.call("speak", "hello");
  assert.ok(spoken.parts[0].audio instanceof Uint8Array);
  assert.deepEqual([...spoken.parts[0].audio], [1, 2, 3]);

  // The host is told what shell.pdf returns as bytes.
  const answer = await s.call("fake.request", "shell.pdf", { html: "x" });
  assert.equal(Buffer.from(answer.bytes, "base64").length, 0);

  // A connection lost and made again: a whole state is asked for again, because the held one is the old one's.
  void s.call("fake.drop").catch(() => {});
  await until(() => s.seen.attached === 2, "attached again");
  assert.equal(s.seen.detached, 1);
  s.state.clear();
  await assert.rejects(s.call("fake.state", { seq: 9, base: 3, set: {} }), (error) => error.code === "BASE");
  await s.host.peer.request("window.whole");
  await until(() => s.state.seq === 1, "a whole state again");

  await s.host.stop();
  assert.equal(s.seen.problems.length, 0);
});
