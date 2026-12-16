// Unified mode (two or more computers) keeps the same 100 ms text pacing as one computer, and a
// structural change still reaches the store at once. Runs the real link.ts, batcher and store with
// stand-ins for the native modules and the link clients.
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

type Options = { onParts(parts: Record<string, unknown>): void; onState(link: string): void; onHosts(hosts: string[]): void; onRoute(route: string): void };
const clients = new Map<string, Options>();
const usageReads: string[] = [];
let cardReply: ((method: string, serverId: string) => unknown) | undefined;
const pairings = ["h1", "h2"].map((serverId) => ({ serverId, secretKey: "s", serverKey: "k", name: serverId, deviceId: "phone", hosts: ["localhost"] }));

const app = { currentState: "active" as string | null, addEventListener: (_: string, listener: (state: string) => void) => {
  change = listener;
  return { remove() {} };
} };
let change: (state: string) => void;
standIn("react-native", { AppState: app, Platform: { OS: "ios" } });
standIn("expo-device", {});
standIn("expo-network", {});
standIn("expo-crypto", { getRandomBytes: (n: number) => new Uint8Array(n) });
standIn("expo/fetch", { fetch: async () => { throw new Error("unexpected network call"); } });
standIn("../src/state/nearby", {});
standIn("../src/state/presence", {});
standIn("../modules/botkins-cipher", { nativeCipher: null });
standIn("../src/state/bootCache", { readBootCache: () => null, writeBootCache: async () => {}, forgetBootCache: () => {} });
const prefs = { primaryHost: null, unifiedHosts: true, excludedUnifiedHosts: [], settingsHost: null };
standIn("../src/state/prefs", { usePrefs: { getState: () => prefs }, loadPrefs: async () => {}, setPrefs: (patch: Partial<typeof prefs>) => Object.assign(prefs, patch) });
standIn("../src/state/chatPrefs", { useChatPrefs: { subscribe() {}, getState: () => ({ textStreaming: true }) }, textMode: () => "chunks" });
standIn("../src/state/keep", {
  keep: async () => {},
  forget: async () => {},
  readKept: async (key: string) => {
    if (key === "botkins.computers.v1") return JSON.stringify({ current: "h1", ids: ["h1", "h2"] });
    const pairing = pairings.find((item) => key.endsWith(item.serverId));
    return pairing ? JSON.stringify(pairing) : null;
  },
});
standIn("../src/link/client", {
  LinkError: class extends Error {
    constructor(readonly code: string, message: string) { super(message); }
  },
  LinkClient: class {
    constructor(private pairing: { serverId: string }, options: Options) { clients.set(pairing.serverId, options); }
    async call(method: string) {
      if (cardReply && (method === "chat.a2uiAction" || method === "chat.a2uiPatchData")) return cardReply(method, this.pairing.serverId);
      assert.equal(method, "usage");
      usageReads.push(this.pairing.serverId);
      return { days: 7, totals: { turns: 1, input: 50, output: 10, cacheRead: 0, cost: 0, priced: 0 }, byDay: [], byModel: [], byBot: [], byHarness: [] };
    }
    start() {}
    stop() {}
    watch() {}
    watchReasoning() {}
    textStreamingChanged() {}
    rest() {}
    wake() {}
  },
});

test("card receipts patch the working run, survive promotion and never overwrite a newer surface", async t => {
  const { boot, chatA2uiAction, chatA2uiPatchData } = load("../src/state/link");
  const { useApp } = load("../src/state/store");
  await boot();
  const saved = useApp.getState();
  t.after(() => { cardReply = undefined; useApp.setState(saved); });
  const surface = { surfaceId: "live", createdAt: 2, updatedAt: 2, dataModel: {}, components: [] };
  const other = { ...surface, surfaceId: "sibling" };
  const run = { id: "r", chatId: "c", status: "Working", a2uiSurfaces: [surface, other] };
  const accepted = { ...surface, updatedAt: 3, acted: { "live:root:approve:approve:0": {} } };
  const kept = { ...accepted, updatedAt: 4, dataModel: { choice: "dismissed" } };
  useApp.setState({ chats: {}, running: { c: run, other: { ...run, chatId: "other" } } });
  cardReply = method => ({ ok: true, surface: method === "chat.a2uiAction" ? accepted : kept });
  const action = { surfaceId: "live", name: "approve", sourceComponentId: "root:approve", actionId: "live:root:approve:approve:0" };
  await chatA2uiAction("c", action);
  assert.deepEqual(useApp.getState().running.c.a2uiSurfaces[0], accepted);
  assert.equal(useApp.getState().running.c.a2uiSurfaces[1], other);
  assert.equal(useApp.getState().running.other.a2uiSurfaces[0], surface);
  const old = { ...surface, createdAt: 1 };
  useApp.setState({ chats: { c: { messages: [{ a2uiSurfaces: [old] }, { a2uiSurfaces: [accepted] }] } } });
  await chatA2uiPatchData("c", { surfaceId: "live", path: "/choice", value: "dismissed" });
  assert.deepEqual(useApp.getState().running.c.a2uiSurfaces[0], kept);
  assert.deepEqual(useApp.getState().chats.c.messages[1].a2uiSurfaces[0], kept);
  assert.equal(useApp.getState().chats.c.messages[0].a2uiSurfaces[0], old);
  const current = useApp.getState();
  await chatA2uiAction("c", action);
  assert.equal(useApp.getState(), current);
});

