// Persisted incremental phone cold resume end to end: real LinkHost, real LinkClient, and real
// state/link.ts across cold relaunches (fresh module loads with only disk files surviving).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { LinkHost } from "../link-host/index.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { LinkClient, pair, type Pairing } from "../src/link/client";
import type { Message } from "../src/link/types";
import {
  type BootCache,
  fileNameOf,
  filesNaming,
  parseBootCache,
  serializeBootCache,
} from "../src/state/bootCacheLogic";
import { expoSqliteStandIn } from "./sqlite-stand-in";

const load = createRequire(__filename);
const schedule = globalThis.setTimeout;
globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
  const handle = schedule(callback, ms, ...args);
  if (/\/mobile\/src\//.test(new Error().stack ?? "")) handle.unref();
  return handle;
}) as typeof setTimeout;

const SRC = join(__dirname, "..", "src") + "/";
function standIn(path: string, exports: unknown) {
  const id = load.resolve(path);
  const replacement = new Module(id);
  replacement.exports = exports;
  replacement.loaded = true;
  load.cache[id] = replacement;
}

async function until(check: () => boolean, label: string, ms = 6000) {
  const end = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < end, "timed out waiting for " + label);
    await sleep(10);
  }
}

type WireRecord = { parts: Record<string, unknown>; v: Record<string, number> | null; epoch: string };

function tapHostNews(host: LinkHost): WireRecord[] {
  const log: WireRecord[] = [];
  const orig = host.news.bind(host);
  host.news = (...args: Parameters<typeof host.news>) => {
    const result = orig(...args);
    if (typeof result?.text === "string") log.push(JSON.parse(result.text) as WireRecord);
    return result;
  };
  return log;
}

function makeHarness(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-cold-resume-"));
  const sqlite = expoSqliteStandIn();
  const bootFiles = new Map<string, string>();
  const clients: { stop(): void }[] = [];
  let appListeners: ((state: string) => void)[] = [];
  const appState = { currentState: "active", addEventListener: (_: string, run: (state: string) => void) => { appListeners.push(run); return { remove() {} }; } };
  const setAppState = (state: string) => { appState.currentState = state; for (const run of appListeners) run(state); };
  let prefsState: Record<string, unknown> = {
    primaryHost: null,
    unifiedHosts: false,
    excludedUnifiedHosts: [],
    settingsHost: null,
    homeBot: null,
  };

  t.after(() => {
    for (const c of clients.splice(0)) c.stop();
    sqlite.closeAll();
    rmSync(dir, { recursive: true, force: true });
  });

  function launch(saved: Record<string, string>, prefsOverride?: Partial<typeof prefsState>) {
    for (const c of clients.splice(0)) c.stop();
    appListeners = [];
    for (const key of Object.keys(load.cache)) if (key.startsWith(SRC)) delete load.cache[key];
    const currentPrefs = { ...prefsState, ...prefsOverride };
    prefsState = currentPrefs;
    standIn("react-native", { AppState: appState, Platform: { OS: "ios" }, Dimensions: { get: () => ({ width: 400, height: 800 }) } });
    standIn("expo-device", {});
    standIn("expo-network", { addNetworkStateListener() {}, getNetworkStateAsync: async () => ({ type: "WIFI", isConnected: true }) });
    standIn("expo-crypto", { getRandomBytes: (length: number) => new Uint8Array(randomBytes(length)) });
    standIn("expo/fetch", { fetch: globalThis.fetch });
    standIn("expo-sqlite", sqlite.module);
    standIn("expo-file-system", {
      Paths: { cache: { uri: pathToFileURL(dir).href } },
      Directory: class { uri: string; constructor(parent: { uri: string }, name: string) { this.uri = parent.uri + "/" + name; } },
    });
    standIn("../src/state/nearby", { findNearby: async () => null });
    standIn("../src/state/presence", { newPresenceKey: async () => null, removePresenceKey() {} });
    standIn("../modules/botkins-cipher", { nativeCipher: null });
    standIn("../src/state/bootCache", {
      readBootCache: (topology: string) => parseBootCache(bootFiles.get(fileNameOf(topology)), topology),
      writeBootCache: async (cache: BootCache) => {
        const text = serializeBootCache(cache);
        const name = fileNameOf(cache.topology);
        if (!text) bootFiles.delete(name);
        else bootFiles.set(name, text);
        return true;
      },
      forgetBootCache: (serverId: string) => {
        for (const name of filesNaming(serverId, [...bootFiles.keys()])) bootFiles.delete(name);
      },
    });
    standIn("../src/state/prefs", {
      usePrefs: { getState: () => currentPrefs, subscribe: () => () => {} },
      loadPrefs: async () => {},
      setPrefs(patch: Record<string, unknown>) { Object.assign(currentPrefs, patch); },
    });
    standIn("../src/state/chatPrefs", {
      useChatPrefs: { subscribe() {}, getState: () => ({ textStreaming: false }) },
      loadChatPrefs: async () => {},
      textMode: () => "whole",
    });
    standIn("../src/state/keep", {
      readKept: async (key: string) => saved[key] ?? null,
      keep: async (key: string, value: string) => { saved[key] = value; },
      forget: async (key: string) => { delete saved[key]; },
    });
    const real = load("../src/link/client");
    standIn("../src/link/client", {
      ...real,
      LinkClient: class extends real.LinkClient {
        constructor(...args: unknown[]) {
          super(...args);
          clients.push(this);
        }
      },
    });
    const link = load("../src/state/link") as typeof import("../src/state/link");
    const store = load("../src/state/store") as typeof import("../src/state/store");
    return { link, store };
  }

  return { dir, bootFiles, launch, setAppState, stopClients: () => { for (const c of clients.splice(0)) c.stop(); } };
}

