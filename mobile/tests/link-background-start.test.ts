import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { test } from "node:test";

const load = createRequire(__filename);
function standIn(path: string, exports: unknown) {
  const id = load.resolve(path);
  const replacement = new Module(id);
  replacement.exports = exports;
  replacement.loaded = true;
  load.cache[id] = replacement;
}

const listeners = new Set<(state: string) => void>();
const appState = { currentState: "background", addEventListener: (_: string, callback: (state: string) => void) => {
  listeners.add(callback);
  return { remove: () => listeners.delete(callback) };
} };
/** The app's state changes, and everything that listens hears of it, the link first. */
function become(state: string) {
  appState.currentState = state;
  for (const listener of listeners) listener(state);
}
/** Every set of chats the link was told to follow. */
const watches: [string[], string | undefined, string[] | undefined][] = [];
let textOn = true;
let mode: () => string;
let bootCacheWrites = 0;

test("locked background boot parks storage recovery, and a later push restores the link for one sync", async () => {
  standIn("react-native", { AppState: appState, Platform: { OS: "ios" } });
  standIn("expo-device", {});
  standIn("expo-network", {});
  standIn("expo-crypto", {});
  standIn("expo/fetch", { fetch: async () => { throw new Error("unexpected network call"); } });
  standIn("../src/state/nearby", {});
  standIn("../src/state/presence", {});
  standIn("../modules/botkins-cipher", { nativeCipher: null });
  standIn("../src/state/bootCache", { readBootCache: () => null, writeBootCache: async () => { bootCacheWrites++; }, forgetBootCache: () => {} });
  standIn("../src/state/prefs", { usePrefs: { getState: () => ({ primaryHost: null }) }, loadPrefs: async () => {} });
  standIn("../src/state/chatPrefs", {
    useChatPrefs: { subscribe() {}, getState: () => ({ textStreaming: textOn }) },
    textMode: (on: boolean) => on ? "chunks" : "whole",
  });
  const pairing = { serverId: "host", secretKey: "s", serverKey: "k", name: "Desktop", deviceId: "phone", hosts: ["localhost"] };
  let locked = true;
  let reads = 0;
  standIn("../src/state/keep", { readKept: async (key: string) => {
    if (key !== "botkins.computers.v1" && key !== "botkins.computer.host") return null;
    reads++;
    if (locked) throw new Error("Device locked");
    return JSON.stringify(key === "botkins.computers.v1" ? { current: "host", ids: ["host"] } : pairing);
  } });
  let starts = 0;
  let wakes = 0;
  let rests = 0;
  standIn("../src/link/client", { LinkClient: class {
    constructor(_: unknown, readonly options: { onSync(): void; textStreaming(route: string): string }) {
      mode = () => options.textStreaming("direct");
    }
    watch(ids: string[], kept?: string, replies?: string[]) { watches.push([ids, kept, replies]); }
    textStreamingChanged() {}
    watchReasoning() {}
    start(options: { resting: boolean }) { assert.equal(options.resting, true); starts++; }
    wake() { wakes++; this.options.onSync(); }
    rest() { rests++; }
  } });
  const { boot, syncForPush, restIfAway } = load("../src/state/link");
  await Promise.all([boot(), boot()]);
  assert.deepEqual([reads, starts, wakes], [1, 0, 0]);
  assert.equal(await syncForPush(100), false);
  assert.deepEqual([reads, starts, wakes], [2, 0, 0]);
  locked = false;
  assert.equal(await syncForPush(100), true);
  restIfAway();
  assert.deepEqual([reads, starts, wakes, rests], [4, 1, 1, 1]);
  become("active");
  assert.deepEqual([reads, starts, wakes], [4, 1, 2]);
});