test("a paired plan edit goes only to the chat's computer and a late reply cannot follow a switch", async t => {
  const { boot, chatPlanAction, setUnifiedHosts } = load("../src/state/link");
  const { useApp } = load("../src/state/store");
  const { scopeId } = load("../src/state/unified");
  await boot();
  const saved = useApp.getState();
  t.after(() => { cardReply = undefined; setUnifiedHosts(true); useApp.setState(saved); });
  clients.get("h2")!.onState("online");
  useApp.setState({ synced: true, pendingBaselines: [] });
  const calls: string[] = [];
  cardReply = (_, server) => { calls.push(server); return { route: "plan", surface: { surfaceId: "plan_test" } }; };
  const save = (host: string) => chatPlanAction(host, scopeId("h2", "c"), { name: "plan_save", sourceComponentId: "save", surfaceId: "plan_test" });
  await assert.rejects(save("h1"), /Reconnect/);
  await save("h2");
  const pending = save("h2");
  setUnifiedHosts(false);
  await assert.rejects(pending, /changed/);
  assert.deepEqual(calls, ["h2", "h2"]);
});

test("unified text ticks pace like one computer; a message, approval or run status commits at once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const { boot } = load("../src/state/link");
  const { useApp } = load("../src/state/store");
  await boot();
  assert.deepEqual([...clients.keys()].sort(), ["h1", "h2"], "both computers are followed");
  const h1 = clients.get("h1")!;
  const h2 = clients.get("h2")!;
  const chats = [{ id: "c1", bot: "b1", title: "One", time: 1 }];
  for (const host of [h1, h2]) {
    host.onState("online");
    host.onParts({ bots: [], chats: host === h1 ? chats : [], runs: [], live: {} });
  }
  t.mock.timers.tick(2000);

  let commits = 0;
  const stop = useApp.subscribe(() => commits++);
  // Two incoming updates per paint interval should still yield one paint.
  for (let i = 1; i <= 30; i++) {
    h1.onParts({ "text:c1": { stream: "w".repeat(i), thinking: "" } });
    t.mock.timers.tick(50);
  }
  t.mock.timers.tick(1000);
  if (process.env.PACING_COUNT) console.log("unified store commits:", commits);
  assert.ok(commits >= 14 && commits <= 16, `30 text ticks over 1.5 seconds made ${commits} store commits`);
  assert.equal(useApp.getState().texts.c1?.stream, "w".repeat(30), "the newest words reach the store");

  // A new message commits at once, with the words held before it.
  h1.onParts({ "text:c1": { stream: "w".repeat(31), thinking: "" } });
  commits = 0;
  h1.onParts({ "chat:c1": { id: "c1", from: 0, total: 1, messages: [{ id: "m1", role: "assistant", text: "done" }], runs: [] }, "text:c1": null });
  assert.equal(commits, 1, "a new message commits without waiting");
  assert.equal(useApp.getState().texts.c1, undefined);

  // An approval from the other computer: its live list changes, so the merged lists are pushed at once.
  commits = 0;
  h2.onParts({ live: { streams: {}, intents: {}, thinking: {}, speakers: {}, queued: {}, requests: [{ id: "r1", chat: "c9", time: 5 }], active: [] } });
  assert.ok(commits >= 1, "an approval commits without waiting");
  assert.equal(useApp.getState().parts.live?.requests?.length, 1);

  // A run's status change commits at once.
  h1.onParts({ runs: [{ id: "run1", status: "running", time: 2 }] });
  assert.equal(useApp.getState().parts.runs?.[0]?.status, "running", "a new run commits without waiting");
  h1.onParts({ runs: [{ id: "run1", status: "done", time: 2 }] });
  assert.equal(useApp.getState().parts.runs?.[0]?.status, "done", "a run status change commits without waiting");

  // A computer going offline still updates the merged view, and the same state twice does nothing.
  commits = 0;
  h2.onState("offline");
  assert.equal(useApp.getState().unifiedHosts.find((host: { id: string }) => host.id === "h2")?.state, "offline");
  const afterOffline = commits;
  h2.onState("offline");
  assert.equal(commits, afterOffline, "an unchanged link state rebuilds nothing");
  stop();
});

