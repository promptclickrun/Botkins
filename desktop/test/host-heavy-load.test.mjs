// A busy host stays responsive: the link paces its rebuilds by their cost, project change counts
// don't fork a git process per file or per call, a shell watch never walks a tree on the main
// thread where the platform has no native recursive watch, and a relay socket is not declared
// dead because the host itself was late to look.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { LinkHost } from "../desktop/link/server.mjs";
import { clearFilterOverrides, configStamp, filterOverrides, newFileLines } from "../desktop/projects.mjs";
import { ArtifactEvents } from "../desktop/artifact-events.mjs";
import { RelayLink } from "../desktop/link/relay.mjs";

// A busy runner can spend most of a wall-clock spin off CPU. The host measures
// thread CPU for the build, then wall time for the pause. Control both clocks.
function buildClock(t) {
  let ms = 0;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  if (typeof process.threadCpuUsage === "function") {
    t.mock.method(process, "threadCpuUsage", () => ({ user: ms * 1000, system: 0 }));
  } else {
    t.mock.method(performance, "now", () => ms);
  }
  return (cost) => { ms += cost; };
}

test("the link paces an expensive rebuild by its cost and still delivers the latest state", (t) => {
  const busyFor = buildClock(t);
  const dir = mkdtempSync(join(tmpdir(), "botkins-heavy-link-"));
  let builds = 0;
  let title = "v0";
  const backend = {
    snapshot: () => {
      builds++;
      busyFor(40);
      return { bots: [{ id: "b", name: "B" }], chats: [{ id: "c", botId: "b", title, time: 1, messages: [] }], runs: [] };
    },
    info: () => ({}),
    subscribe: () => () => {},
  };
  const host = new LinkHost({ dir, backend, relay: false });
  t.after(async () => { await host.stop(); rmSync(dir, { recursive: true, force: true }); });
  const device = host.store.addDevice({ name: "Phone", platform: "ios", publicKey: Buffer.alloc(32) });
  const session = { deviceId: device.id };
  // Construction looks at the state for its own reasons (alerts, spaces); count from here.
  builds = 0;
  const never = new Promise(() => {});
  const sync = (have) => {
    const raw = host.sync(session, { epoch: host.epoch, watch: [], have }, never);
    return raw?.text ? JSON.parse(raw.text) : raw;
  };
  let news = sync({});
  assert.equal(builds, 1);
  // A burst of changes and polls right after an expensive build is taken together.
  for (let i = 1; i <= 20; i++) {
    title = "v" + i;
    host.changed();
    sync(news.v);
  }
  // A 40 ms build holds the next one for exactly 160 ms.
  t.mock.timers.tick(159);
  sync(news.v);
  assert.equal(builds, 1, "no rebuild inside the pause that follows an expensive build");
  t.mock.timers.tick(1);
  news = sync(news.v);
  assert.equal(builds, 2);
  assert.equal(news.parts.chats.find((chat) => chat.id === "c").title, "v20");
});

test("a chat watched for the first time is never held back by the pacing", (t) => {
  const busyFor = buildClock(t);
  const dir = mkdtempSync(join(tmpdir(), "botkins-heavy-watch-"));
  let builds = 0;
  const backend = {
    snapshot: () => {
      builds++;
      busyFor(40);
      return { bots: [{ id: "b", name: "B" }], chats: [{ id: "c", botId: "b", title: "x", time: 1, messages: [{ role: "user", text: "hi" }] }], runs: [] };
    },
    info: () => ({}),
    subscribe: () => () => {},
  };
  const host = new LinkHost({ dir, backend, relay: false });
  t.after(async () => { await host.stop(); rmSync(dir, { recursive: true, force: true }); });
  const device = host.store.addDevice({ name: "Phone", platform: "ios", publicKey: Buffer.alloc(32) });
  const session = { deviceId: device.id };
  const never = new Promise(() => {});
  builds = 0;
  const first = JSON.parse(host.sync(session, { epoch: host.epoch, watch: [], have: {} }, never).text);
  host.changed();
  const watched = host.sync(session, { epoch: host.epoch, watch: ["c"], have: first.v }, never);
  assert.equal(builds, 2, "the new chat is built at once, inside the pause");
  assert.equal(JSON.parse(watched.text).parts["chat:c"].messages.length, 1);
});

test("phone alerts look at the link's own build instead of making another", (t) => {
  const busyFor = buildClock(t);
  const dir = mkdtempSync(join(tmpdir(), "botkins-heavy-push-"));
  let builds = 0;
  const backend = {
    snapshot: () => { builds++; busyFor(40); return { bots: [], chats: [], runs: [] }; },
    info: () => ({}),
    subscribe: () => () => {},
  };
  const host = new LinkHost({ dir, backend, relay: false });
  t.after(async () => { await host.stop(); rmSync(dir, { recursive: true, force: true }); });
  const device = host.store.addDevice({ name: "Phone", platform: "ios", publicKey: Buffer.alloc(32) });
  host.sync({ deviceId: device.id }, { epoch: host.epoch, watch: [], have: {} }, new Promise(() => {}));
  const before = builds;
  for (let i = 0; i < 5; i++) {
    host.changed();
    host.pushState();
  }
  assert.equal(builds, before, "alerts reuse the paced build while the pause lasts");
});