function savedMap(pairings: Pairing[], current = pairings[0]!.serverId): Record<string, string> {
  const map: Record<string, string> = {
    "botkins.computers.v1": JSON.stringify({ current, ids: pairings.map((p) => p.serverId) }),
  };
  for (const p of pairings) map["botkins.computer." + p.serverId] = JSON.stringify(p);
  return map;
}

test("a restored promotion sends its title only to the synced owner computer that supplied the row", async (t) => {
  const { dir, launch } = makeHarness(t);
  const backend = new MockBackend();
  const host = new LinkHost({ backend, relay: false, port: 0, dir: join(dir, "host") });
  await host.setEnabled(true);
  t.after(() => host.stop());
  const pairing = await pair(fetch, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "phone", platform: "ios" });
  const { link, store } = launch(savedMap([pairing]));
  await link.boot();
  await until(() => store.useApp.getState().synced, "first live sync");
  const { parts } = store.useApp.getState();
  const meta = parts.meta!;
  const improvement = { version: 1 as const, hostId: "current-store", following: [] };
  store.useApp.setState({ parts: { ...parts, improvement, meta: { ...meta, capabilities: [...meta.capabilities, "continuous-improvement-v1"] } } });
  const count = backend.state.board.length;
  assert.throws(() => link.createFollowingGoal("previous-store", "Private title"), /computer changed/);
  await assert.rejects(link.api.improvementRead({ version: 1, type: "matter", hostId: "previous-store", matterId: "m1" }), /original computer/);
  assert.equal(backend.state.board.length, count);
  const goal = await link.createFollowingGoal(improvement.hostId, "My goal");
  assert.equal(goal.title, "My goal");
  assert.equal(backend.state.board.length, count + 1);
});