test("only a foreground message view streams replies and a push releases the kept page", async () => {
  const { watchChat, chatOnScreen, syncForPush } = load("../src/state/link");
  watches.length = 0;
  assert.equal(mode(), "whole");
  const closeSheet = watchChat("chat", false);
  assert.equal(mode(), "whole", "the activity sheet follows steps without streaming words");
  let closeChat = watchChat("chat", true);
  assert.equal(mode(), "chunks");
  textOn = false;
  assert.equal(mode(), "whole");
  textOn = true;
  closeChat();
  assert.equal(mode(), "whole", "the sheet still holds the page after the reply goes out of view");
  closeSheet();
  assert.deepEqual(watches.at(-1)?.slice(0, 2), [[], "chat"]);
  assert.equal(chatOnScreen(), undefined);

  closeChat = watchChat("chat", true);
  become("background");
  assert.equal(mode(), "whole", "a push can wake before a screen has released its watch");
  closeChat();
  become("active");
  // Wake immediately primes the last foreground chat before React remounts watchChat.
  assert.deepEqual(watches.at(-1), [["chat"], undefined, []]);
  closeChat = watchChat("chat", true);
  assert.equal(chatOnScreen(), "chat");
  assert.deepEqual(watches.at(-1), [["chat"], undefined, ["chat"]]);
  assert.equal(mode(), "chunks");
  become("background");
  closeChat();
  assert.equal(await syncForPush(100), true);
  assert.deepEqual(watches.at(-1)?.slice(0, 2), [[], undefined]);
  become("active");
  // Without a mounted screen yet, mode stays "whole", while the last foreground chat is still primed for wake.
  assert.equal(mode(), "whole");
  assert.deepEqual(watches.at(-1), [["chat"], undefined, []]);
});

test("primeChat hands off to watchChat in one batched watch with identical reply set and background push prefetches stale chats", async () => {
  const { primeChat, watchChat, syncForPush } = load("../src/state/link");
  const { useApp } = load("../src/state/store");
  watches.length = 0;

  // Tap-to-open: primeChat starts watching with reply; watchChat handoff emits identical tuple (no intermediate replies=[]).
  primeChat("tapped", { withReply: true });
  assert.deepEqual(watches.at(-1), [["tapped"], undefined, ["tapped"]]);
  const callsBeforeMount = watches.length;
  const closeTapped = watchChat("tapped", true);
  assert.equal(watches.length, callsBeforeMount + 1, "batched watchChat publishes once, not twice");
  assert.deepEqual(watches.at(-1), [["tapped"], undefined, ["tapped"]]);

  // Background push with stale summary prefetches the stale chat via bgWatch, flushes cache, and restores empty watch.
  useApp.setState({
    synced: true,
    parts: { chats: [{ id: "tapped", botId: "b", title: "Tapped", time: 999, count: 5, unread: true }] },
    chats: {},
  });
  become("background");
  closeTapped();
  watches.length = 0;
  const writesBefore = bootCacheWrites;
  assert.equal(await syncForPush(5000), true);
  assert.ok(watches.some(([ids]) => ids.includes("tapped")), "background push watched stale chat");
  assert.deepEqual(watches.at(-1)?.slice(0, 2), [[], undefined], "background watch released before resting");
  assert.ok(bootCacheWrites > writesBefore, "boot cache flushed during background push before sleep");

  // Returning to foreground still remembers `tapped` as lastForegroundChat even after the background push!
  become("active");
  assert.deepEqual(watches.at(-1), [["tapped"], undefined, []]);
});

test("a cache made from the same lists and pages is not written again, and a wake in the background follows no chat", async () => {
  const { flushBootCache, watchChat, holdBackgroundLink, restIfAway } = load("../src/state/link");
  const { useApp } = load("../src/state/store");
  become("active");
  // The chat the last test left followed ahead of its screen is taken over and closed.
  watchChat("tapped", false)();
  const row = { id: "one", botId: "b", title: "One", time: 1, count: 1 };
  useApp.setState({ synced: true, parts: { chats: [row], bots: [] }, chats: {} });
  await flushBootCache();
  const written = bootCacheWrites;
  // A reply's words, a run's steps and who is typing change many times a second: none of it is the cache's.
  useApp.setState((state: { parts: object }) => ({ parts: { ...state.parts, runs: [{ id: "r1" }], live: { streams: { one: true }, thinking: {}, intents: {}, speakers: {}, queued: {}, requests: [], active: ["one"] } } }));
  await flushBootCache();
  await flushBootCache();
  assert.equal(bootCacheWrites, written, "nothing the cache holds changed, so nothing is written");
  useApp.setState((state: { parts: object }) => ({ parts: { ...state.parts, chats: [{ ...row, time: 2, count: 2 }] } }));
  await flushBootCache();
  assert.equal(bootCacheWrites, written + 1, "a changed list is written once");

  // The chat that was open when the phone was put away: a push's wake in the background does not follow it.
  const close = watchChat("one", true);
  become("background");
  close();
  restIfAway();
  watches.length = 0;
  const release = holdBackgroundLink("push");
  assert.ok(!watches.some(([ids]) => ids.includes("one")), "a wake in the background follows nothing that isn't shown");
  release();
  become("active");
  assert.deepEqual(watches.at(-1), [["one"], undefined, []], "back in front, the chat is followed at once");
});
