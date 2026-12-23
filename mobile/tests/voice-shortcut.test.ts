// Run the mounted Shortcut listener, real Unified pool, host scoping, store and
// voice launch. Only iOS, the wire and the actual microphone are stand-ins.
import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { test } from "node:test";
import { idForHost } from "../src/state/unified";
import { phoneModule } from "./render-phone";

const load = createRequire(__filename);
function stub(path: string, exports: unknown) {
  const id = load.resolve(path);
  const mod = new Module(id);
  mod.exports = exports;
  mod.loaded = true;
  load.cache[id] = mod;
}

const events = new Set<(state: string) => void>();
const app = {
  currentState: "active",
  addEventListener(_key: string, fn: (state: string) => void) { events.add(fn); return { remove: () => events.delete(fn) }; },
  to(state: string) { app.currentState = state; for (const fn of events) fn(state); },
};
const changed = new Set<(event: { finished: string }) => void>();
let queued: string | undefined;
const live = new Set<string>();
const native = {
  addListener(_key: string, fn: (event: { finished: string }) => void) { changed.add(fn); return { remove: () => changed.delete(fn) }; },
  enqueue(id: string) { queued = id; live.add(id); for (const fn of changed) fn({ finished: "" }); },
  async take(foreground: boolean) {
    if (!foreground || !queued) return [];
    const id = queued;
    queued = undefined;
    return [{ action: "voice", host: "work", bot: "same", id }];
  },
  async isPending(id: string) { return live.has(id); },
  async finish(id: string) { if (live.delete(id)) for (const fn of changed) fn({ finished: id }); },
};
const opened: string[] = [];
const started: string[][] = [];
const sent: unknown[][] = [];
const chatPrefs = { textStreaming: true, defaultProject: idForHost("work", "p", "home") };
let stops = 0;
let onCreate = async (_signal: AbortSignal) => "chat";
type Peer = { onParts(parts: Record<string, unknown>): void; onState(link: string): void };
const peers = new Map<string, Peer>();
const prefs = { unifiedHosts: true, primaryHost: null, excludedUnifiedHosts: [], settingsHost: null };
stub("react-native", { AppState: app, Platform: { OS: "ios" } });
stub("expo-modules-core", { requireOptionalNativeModule: (name: string) => name === "BotkinsShortcuts" ? native : null });
stub("expo-device", {});
stub("expo-network", {});
stub("expo-crypto", { getRandomBytes: (n: number) => new Uint8Array(n) });
stub("expo/fetch", { fetch: async () => { throw Error("unexpected network"); } });
stub("../src/state/nearby", {});
stub("../src/state/presence", {});
stub("../modules/botkins-cipher", { nativeCipher: null });
stub("../src/state/bootCache", { readBootCache: () => null, writeBootCache: async () => {}, forgetBootCache() {} });
stub("../src/state/prefs", { usePrefs: { getState: () => prefs }, loadPrefs: async () => {}, setPrefs: () => assert.fail("Shortcut changed preferences") });
stub("../src/state/chatPrefs", { useChatPrefs: { subscribe() {}, getState: () => chatPrefs }, loadChatPrefs: async () => {}, textMode: () => "chunks" });
stub("../src/state/keep", {
  keep: async () => {}, forget: async () => {},
  readKept: async (key: string) => {
    if (key === "phone.aiDisclosures.v1") return JSON.stringify({ v: 2, app: "allow" });
    const ids = ["home", "work"];
    if (key === "botkins.computers.v1") return JSON.stringify({ current: ids[0], ids });
    const serverId = ids.find(id => key.endsWith(id));
    return serverId ? JSON.stringify({ serverId, secretKey: "s", serverKey: "k", name: serverId, deviceId: "phone", hosts: ["localhost"] }) : null;
  },
});
stub("../src/link/client", {
  LinkError: class extends Error {},
  LinkClient: class {
    constructor(private pairing: { serverId: string }, options: Peer) { peers.set(pairing.serverId, options); }
    start() {} stop() { stops++; } watch() {} watchReasoning() {} textStreamingChanged() {} rest() {} wake() {}
    async call(method: string, ...args: unknown[]) {
      sent.push([this.pairing.serverId, method, ...args]);
      return "chat";
    }
    callWithSignal(method: string, signal: AbortSignal, ...args: unknown[]) {
      sent.push([this.pairing.serverId, method, ...args]);
      return onCreate(signal);
    }
  },
});
stub("../src/features/open/opening", { showChat: (chat: string) => opened.push(chat) });
stub("../src/features/voice/state", { liveProviderFor: () => "device" });
stub("../src/features/voice/talk", { canTalk: () => false });
stub("../src/features/voice/api", { startChatVoice: (chat: string, bot: string) => started.push([chat, bot]) });

async function until(done: () => boolean) {
  const end = Date.now() + 2000;
  while (!done() && Date.now() < end) await new Promise(resolve => setImmediate(resolve));
  assert.ok(done());
}