test("same-epoch cold resume skips unchanged parts, restores live page/pane, keeps writes gated until synced, and sends a 1-row chat delta on first edit", async (t) => {
  const { dir, bootFiles, launch, stopClients } = makeHarness(t);
  const backend = new MockBackend();
  const host = new LinkHost({ backend, relay: false, port: 0, dir: join(dir, "host") });
  await host.setEnabled(true);
  t.after(() => host.stop());

  const homeChat = backend.state.chats[0]!;
  homeChat.main = true;
  homeChat.messages = Array.from({ length: 12 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    text: "msg " + i,
    time: 1000 + i,
  }) as Message);
  homeChat.pane = { panels: [{ id: "screen-1", kind: "screen", title: "Screen", botId: homeChat.botId, createdAt: 1, updatedAt: 1 }], active: "screen-1" };
  backend.changed();

  const pairing = await pair(fetch, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "phone", platform: "ios" });
  const saved = savedMap([pairing]);

  // Launch 1: sync live, open Home chat, flush boot cache with checkpoint.
  let { link, store } = launch(saved);
  await link.boot();
  await until(() => store.useApp.getState().synced, "first live sync");
  let leave = link.watchChat(homeChat.id, false);
  await until(() => store.useApp.getState().chats[homeChat.id]?.pane?.panels.length === 1, "home chat with pane");
  await link.flushBootCache();
  leave();
  stopClients();

  const rawFile = bootFiles.get(fileNameOf("single:" + pairing.serverId));
  assert.ok(rawFile, "boot cache written");
  const disk = parseBootCache(rawFile, "single:" + pairing.serverId)!;
  assert.equal(disk.hosts[0]!.resume?.epoch, host.epoch);
  assert.equal(disk.hosts[0]!.resume?.deviceId, pairing.deviceId);
  assert.equal(disk.hosts[0]!.resume?.chatSummaryDeltas, true);
  assert.ok(disk.hosts[0]!.resume!.have.bots! > 0);
  assert.ok(disk.hosts[0]!.resume!.have.chats! > 0);
  assert.equal("meta" in disk.hosts[0]!.resume!.have, false);
  assert.equal("live" in disk.hosts[0]!.resume!.have, false);

  // Pause listening briefly so we can verify cold-start hydration keeps synced=false (writes gated).
  host.portOverride = host.port;
  await host.close();

  const wire = tapHostNews(host);
  ({ link, store } = launch(saved));
  await link.boot();
  assert.equal(store.useApp.getState().hydrated, true, "hydrated on frame 1");
  assert.equal(store.useApp.getState().synced, false, "never synced from persisted cache");
  assert.ok(store.useApp.getState().parts.bots!.length > 0, "bots drawn from cache");
  assert.equal(typeof store.useApp.getState().fromDevice[homeChat.id], "number", "cached home chat marked fromDevice");
  assert.equal(store.useApp.getState().chats[homeChat.id]?.pane, undefined, "cached home chat has no pane");

  // Re-open the SAME host instance (same epoch!) and wake the phone.
  await host.listen();
  link.wake();
  await until(() => store.useApp.getState().synced && store.useApp.getState().fromDevice[homeChat.id] === undefined, "resumed live sync + live home chat");

  const firstLive = wire.find((entry) => entry.v && "meta" in entry.parts)!;
  assert.ok(firstLive, "received live sync batch with meta");
  assert.equal(firstLive.epoch, host.epoch);
  for (const skipped of ["bots", "chats", "settings", "sections", "chatSections", "projects"]) {
    assert.equal(skipped in firstLive.parts, false, skipped + " must be skipped on same-epoch cold resume");
    assert.ok(typeof firstLive.v![skipped] === "number", skipped + " version still reported in v");
  }
  assert.ok("meta" in firstLive.parts, "meta is always fetched live");
  assert.ok("live" in firstLive.parts, "live is always fetched live");
  assert.ok("tasks" in firstLive.parts, "partial tasks part is always fetched live");
  assert.ok(("chat:" + homeChat.id) in firstLive.parts, "home chat page is fetched live");
  assert.equal(store.useApp.getState().chats[homeChat.id]?.pane?.panels.length, 1, "side pane restored from live page");

  // First chat edit after 0-byte cold resume arrives as a 1-row delta patch, not a full list!
  const beforeWire = wire.length;
  homeChat.title = "Edited after cold resume";
  homeChat.time = Date.now();
  backend.changed();
  await until(() => store.useApp.getState().parts.chats?.find((c) => c.id === homeChat.id)?.title === "Edited after cold resume", "delta chat edit");
  const editFrame = wire.slice(beforeWire).find((entry) => "chats" in entry.parts)!;
  assert.equal((editFrame.parts.chats as { patch?: string }).patch, "chats", "first edit after cold resume is a row patch");
  assert.deepEqual((editFrame.parts.chats as { set: Array<{ id: string }> }).set.map((r) => r.id), [homeChat.id]);
});

test("host restart (new epoch) drops persisted checkpoint and syncs full state cleanly", async (t) => {
  const { dir, launch, stopClients } = makeHarness(t);
  const backend = new MockBackend();
  const hostDir = join(dir, "host-restart");
  let host = new LinkHost({ backend, relay: false, port: 0, dir: hostDir });
  await host.setEnabled(true);
  const port = host.port;
  t.after(() => host.stop());

  const pairing = await pair(fetch, { hosts: ["127.0.0.1:" + port], code: host.startPairing().code }, { name: "phone", platform: "ios" });
  const saved = savedMap([pairing]);

  let { link, store } = launch(saved);
  await link.boot();
  await until(() => store.useApp.getState().synced, "initial sync");
  await link.flushBootCache();
  stopClients();

  const oldEpoch = host.epoch;
  await host.stop();

  // Brand-new LinkHost instance on the same port and dir -> new epoch.
  backend.state.bots[0]!.name = "Renamed After Restart";
  host = new LinkHost({ backend, relay: false, port, dir: hostDir });
  await host.setEnabled(true);
  assert.notEqual(host.epoch, oldEpoch);
  const wire = tapHostNews(host);

  ({ link, store } = launch(saved));
  await link.boot();
  await until(() => store.useApp.getState().synced && store.useApp.getState().parts.bots?.[0]?.name === "Renamed After Restart", "full resync on new epoch");

  const first = wire.find((entry) => entry.v && "meta" in entry.parts)!;
  assert.ok("bots" in first.parts, "bots sent in full on epoch change");
  assert.ok(Array.isArray(first.parts.chats), "chats sent in full on epoch change");
  assert.ok("settings" in first.parts, "settings sent in full on epoch change");
});