test("All computers reads only owner reports and a named member gets no usage call", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const { boot, loadUnifiedUsage } = load("../src/state/link");
  await boot();
  for (const [id, host] of clients) {
    host.onState("online");
    host.onParts({ meta: { name: id, capabilities: ["usage-cost-v2"], you: { kind: id === "h1" ? "owner" : "member" } } });
  }
  const result = await loadUnifiedUsage(7, undefined, "all");
  assert.deepEqual(usageReads, ["h1"]);
  assert.equal(result.report.totals.turns, 1);
  await assert.rejects(loadUnifiedUsage(7, undefined, "h2"));
  assert.deepEqual(usageReads, ["h1"]);
});

test("Wallet calls require the selected computer's own capability before sending profile data", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const { boot, api, callHost } = load("../src/state/link");
  await boot();
  const profile = { revision: 0, contact: { name: "Example", email: "", phone: "" }, addresses: [], defaultAddressId: null };
  clients.get("h1")!.onParts({ meta: { serverId: "h1", capabilities: ["wallet-profile-v1"] } });
  Object.assign(prefs, { settingsHost: "h2" });
  t.after(() => { prefs.settingsHost = null; });
  for (const capabilities of [undefined, ["payments-v1"]]) {
    clients.get("h2")!.onParts({ meta: { serverId: "h2", capabilities } });
    const update = { code: "remote", message: /Update.*Wallet/ };
    await assert.rejects(api.walletProfile(), update);
    await assert.rejects(api.walletSaveProfile(profile), update);
    await assert.rejects(callHost("h2", "walletSaveProfile", profile), update);
  }
});

test("late route and address callbacks cannot update a replacement pool", async () => {
  const { boot, setUnifiedHosts, hostView } = load("../src/state/link");
  const { useApp } = load("../src/state/store");
  await boot();
  const retired = clients.get("h1")!;
  setUnifiedHosts(false);
  setUnifiedHosts(true);
  const current = clients.get("h1")!;
  assert.notEqual(retired, current);
  current.onRoute("direct");
  current.onHosts(["new"]);
  retired.onState("offline");
  retired.onRoute("relay");
  retired.onHosts(["old"]);
  assert.equal(useApp.getState().route, "direct");
  assert.deepEqual(useApp.getState().pairing.hosts, ["new"]);
  assert.equal(hostView("h1").link, "connecting");
});

test("an unknown launch state and a foreground transition during preferences each start one follow", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const duringLoad of [false, true]) {
    const events: string[] = [];
    app.currentState = duringLoad ? "background" : null;
    prefs.unifiedHosts = false;
    standIn("../src/state/prefs", { usePrefs: { getState: () => prefs }, loadPrefs: async () => {
      if (duringLoad) app.currentState = "active";
    } });
    standIn("../src/link/client", { LinkClient: class {
      start({ resting }: { resting: boolean }) { events.push(resting ? "park" : "follow"); }
      watch() {}
      watchReasoning() {}
      rest() { events.push("rest"); }
      wake() { events.push("wake"); }
    } });
    delete load.cache[load.resolve("../src/state/link")];
    const { boot } = load("../src/state/link");
    await boot();
    change(app.currentState = "active");
    change(app.currentState = "background");
    t.mock.timers.tick(3100);
    change(app.currentState = "inactive");
    change(app.currentState = "active");
    assert.deepEqual(events, duringLoad ? ["follow", "rest", "wake"] : ["park", "wake", "rest", "wake"]);
  }
});