function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-heavy-git-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); clearFilterOverrides(); });
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  return { dir, git };
}

test("filter overrides are read once per folder until its git config changes", async (t) => {
  const { dir, git } = repo(t);
  assert.ok(configStamp(dir), "a plain repository can be stamped");
  // A driver name no machine's global config has (a CI runner's git-lfs adds `lfs` globally).
  const before = await filterOverrides(dir);
  assert.ok(!before.includes("filter.bkheavy.clean=cat"));
  // Same answer while nothing changed: no git process was started for it.
  assert.equal(await filterOverrides(dir), await filterOverrides(dir));
  git("config", "filter.bkheavy.clean", "bkheavy clean -- %f");
  const after = await filterOverrides(dir);
  assert.ok(after.includes("filter.bkheavy.clean=cat"), "a new driver in .git/config is seen at once");
});

test("a config that includes other files is never cached", (t) => {
  const { dir, git } = repo(t);
  git("config", "include.path", join(dir, "extra.cfg"));
  assert.equal(configStamp(dir), null);
});

test("new files are counted like git counts them, without a git process each", async (t) => {
  const { dir, git } = repo(t);
  const cases = {
    "plain.txt": "a\nb\nc\n",
    "no-newline.txt": "a\nb",
    "empty.txt": "",
    "crlf.txt": "a\r\nb\r\n",
    "binary.bin": Buffer.from([1, 2, 0, 3, 10, 10]),
  };
  for (const [name, body] of Object.entries(cases)) writeFileSync(join(dir, name), body);
  mkdirSync(join(dir, "big"));
  writeFileSync(join(dir, "big", "large.txt"), "line\n".repeat(200_000));
  symlinkSync("plain.txt", join(dir, "link"));
  for (const name of [...Object.keys(cases), "big/large.txt", "link"]) {
    let out;
    try {
      out = git("diff", "--no-index", "--numstat", "--", devNull, name);
    } catch (error) {
      out = error.stdout;
    }
    const m = /^(\d+|-)\t/.exec(out ?? "");
    const expected = m ? (m[1] === "-" ? 0 : Number(m[1])) : 0;
    assert.equal(await newFileLines(join(dir, name)), expected, name);
  }
  assert.equal(await newFileLines(join(dir, "missing")), null);
});

test("without a native recursive watch, a shell command's outputs come from the scan at its end", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-heavy-watch-shell-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (let i = 0; i < 50; i++) mkdirSync(join(dir, "d" + i, "e", "f"), { recursive: true });
  const events = new ArtifactEvents({ artifacts: { record() {}, batch: (fn) => fn() } });
  const job = { folder: dir, started: Date.now(), outputs: new Set() };
  events.watchShell(job, false);
  const group = events.watchers.get(job.folder) ?? [...events.watchers.values()][0];
  assert.ok(group, "the job is grouped for overlap detection");
  assert.ok(group.jobs.has(job));
  const second = { folder: dir, started: Date.now(), outputs: new Set() };
  events.watchShell(second, false);
  assert.equal(second.overlap, true, "overlapping commands in one folder are still told apart");
  job.unwatch();
  second.unwatch();
  assert.equal(events.watchers.size, 0);
});

class FakeClock {
  t = 0;
  queue = [];
  seq = 0;
  setTimeout = (fn, ms) => { const id = ++this.seq; this.queue.push({ id, at: this.t + ms, fn }); return id; };
  clearTimeout = (id) => { this.queue = this.queue.filter((entry) => entry.id !== id); };
  now = () => this.t;
  random = () => 0.5;
  get timers() { return { setTimeout: this.setTimeout, clearTimeout: this.clearTimeout, random: this.random, now: this.now }; }
  /** Runs the timers due by `to`, but with the clock already at `to` (a host that was busy until then). */
  lateTo(to) {
    this.t = to;
    this.runDue();
  }
  /** Runs only the timers already due, once, without moving the clock. */
  runDue() {
    for (const due of this.queue.filter((entry) => entry.at <= this.t).sort((a, b) => a.at - b.at)) {
      this.queue = this.queue.filter((entry) => entry !== due);
      due.fn();
    }
  }
}