test("partial cache with stripped inboxActions fetches live chats while still skipping unchanged bots and settings", async (t) => {
  const { dir, launch, stopClients } = makeHarness(t);
  const backend = new MockBackend();
  const host = new LinkHost({ backend, relay: false, port: 0, dir: join(dir, "host-partial") });
  await host.setEnabled(true);
  t.after(() => host.stop());

  const chat = backend.state.chats[0]!;
  chat.inboxActions = [{ id: "card-1", messageIndex: 0, kind: "card", title: "Approve", state: "open", needsYou: true }];
  backend.changed();

  const pairing = await pair(fetch, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "phone", platform: "ios" });
  const saved = savedMap([pairing]);

  let { link, store } = launch(saved);
  await link.boot();
  await until(() => store.useApp.getState().synced, "first sync");
  assert.equal(store.useApp.getState().parts.chats?.find((c) => c.id === chat.id)?.inboxActions?.length, 1);
  await link.flushBootCache();
  stopClients();

  const wire = tapHostNews(host);
  ({ link, store } = launch(saved));
  await link.boot();
  await until(() => store.useApp.getState().synced, "resumed sync");

  const first = wire.find((entry) => entry.v && "meta" in entry.parts)!;
  assert.ok(Array.isArray(first.parts.chats), "chats fetched live because inboxActions were stripped from cache");
  assert.equal("bots" in first.parts, false, "unchanged bots still skipped");
  assert.equal("settings" in first.parts, false, "unchanged settings still skipped");
  assert.equal(store.useApp.getState().parts.chats?.find((c) => c.id === chat.id)?.inboxActions?.length, 1, "open inboxActions preserved");
});