test("a saved voice intent survives cold foreground once and does not switch, wait on, or restart any other computer", async t => {
  const { boot } = load("../src/state/link");
  const { useApp } = load("../src/state/store");
  const { listenForShortcuts } = load("../src/features/shortcuts/bridge");
  const { startVoiceShortcut } = load("../src/features/shortcuts/voice");
  const { startOpenShortcut } = load("../src/features/shortcuts/open");
  const stopHeadless = listenForShortcuts(false);
  t.after(stopHeadless);
  native.enqueue("cold");
  await boot();
  const home = peers.get("home")!;
  const work = peers.get("work")!;
  assert.ok(home && work);
  const roster = { bots: [{ id: "retired", hidden: true }, { id: "same" }], chats: [], runs: [], live: {} };
  home.onState("online"); home.onParts(roster);
  app.to("inactive");
  let covers = 0;
  const stop = listenForShortcuts(true, () => { covers++; });
  t.after(stop);
  assert.equal(queued, "cold");
  app.to("active"); app.to("active");
  await until(() => covers === 1);
  home.onState("offline");
  work.onState("online");
  assert.deepEqual(sent, [], "online alone is not a live roster");
  work.onParts(roster);
  await until(() => !live.has("cold"));
  const scopedBot = idForHost("work", "same", "home");
  const scopedChat = idForHost("work", "chat", "home");
  assert.deepEqual(sent, [["work", "createChat", "same"]]);
  assert.deepEqual(opened, [scopedChat]);
  assert.deepEqual(started, [[scopedChat, scopedBot]]);
  assert.equal(useApp.getState().pairing.serverId, "home");
  assert.equal(useApp.getState().unified, true);
  assert.equal(stops, 0);

  const signal = new AbortController().signal;
  work.onParts({ meta: { serverId: "work", capabilities: [] }, settings: {}, projects: [{ id: "p" }] });
  await startOpenShortcut("work", "same", "new", signal, "work");
  assert.deepEqual(sent.at(-1), ["work", "startProjectChat", ["same"], "p"]);
  assert.equal(opened.at(-1), scopedChat);
  const voice = (host: string, bot?: string) => startVoiceShortcut(host, bot, signal, async () => true);
  await voice("work");
  assert.deepEqual(started.at(-1), [scopedChat, scopedBot]);
  await assert.rejects(voice("work", "retired"), /available bot/);
  await assert.rejects(voice("missing", "same"), /paired/);
  const controller = new AbortController();
  const waiting = startVoiceShortcut("home", "same", controller.signal, async () => true);
  controller.abort();
  await assert.rejects(waiting, /cancelled/);
  assert.equal(sent.length, 3);

  let release!: (id: string) => void;
  let wire: AbortSignal | undefined;
  onCreate = sig => new Promise(resolve => { wire = sig; release = resolve; });
  native.enqueue("warm");
  await until(() => wire !== undefined);
  app.to("background");
  assert.equal(wire?.aborted, true);
  release("late");
  app.to("active");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(started.length, 2, "late responses never open a microphone");
  assert.equal(opened.length, 3);
  assert.equal(stops, 0);
  assert.equal(peers.get("work"), work);
  assert.equal(peers.get("home"), home);
});

test("direct new bot threads use only the live target's allowed default and never repurpose existing chats", async () => {
  const link = load("../src/state/link");
  await link.boot();
  const { useApp } = load("../src/state/store");
  const shown: string[] = [];
  const { openBotChat, newBotChat } = phoneModule("../src/features/chat/open", {
    "expo-router": {}, "./navigate": { openChat: id => shown.push(id) }, "@/state/timezones": {}, "./compose": {},
  });
  const bot = idForHost("work", "same", "home");
  const roster = { bots: [{ id: "same" }], projects: [{ id: "p" }], settings: {}, chats: [{ id: "empty", botId: "same", count: 0, time: 1 }] };
  for (const host of ["home", "work"]) {
    const peer = peers.get(host)!;
    peer.onState("online");
    peer.onParts({ ...roster, meta: { serverId: host, capabilities: ["main-chat-v1"] } });
  }
  await until(() => useApp.getState().parts.chats?.length === 2);
  const start = sent.length;
  await openBotChat(bot, "latest");
  assert.equal(shown.at(-1), idForHost("work", "empty", "home"));
  await openBotChat(bot, "new");
  await openBotChat(bot, "main");
  await newBotChat(bot);
  await newBotChat("same");
  const work = peers.get("work")!;
  work.onParts({ settings: { access: { allBots: false } } });
  await newBotChat(bot);
  work.onParts({ settings: {}, projects: [] });
  await newBotChat(bot);
  work.onParts({ projects: roster.projects, meta: { serverId: "work", capabilities: [], you: { kind: "member", memberId: "me" } } });
  await newBotChat(bot);
  assert.deepEqual(sent.slice(start), [
    ["work", "startProjectChat", ["same"], "p"], ["work", "mainChat", "same"],
    ["work", "startProjectChat", ["same"], "p"], ["home", "createChat", "same"],
    ["work", "createChat", "same"], ["work", "createChat", "same"], ["work", "createChat", "same"],
  ]);
});