test("a relay pong overdue only because the host was busy does not drop the socket", () => {
  const clock = new FakeClock();
  const lines = [];
  const sent = [];
  class Socket {
    constructor() { this.readyState = 1; Socket.last = this; }
    send(data) { sent.push(data); }
    close() { this.closed = true; }
    addEventListener() {}
    set onopen(fn) { this._open = fn; }
    set onmessage(fn) { this._message = fn; }
    set onclose(fn) { this._close = fn; }
    set onerror(fn) {}
  }
  const link = new RelayLink({ url: "https://relay.test", key: "k".repeat(43), serve: async () => ({ status: 200, body: Buffer.alloc(0) }), WebSocket: Socket, timers: clock.timers, log: (line) => lines.push(line) });
  // Exercise the dead-socket deadline directly: the host was blocked well past it.
  let dropped = 0;
  let id;
  link.deadline(10_000, () => dropped++, (next) => { id = next; });
  clock.lateTo(13_000);
  assert.equal(dropped, 0, "a late deadline waits for the frames that arrived while the host was busy");
  // The pong is read now, and clears the timer before the second look.
  link.clear(id);
  clock.runDue();
  assert.equal(dropped, 0);
  // On time, with no pong, the socket is dropped as before.
  link.deadline(10_000, () => dropped++, (next) => { id = next; });
  clock.lateTo(23_000);
  assert.equal(dropped, 1);
  // Late, and still no pong after the frames are read: dropped then.
  link.deadline(10_000, () => dropped++, (next) => { id = next; });
  clock.lateTo(40_000);
  assert.equal(dropped, 1);
  clock.runDue();
  assert.equal(dropped, 2);
});

test("views cut from parsed parts never change the parts they were cut from", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-heavy-views-"));
  const state = {
    bots: [{ id: "b", name: "B" }],
    chats: [
      { id: "mine", botId: "b", title: "Mine", createdBy: "m_sam", time: 1000, job: { x: 1 }, schedules: [{ id: "s" }], projectId: "p", messages: [{ role: "user", text: "hi" }] },
      { id: "secret", botId: "b", title: "Owner", time: 1000, messages: [{ role: "user", text: "private" }] },
    ],
    runs: [],
    spaces: [],
  };
  const host = new LinkHost({ dir, backend: { snapshot: () => state, info: () => ({}), subscribe: () => () => {} }, relay: false });
  t.after(async () => { await host.stop(); rmSync(dir, { recursive: true, force: true }); });
  host.store.set({
    team: {
      roles: [{ id: "r", name: "Chat", perms: { agents: ["view", "chat"] }, bots: "all" }],
      groups: [{ id: "g", name: "G", roleId: "r" }],
      members: [{ id: "m_sam", name: "Sam", groupId: "g", joinedAt: 1 }],
      invites: [], requests: [], chats: {}, views: {},
    },
  });
  const sam = host.store.addDevice({ name: "Sam", platform: "ios", publicKey: Buffer.alloc(32), memberId: "m_sam" });
  const owner = host.store.addDevice({ name: "Owner", platform: "ios", publicKey: Buffer.alloc(32) });
  const never = new Promise(() => {});
  for (const id of [owner.id, sam.id, owner.id]) host.sync({ deviceId: id }, { epoch: host.epoch, watch: ["mine", "secret"], have: {} }, never);
  for (const [name, part] of host.parts) {
    if (name === "quietLive") continue;
    assert.deepEqual(host.parsedPart(part), JSON.parse(part.json), name + " is unchanged after every view was cut from it");
  }
});

test("a reply streaming in remakes only a view's live part, and an approval still reaches the owner's view", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-heavy-live-"));
  const state = {
    bots: [{ id: "b", name: "B" }],
    chats: [
      { id: "own", botId: "b", title: "Own", time: 1000, messages: [{ role: "user", text: "hi" }] },
      { id: "theirs", botId: "b", title: "Theirs", createdBy: "m_sam", time: 1000, messages: [{ role: "user", text: "yo" }] },
    ],
    runs: [],
    streams: { own: "a" },
    requests: [],
  };
  const host = new LinkHost({ dir, backend: { snapshot: () => state, info: () => ({}), subscribe: () => () => {} }, relay: false });
  t.after(async () => { await host.stop(); rmSync(dir, { recursive: true, force: true }); });
  host.store.set({
    team: {
      roles: [{ id: "r", name: "Chat", perms: { agents: ["view", "chat"] }, bots: "all" }],
      groups: [{ id: "g", name: "G", roleId: "r" }],
      members: [{ id: "m_sam", name: "Sam", groupId: "g", joinedAt: 1 }],
      invites: [], requests: [], chats: {}, views: {},
    },
  });
  // An owner device with Admin mode off gets its own cut of the parts (ownerParts).
  const owner = host.store.addDevice({ name: "Owner", platform: "ios", publicKey: Buffer.alloc(32) });
  host.principal = () => ({ kind: "owner", admin: false });
  const session = { deviceId: owner.id };
  const view = () => {
    host.changed();
    host.refresh(["own"]);
    return host.viewParts(session, ["own"], false);
  };
  const first = view();
  const chatsV = first.get("chats").v;
  state.streams = { own: "ab" };
  const second = view();
  assert.equal(second.get("chats").v, chatsV, "the chat list is not made again for a reply's growth");
  assert.match(second.get("live").json, /"ab"/);
  // A member's chat now waits on the owner's approval: it must appear in the owner's list at once.
  state.requests = [{ id: "q", kind: "permission", chatId: "theirs" }];
  state.streams = { own: "abc" };
  const third = view();
  assert.ok(JSON.parse(third.get("chats").json).some((chat) => chat.id === "theirs"), "a chat waiting for the owner is listed");
});