test("same-epoch authorization changes (member role/chat/project withdrawal and owner admin toggle) deliver fresh authorized views", async (t) => {
  const { dir, launch, stopClients } = makeHarness(t);
  const backend = new MockBackend();
  backend.state.projects = [{ id: "proj-1", name: "Secret Project", folder: "/tmp/p", color: "#000", todos: [], createdAt: 1, lastUsed: 1 }];
  const host = new LinkHost({ backend, relay: false, port: 0, dir: join(dir, "host-auth") });
  await host.setEnabled(true);
  t.after(() => host.stop());

  // Pair an owner admin client to configure team roles, groups, invites, and chat shares.
  const adminPairing = await pair(fetch, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "Admin", platform: "ios" });
  const admin = new LinkClient(adminPairing, { fetch, onParts() {}, onState() {} });
  t.after(() => admin.stop());

  const collab = structuredClone(host.store.data.team.roles.find((one: { id: string }) => one.id === "r_collab"));
  collab.bots = "all";
  collab.projects = ["proj-1"];
  collab.perms = { ...collab.perms, projects: ["view"], tasks: ["view"] };
  await admin.call("link.team.saveRole", collab);
  await admin.call("link.team.saveGroup", { id: "g_makers", name: "Makers", roleId: "r_collab" });
  const invite = await admin.call<{ code: string }>("link.team.createInvite", { groupId: "g_makers", days: 7, maxUses: 1 });

  const { startJoin, checkJoin } = load("../src/link/client") as typeof import("../src/link/client");
  const target = {
    hosts: ["127.0.0.1:" + host.port],
    code: invite.code,
    serverId: host.status().serverId,
    serverKey: Buffer.from(host.store.data.keys.publicKey).toString("base64url"),
    name: host.status().name,
  };
  const started = await startJoin(fetch, target, { name: "Sam iPhone", platform: "ios", kind: "phone", person: "Sam" });
  assert.equal(started.result.status, "pending");
  await admin.call("link.team.approve", started.result.requestId);
  const checked = await checkJoin(fetch, started.attempt);
  assert.equal(checked.status, "approved");
  const memberPairing = checked.pairing;
  assert.equal(memberPairing.member, true);

  const memberId = host.store.data.team.members[0]!.id;
  const chatA = backend.state.chats[0]!;
  const chatB = backend.state.chats[1]!;
  await admin.call("link.team.inviteToChat", chatA.id, memberId);
  await admin.call("link.team.inviteToChat", chatB.id, memberId);
  backend.changed();

  const saved = savedMap([memberPairing]);
  let { link, store } = launch(saved);
  await link.boot();
  await until(() => store.useApp.getState().synced && (store.useApp.getState().parts.chats?.length ?? 0) >= 2 && (store.useApp.getState().parts.projects?.length ?? 0) === 1, "member initial sync");
  const leaveB = link.watchChat(chatB.id, false);
  await until(() => !!store.useApp.getState().chats[chatB.id], "member opened chatB");
  await link.flushBootCache();
  leaveB();
  stopClients();

  // While member phone is dead (SAME host epoch!): remove chatB invite, restrict bots to first bot only, remove projects permission!
  const keptBotId = backend.state.bots[0]!.id;
  await admin.call("link.team.removeFromChat", chatB.id, memberId);
  await admin.call("link.team.saveRole", {
    ...collab,
    bots: [keptBotId],
    perms: { ...collab.perms, projects: [] },
  });

  const wire = tapHostNews(host);
  ({ link, store } = launch(saved));
  await link.boot();
  await until(() => store.useApp.getState().synced, "member cold resume after role withdrawal");

  const first = wire.find((entry) => entry.v && "meta" in entry.parts)!;
  assert.ok("bots" in first.parts, "revoked bot triggers fresh bots");
  assert.ok(Array.isArray(first.parts.chats), "revoked chat triggers fresh chats");
  assert.deepEqual(first.parts.projects, [], "revoked projects triggers explicit empty array");
  assert.equal("settings" in first.parts, false, "unchanged settings still skipped");
  assert.deepEqual(store.useApp.getState().parts.bots?.map((b) => b.id), [keptBotId]);
  assert.equal(store.useApp.getState().chats[chatB.id], undefined, "revoked hydrated chatB evicted");
  assert.deepEqual(store.useApp.getState().parts.projects, []);
  stopClients();

  // Owner Admin mode toggle while cold on same epoch.
  const ownerPairing = await pair(fetch, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "Owner Phone", platform: "ios" });
  const ownerSaved = savedMap([ownerPairing]);
  ({ link, store } = launch(ownerSaved));
  await link.boot();
  await until(() => store.useApp.getState().synced, "owner sync");
  assert.equal(store.useApp.getState().parts.meta?.you?.kind, "owner");
  await link.flushBootCache();
  stopClients();

  // Toggle admin mode on the host while owner phone is dead (same epoch!).
  host.setAdminMode(ownerPairing.deviceId, true);
  const ownerWire = tapHostNews(host);
  ({ link, store } = launch(ownerSaved));
  await link.boot();
  await until(() => store.useApp.getState().synced, "owner cold resume after admin toggle");
  const ownerFirst = ownerWire.find((entry) => entry.v && "meta" in entry.parts)!;
  assert.equal((ownerFirst.parts.meta as { you?: { admin?: boolean } }).you?.admin, true);
  assert.ok("bots" in ownerFirst.parts, "switching owner view delivers new view's bots");
});

test("revocation while cold clears hydrated state and deletes boot cache; re-pairing with a new deviceId discards old checkpoint", async (t) => {
  const { dir, bootFiles, launch, stopClients } = makeHarness(t);
  const backend = new MockBackend();
  const host = new LinkHost({ backend, relay: false, port: 0, dir: join(dir, "host-revoke") });
  await host.setEnabled(true);
  t.after(() => host.stop());

  const pairing1 = await pair(fetch, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "phone 1", platform: "ios" });
  const saved = savedMap([pairing1]);

  let { link, store } = launch(saved);
  await link.boot();
  await until(() => store.useApp.getState().synced, "initial sync");
  await link.flushBootCache();
  stopClients();
  assert.ok(bootFiles.has(fileNameOf("single:" + pairing1.serverId)));

  // Revoke device on host while phone is dead.
  host.removeDevice(pairing1.deviceId);

  ({ link, store } = launch(saved));
  await link.boot();
  await until(() => store.useApp.getState().link === "revoked", "revoked state");
  assert.equal(store.useApp.getState().synced, false, "never became synced");
  assert.equal(store.useApp.getState().hydrated, false, "hydrated cleared on revocation");
  assert.deepEqual(store.useApp.getState().parts, {}, "cached parts cleared on revocation");
  await link.flushBootCache();
  assert.equal(bootFiles.has(fileNameOf("single:" + pairing1.serverId)), false, "boot cache deleted on revocation");

  // Re-pair with a brand new deviceId on the same serverId while an old cache exists -> old cache forgotten, full sync runs.
  const pairing2 = await pair(fetch, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "phone 2", platform: "ios" });
  assert.notEqual(pairing2.deviceId, pairing1.deviceId);
  assert.equal(pairing2.serverId, pairing1.serverId);

  const saved2 = savedMap([pairing2]);
  ({ link, store } = launch(saved2));
  await link.boot();
  await until(() => store.useApp.getState().synced, "pairing2 synced");
  await link.flushBootCache();

  const pairing3 = await pair(fetch, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "phone 3", platform: "ios" });
  const wire = tapHostNews(host);
  await link.joinWithPairing(pairing3);
  await until(() => store.useApp.getState().synced && store.useApp.getState().pairing?.deviceId === pairing3.deviceId, "pairing3 synced");
  const first = wire.find((entry) => entry.v && "meta" in entry.parts)!;
  assert.ok("bots" in first.parts && Array.isArray(first.parts.chats), "new deviceId did a full sync");
});

