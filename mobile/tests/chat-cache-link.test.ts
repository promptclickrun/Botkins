// The chat cache through the real link (src/state/link.ts), a real LinkClient and a real LinkHost with
// the mock backend, on Node's SQLite through tests/sqlite-stand-in.ts. A chat opened, left and opened
// again after a restart of the app shows its messages before the computer answers, then takes the
// computer's newer messages without losing or repeating one; a new message is one row.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import { LinkHost } from "../link-host/index.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import type { Message } from "../src/link/types";
import { expoSqliteStandIn } from "./sqlite-stand-in";

const load = createRequire(__filename);
// The link's own timers (the boot cache's 10 s debounce, a left chat's 15 s linger) would keep this
// file's process alive after the test: started from the phone's source, they don't hold it here.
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

const dir = mkdtempSync(join(tmpdir(), "botkins-chat-cache-link-"));
const sqlite = expoSqliteStandIn();
const clients: { stop(): void }[] = [];
/** The chats the link last told the computer it follows (the kept page too). */
let followed: string[] = [];
const appState = { currentState: "active", addEventListener: () => ({ remove() {} }) };

/** Loads the phone's state modules afresh, as a new launch of the app does. Only the disk survives. */
function launch(saved: Record<string, string>) {
  for (const client of clients.splice(0)) client.stop();
  for (const key of Object.keys(load.cache)) if (key.startsWith(SRC)) delete load.cache[key];
  standIn("react-native", { AppState: appState, Platform: { OS: "ios" }, Dimensions: { get: () => ({ width: 400, height: 800 }) } });
  standIn("expo-device", {});
  standIn("expo-network", { addNetworkStateListener() {}, getNetworkStateAsync: async () => ({ type: "WIFI", isConnected: true }) });
  standIn("expo-crypto", { getRandomBytes: (length: number) => new Uint8Array(randomBytes(length)) });
  standIn("expo/fetch", { fetch: globalThis.fetch });
  standIn("expo-sqlite", sqlite.module);
  standIn("expo-file-system", { Paths: { cache: { uri: pathToFileURL(dir).href } }, Directory: class { uri: string; constructor(parent: { uri: string }, name: string) { this.uri = parent.uri + "/" + name; } } });
  standIn("../src/state/nearby", { findNearby: async () => null });
  standIn("../src/state/presence", { newPresenceKey: async () => null, removePresenceKey() {} });
  standIn("../modules/botkins-cipher", { nativeCipher: null });
  standIn("../src/state/bootCache", { readBootCache: () => null, writeBootCache: async () => true, forgetBootCache() {} });
  standIn("../src/state/prefs", {
    usePrefs: { getState: () => ({ primaryHost: null, unifiedHosts: false, excludedUnifiedHosts: [], settingsHost: null, homeBot: null }), subscribe: () => () => {} },
    loadPrefs: async () => {},
    setPrefs() {},
  });
  standIn("../src/state/chatPrefs", { useChatPrefs: { subscribe() {}, getState: () => ({ textStreaming: false }) }, textMode: () => "whole" });
  standIn("../src/state/keep", { readKept: async (key: string) => saved[key] ?? null, keep: async () => {}, forget: async () => {} });
  const real = load("../src/link/client");
  standIn("../src/link/client", {
    ...real,
    LinkClient: class extends real.LinkClient {
      constructor(...args: unknown[]) {
        super(...args);
        clients.push(this);
      }
      watch(chatIds: string[], keptPage?: string, ...rest: unknown[]) {
        followed = [...chatIds, ...(keptPage ? [keptPage] : [])];
        return super.watch(chatIds, keptPage, ...rest);
      }
    },
  });
  const link = load("../src/state/link");
  const store = load("../src/state/store");
  return { link, store };
}