test("host validates malformed have maps and cold resume removes parts withdrawn from the host", async (t) => {
  const { dir, launch, stopClients } = makeHarness(t);
  const backend = new MockBackend();
  const host = new LinkHost({ backend, relay: false, port: 0, dir: join(dir, "host-validate") });
  await host.setEnabled(true);
  t.after(() => host.stop());

  const pairing = await pair(fetch, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "phone", platform: "ios" });

  // 1. Malformed `have` payloads sent directly to host sync safely fall back to full parts.
  const probe = new LinkClient(pairing, { fetch, onParts() {}, onState() {} });
  t.after(() => probe.stop());
  const badOversized = Object.fromEntries(Array.from({ length: 300 }, (_, i) => ["k" + i, 1]));
  for (const badHave of [[1, 2], { bots: -1, chats: "10", settings: 999_999, __proto__: 1 }, badOversized]) {
    const res = await probe.call<{ epoch: string; v: Record<string, number>; parts: Record<string, unknown> }>("link.sync", {
      epoch: host.epoch,
      have: badHave,
      watch: [],
      wait: 0,
    });
    assert.ok("bots" in res.parts && "chats" in res.parts && "settings" in res.parts, "malformed have triggers full parts");
  }

  // 2. Withdrawn part (`spaces` disabled on host while phone is cold, same epoch) is deleted from store on cold resume.
  const saved = savedMap([pairing]);
  let { link, store } = launch(saved);
  await link.boot();
  await until(() => store.useApp.getState().synced && (store.useApp.getState().parts.spaces?.length ?? 0) > 0, "initial sync with spaces");
  await link.flushBootCache();
  stopClients();

  backend.spacesOn = false;
  delete backend.state.spaces;
  backend.changed();

  const wire = tapHostNews(host);
  ({ link, store } = launch(saved));
  await link.boot();
  await until(() => store.useApp.getState().synced, "resumed sync after spaces removed");

  const first = wire.find((entry) => entry.v && "meta" in entry.parts)!;
  assert.equal("bots" in first.parts, false, "unchanged bots still skipped");
  assert.equal("spaces" in first.v!, false, "withdrawn spaces omitted from v");
  assert.equal(store.useApp.getState().parts.spaces, undefined, "withdrawn spaces deleted from hydrated store");
});

test("unified mode cold resume skips unchanged parts across hosts, refreshes hostName on rename, and drops revoked host", async (t) => {
  const { dir, launch, stopClients } = makeHarness(t);
  const cloudBackend = new MockBackend();
  const macBackend = new MockBackend();
  cloudBackend.state.bots = [{ id: "bot-cloud", name: "Cloud Bot", role: "Helper", instructions: "", face: "a" }];
  cloudBackend.state.chats = [
    { id: "chat-cloud", botId: "bot-cloud", title: "Cloud Main", time: 500, count: 1, main: true, messages: [{ role: "user", text: "hi", time: 500 }] },
    { id: "chat-cloud-2", botId: "bot-cloud", title: "Cloud Second Thread With Context", time: 450, count: 1, messages: [{ role: "user", text: "second thread body", time: 450 }] },
  ];
  macBackend.state.bots = [{ id: "bot-mac", name: "Mac Bot", role: "Helper", instructions: "", face: "b" }];
  macBackend.state.chats = [{ id: "chat-mac", botId: "bot-mac", title: "Mac Main", time: 400, count: 1, main: true, messages: [{ role: "user", text: "yo", time: 400 }] }];

  const cloud = new LinkHost({ backend: cloudBackend, relay: false, port: 0, dir: join(dir, "cloud"), name: "Cloud" });
  const mac = new LinkHost({ backend: macBackend, relay: false, port: 0, dir: join(dir, "mac"), name: "Mac" });
  await cloud.setEnabled(true);
  await mac.setEnabled(true);
  t.after(async () => { await cloud.stop(); await mac.stop(); });

  const cloudPairing = await pair(fetch, { hosts: ["127.0.0.1:" + cloud.port], code: cloud.startPairing().code }, { name: "phone", platform: "ios" });
  const macPairing = await pair(fetch, { hosts: ["127.0.0.1:" + mac.port], code: mac.startPairing().code }, { name: "phone", platform: "ios" });
  const saved = savedMap([cloudPairing, macPairing], cloudPairing.serverId);

  let { link, store } = launch(saved, { unifiedHosts: true, primaryHost: cloudPairing.serverId });
  await link.boot();
  await until(() => store.useApp.getState().synced && (store.useApp.getState().parts.bots?.length ?? 0) === 2, "unified initial sync");
  await link.flushBootCache();
  stopClients();
  await sleep(60);
  await until(() => cloud.waiters.size === 0 && mac.waiters.size === 0, "launch 1 disconnected");

  // Rename Mac while phone is cold (same epoch!).
  mac.renameHost("Studio Mac");

  const cloudWire = tapHostNews(cloud);
  const macWire = tapHostNews(mac);
  ({ link, store } = launch(saved, { unifiedHosts: true, primaryHost: cloudPairing.serverId }));
  await link.boot();
  await until(() => {
    const hosts = store.useApp.getState().unifiedHosts;
    return store.useApp.getState().synced && hosts.length === 2 && hosts.every((h) => h.state === "online");
  }, "unified resumed sync");

  const cloudFirst = cloudWire.find((entry) => entry.v && "meta" in entry.parts)!;
  const macFirst = macWire.find((entry) => entry.v && "meta" in entry.parts)!;
  assert.equal("bots" in cloudFirst.parts, false, "primary cloud skipped unchanged bots");
  assert.equal("chats" in cloudFirst.parts, false, "primary cloud skipped unchanged chats");
  assert.equal("bots" in macFirst.parts, false, "secondary mac skipped unchanged bots");
  assert.ok(Array.isArray(macFirst.parts.chats), "secondary mac fetched chats cleanly without scoped chatBase");
  const macBot = store.useApp.getState().parts.bots?.find((b) => b.name === "Mac Bot");
  assert.equal(macBot?.hostName, "Studio Mac", "kept secondary bot refreshed its hostName badge after host rename");

  // First chat edit on primary cloud after unified cold resume is still a 1-row patch!
  const before = cloudWire.length;
  cloudBackend.state.chats[0]!.title = "Cloud Delta";
  cloudBackend.state.chats[0]!.time = Date.now();
  cloudBackend.changed();
  await until(() => store.useApp.getState().parts.chats?.some((c) => c.title === "Cloud Delta"), "primary cloud delta edit");
  const patchFrame = cloudWire.slice(before).find((entry) => "chats" in entry.parts)!;
  assert.equal((patchFrame.parts.chats as { patch?: string }).patch, "chats");

  // Revoking Mac drops Mac's bots while keeping Cloud online.
  mac.removeDevice(macPairing.deviceId);
  await until(() => store.useApp.getState().unifiedHosts.find((h) => h.id === macPairing.serverId)?.state === "revoked", "mac revoked");
  assert.deepEqual(store.useApp.getState().parts.bots?.map((b) => b.name), ["Cloud Bot"]);
});

test("tampered chatSummaryDeltas checkpoint against an older host lacking chat-summary-deltas-v1 self-heals with a full snapshot", async (t) => {
  const { dir } = makeHarness(t);
  const backend = new MockBackend();
  const host = new LinkHost({ backend, relay: false, port: 0, dir: join(dir, "host-old") });
  await host.setEnabled(true);
  t.after(() => host.stop());

  const origMeta = host.meta.bind(host);
  host.meta = () => {
    const m = origMeta();
    return { ...m, capabilities: m.capabilities.filter((c: string) => c !== "chat-summary-deltas-v1") };
  };
  const pairing = await pair(fetch, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "phone", platform: "ios" });

  // Discover current host versions with a probe sync.
  const firstClient = new LinkClient(pairing, { fetch, onParts() {}, onState() {} });
  t.after(() => firstClient.stop());
  const probe = await firstClient.call<{ epoch: string; v: Record<string, number>; parts: { chats: unknown[] } }>("link.sync", {
    epoch: "", have: {}, watch: [], wait: 0,
  });

  // Seed a tampered checkpoint claiming chatSummaryDeltas=true at the exact matching chats version.
  const received: Record<string, unknown>[] = [];
  const client = new LinkClient(pairing, {
    fetch,
    chatSummaryDeltas: true,
    resume: {
      epoch: probe.epoch,
      have: { chats: probe.v.chats!, bots: probe.v.bots! },
      chatSummaryDeltas: true,
      chatRows: (probe.parts.chats as Array<{ id: string }>).map((c) => ({ ...c })) as never,
    },
    onParts: (parts) => received.push(parts),
    onState() {},
  });
  t.after(() => client.stop());
  client.start();

  await until(() => received.some((parts) => Array.isArray(parts.chats)), "full snapshot recovery for older host");
  assert.ok(received.some((parts) => Array.isArray(parts.chats) && Array.isArray(parts.bots)), "self-healed with full snapshot");
});