test("a chat opened, left and opened after a restart shows at once, then takes the computer's newer messages", async (t) => {
  const backend = new MockBackend();
  const host = new LinkHost({ backend, relay: false, port: 0, dir: join(dir, "host") });
  await host.setEnabled(true);
  t.after(async () => {
    for (const client of clients.splice(0)) client.stop();
    await host.stop();
    sqlite.closeAll();
    rmSync(dir, { recursive: true, force: true });
  });
  const chat = backend.state.chats[0]!;
  const words = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => ({ role: (from + i) % 2 ? "assistant" : "user", text: "line " + (from + i), time: 10_000 + from + i }) as Message);
  chat.messages = words(0, 30);
  backend.changed();

  const { pair } = load("../src/link/client");
  const pairing = await pair(globalThis.fetch, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "phone", platform: "ios" });
  const saved = { "botkins.computers.v1": JSON.stringify({ current: pairing.serverId, ids: [pairing.serverId] }), ["botkins.computer." + pairing.serverId]: JSON.stringify(pairing) };
  const inserts = (from: number) => sqlite.log.slice(from).filter((entry) => entry.sql.includes("INTO messages")).length;

  // First launch: open the chat, read it, leave it. Leaving writes it to the device.
  let { link, store } = launch(saved);
  await link.boot();
  await until(() => store.useApp.getState().synced, "the first sync");
  link.primeChat(chat.id);
  let leave = link.watchChat(chat.id, true);
  await until(() => store.useApp.getState().chats[chat.id]?.messages.length === 30, "the chat's page");
  // A reaction the computer doesn't take says so (the drawer is already closed).
  await link.attempt(link.reactToMessage(chat.id, 999, null, "🎉"));
  assert.equal(store.useApp.getState().toast?.tone, "error", "a failed reaction is never silent");
  leave();
  await until(() => inserts(0) === 30, "the chat written on leaving");

  // Opened again in the same session: a new message is one row, not the chat.
  leave = link.watchChat(chat.id, true);
  const mark = sqlite.log.length;
  chat.messages.push(...words(30, 31));
  backend.changed();
  await until(() => store.useApp.getState().chats[chat.id]?.messages.length === 31, "the new message");
  leave();
  await until(() => inserts(mark) >= 1, "the new message written");
  await link.chatCacheIdle();
  assert.equal(inserts(mark), 1, "one new message is one row");

  // The chat has a side pane (the computer's screen), is let go from memory and opened again with
  // nothing new on the computer. The device's copy has no pane, and a computer told the phone holds
  // the page would send nothing: the phone asks for the page whole, so the pane is there again.
  chat.pane = { panels: [{ id: "screen-1", kind: "screen", title: "Screen", botId: chat.botId, createdAt: 1, updatedAt: 1 }], active: "screen-1" };
  backend.changed();
  leave = link.watchChat(chat.id, true);
  await until(() => store.useApp.getState().chats[chat.id]?.pane?.panels.length === 1, "the side pane");
  leave();
  await link.chatCacheIdle();
  await until(() => !followed.includes(chat.id), "the chat no longer followed", 40_000);
  store.useApp.setState((state: { chats: Record<string, unknown> }) => {
    const chats = { ...state.chats };
    delete chats[chat.id];
    return { chats };
  });
  link.primeChat(chat.id);
  leave = link.watchChat(chat.id, true);
  await until(() => !!store.useApp.getState().chats[chat.id], "the chat from the device");
  await until(() => store.useApp.getState().fromDevice[chat.id] === undefined, "the computer's page");
  assert.equal(store.useApp.getState().chats[chat.id].pane?.panels.length, 1, "the side pane came back");
  assert.equal(store.useApp.getState().chats[chat.id].messages.length, 31);
  leave();
  await link.chatCacheIdle();

  // The computer goes away, gets three more messages, and the app is started again.
  host.portOverride = host.port;
  await host.close();
  chat.messages.push(...words(31, 34));
  backend.changed();
  ({ link, store } = launch(saved));
  await link.boot();
  link.primeChat(chat.id, { withReply: true });
  leave = link.watchChat(chat.id, true);
  await until(() => !!store.useApp.getState().chats[chat.id], "the chat from the device");
  const shown = store.useApp.getState().chats[chat.id];
  assert.equal(store.useApp.getState().synced, false, "before the computer answered");
  assert.equal(typeof store.useApp.getState().fromDevice[chat.id], "number", "marked as the device's copy");
  assert.deepEqual(shown.messages.map((m: Message) => m.text), words(0, 31).map((m) => m.text), "every message the phone had, in order");

  await host.listen();
  link.wake();
  await until(() => store.useApp.getState().chats[chat.id]?.messages.length === 34, "the computer's newer messages");
  const after = store.useApp.getState().chats[chat.id];
  assert.deepEqual(after.messages.map((m: Message) => m.text), words(0, 34).map((m) => m.text), "nothing lost, nothing repeated");
  assert.equal(after.messages[0], shown.messages[0], "the rows that didn't change are the same objects: nothing is drawn again");
  assert.equal(store.useApp.getState().fromDevice[chat.id], undefined, "the computer answered");
  leave();
  await link.chatCacheIdle();
});