// ---- After one sync, a cold start with the computer asleep draws Home from the cache (#1416).

async function pairedHost(t: TestContext, dir: string) {
  const host = new LinkHost({ backend: new MockBackend(), relay: false, port: 0, dir: join(dir, "host") });
  await host.setEnabled(true);
  t.after(() => host.stop());
  const scan = () => pair(fetch, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "phone", platform: "ios" });
  return { host, scan };
}

test("a short session, then a cold start with the computer asleep, shows Home from the cache", async (t) => {
  const h = makeHarness(t);
  const { host, scan } = await pairedHost(t, h.dir);
  const saved = savedMap([await scan()]);
  const first = h.launch(saved);
  await first.link.boot();
  await until(() => first.store.useApp.getState().synced, "first live sync");
  const bots = first.store.useApp.getState().parts.bots!.length;
  h.setAppState("background");
  await until(() => h.bootFiles.size === 1, "the cache written on leaving", 1000);
  h.stopClients();
  await host.stop();
  h.setAppState("active");
  const { link, store } = h.launch(saved);
  await link.boot();
  await until(() => store.useApp.getState().link === "offline", "the computer to be out of reach");
  const state = store.useApp.getState();
  assert.deepEqual([state.hydrated, state.synced, state.parts.bots?.length], [true, false, bots]);
});

test("the first sync is kept soon, so an app that is closed or crashes in its first seconds still has Home", async (t) => {
  const h = makeHarness(t);
  const { scan } = await pairedHost(t, h.dir);
  const first = h.launch(savedMap([await scan()]));
  await first.link.boot();
  await until(() => first.store.useApp.getState().synced, "first live sync");
  await until(() => h.bootFiles.size === 1, "the first cache", 3000);
});

test("pairing the same computer again keeps a cache of the new pairing", async (t) => {
  const h = makeHarness(t);
  const { host, scan } = await pairedHost(t, h.dir);
  const saved = savedMap([await scan()]);
  const first = h.launch(saved);
  await first.link.boot();
  await until(() => first.store.useApp.getState().synced, "first live sync");
  await first.link.flushBootCache();
  const again = await scan();
  await first.link.joinWithPairing(again);
  await until(() => first.store.useApp.getState().synced, "the new pairing's sync");
  h.setAppState("background");
  await until(() => [...h.bootFiles.values()].some((text) => text.includes(again.deviceId!)), "the new pairing's cache", 1000);
  h.stopClients();
  await host.stop();
  h.setAppState("active");
  const { link, store } = h.launch(saved);
  await link.boot();
  await until(() => store.useApp.getState().link === "offline", "the computer to be out of reach");
  assert.equal(store.useApp.getState().hydrated, true);
  assert.ok(store.useApp.getState().parts.bots!.length > 0);
});

test("a signed-in phone keeps the cached Home of a computer it paired with itself", async (t) => {
  const h = makeHarness(t);
  const { host, scan } = await pairedHost(t, h.dir);
  const pairing = await scan();
  const saved = savedMap([pairing]);
  const first = h.launch(saved);
  await first.link.boot();
  await until(() => first.store.useApp.getState().synced, "first live sync");
  await first.link.flushBootCache();
  h.stopClients();
  await host.stop();
  const { link, store } = h.launch(saved);
  await link.boot();
  // What signing in does at launch for the computer used last (src/state/profile.ts).
  link.activateProfilePairing(pairing);
  await until(() => store.useApp.getState().link === "offline", "the computer to be out of reach");
  assert.equal(store.useApp.getState().hydrated, true);
  assert.ok(store.useApp.getState().parts.bots!.length > 0);
});
