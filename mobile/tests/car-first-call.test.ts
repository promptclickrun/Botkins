// The first call after the car started the app: the real link, pool and voice targets against two real link
// hosts behind slow lines. Only the car's screen, the sound and the network are stand-ins.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { create } from "zustand";
import { LinkHost } from "../link-host/index.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { CAR_REASONS, EMPTY_WORDS } from "../src/features/car/model";
import { phoneCallProblem } from "../src/features/voice/phase";
import { type FetchLike, pair } from "../src/link/client";
import { phoneModule } from "./render-phone";

const load = createRequire(__filename);
function standIn(path: string, exports: unknown) {
  const id = load.resolve(path);
  const replacement = new Module(id);
  replacement.exports = exports;
  replacement.loaded = true;
  load.cache[id] = replacement;
}

/** `wait`: how long each request takes. `rate`: bytes a second of an answer. `fails`, `hangs`: for so long, nothing gets through. */
type Line = { wait: number; rate: number; fails?: number; hangs?: number };
const FAST: Line = { wait: 20, rate: Infinity };
/** What CarSession shows first, before and after the main bot is known. */
const CONNECTING = "connecting";

async function world(t: TestContext, { count = 2, main = count - 1 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-car-"));
  const lives: string[] = [];
  /** How many times the line breaks for a moment as the computer answers a call's first request. */
  const drops = { left: 0, until: 0 };
  let since = 0;
  const computers = await Promise.all(["one", "two"].slice(0, count).map(async (name) => {
    const host = new LinkHost({ backend: new MockBackend(), relay: false, port: 0, dir: join(dir, name) });
    (host as any).voice.live = async () => { lives.push(name); if (drops.left > 0) { drops.left--; drops.until = Date.now() + 100; } return { id: "live-" + name, kind: "webrtc", sdp: "v=0" }; };
    await host.setEnabled(true);
    const address = name + ".test:47610";
    host.hosts = () => [address];
    const pairing = await pair(fetch, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "Phone", platform: "ios" });
    return { host, address, pairing: { ...pairing, hosts: [address] }, id: pairing.serverId, line: FAST };
  }));
  const transport: FetchLike = async (url, init) => {
    const { host, line } = computers.find((one) => one.address === new URL(url).host)!;
    const signal = init?.signal;
    const lost = () => Object.assign(new Error("The request was cancelled"), { name: "AbortError" });
    const pass = (ms: number) => new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(lost());
      const timer = ms === Infinity ? undefined : setTimeout(resolve, ms);
      signal?.addEventListener("abort", () => { clearTimeout(timer); reject(lost()); }, { once: true });
    });
    const now = Date.now() - since;
    if (now < (line.fails ?? 0)) { await pass(30); throw new TypeError("Network request failed"); }
    await pass(now < (line.hangs ?? 0) ? Infinity : line.wait);
    const gone = new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
    const answer = await host.serve({ route: url.split("/").at(-1), session: init?.headers?.["x-botkins-session"], body: Buffer.from(init?.body ?? ""), gone });
    if (Date.now() < drops.until) throw new TypeError("Network request failed");
    await pass(answer.body.length / line.rate * 1000);
    return new Response(new Uint8Array(answer.body), { status: answer.status });
  };

  let change: (state: string) => void = () => {};
  const app = { currentState: "active", addEventListener(_: string, listener: typeof change) { change = listener; } };
  let cache: unknown = null;
  const prefs = create<any>(() => ({ unifiedHosts: true, excludedUnifiedHosts: [], settingsHost: null, primaryHost: computers[0]!.id, primaries: {}, carListens: true, carouselOrders: {} }));
  standIn("react-native", { AppState: app, Platform: { OS: "ios" } });
  standIn("expo-network", { addNetworkStateListener() {}, getNetworkStateAsync: async () => ({ type: "CELLULAR" }) });
  standIn("expo-device", {});
  standIn("expo-crypto", { getRandomBytes: randomBytes });
  standIn("expo/fetch", { fetch: transport });
  standIn("../modules/botkins-cipher", { nativeCipher: null });
  standIn("../src/state/nearby", { findNearby: async () => null });
  standIn("../src/state/presence", {});
  standIn("../src/state/bootCache", { readBootCache: () => structuredClone(cache), writeBootCache: async (next: unknown) => { cache = structuredClone(next); return true; }, forgetBootCache() {} });
  standIn("../src/state/prefs", { usePrefs: prefs, loadPrefs: async () => {}, setPrefs: (patch: object) => prefs.setState(patch), usePrefsReady: () => true });
  standIn("../src/state/chatPrefs", { useChatPrefs: { subscribe() {}, getState: () => ({ textStreaming: false }) }, textMode: () => "whole" });
  const vault = { locked: false };
  standIn("../src/state/keep", { keep: async () => {}, readKept: async (key: string) => {
    if (vault.locked) throw new Error("Device locked");
    return key === "botkins.computers.v1" ? JSON.stringify({ current: computers[0]!.id, ids: computers.map((one) => one.id) }) : JSON.stringify(computers.find((one) => key.endsWith(one.id))?.pairing);
  } });
  for (const name of ["push", "widgets", "shareSync", "device", "watch"]) standIn("../src/state/" + name, { startPush() {}, startWidgets() {}, startShareSync() {}, startDeviceAnswers() {}, startWatchCompanion() {} });
  standIn("../src/state/aiPermit", { permitAI: () => undefined, requireAI: async () => {} });
  standIn("../src/device/geofences", { bootGeofences: async () => {} });

  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  const flush = async () => { for (let i = 0; i < 4; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };
  const advance = async (ms = 0) => {
    await flush();
    for (let left = ms; left > 0; left -= 50) { t.mock.timers.tick(Math.min(50, left)); await flush(); }
  };

  /** The app as a new process: nothing in memory, only what the phone saved. */
  function launch(state = "active") {
    app.currentState = state;
    for (const path of ["../src/state/link", "../src/state/store", "../src/state/team"]) delete load.cache[load.resolve(path)];
    const link = load("../src/state/link") as typeof import("../src/state/link");
    const store = load("../src/state/store") as typeof import("../src/state/store");
    return { link, store, useApp: store.useApp };
  }
  t.after(async () => {
    app.currentState = "background";
    change("background");
    await advance(3_100);
    await Promise.all(computers.map((one) => one.host.stop()));
    rmSync(dir, { recursive: true, force: true });
  });

  /** An earlier run at home: every computer answered, the main bot is chosen and the boot cache written. */
  async function before() {
    const { link, useApp } = launch();
    await link.boot();
    await advance(1_000);
    assert.equal(useApp.getState().link, "online");
    const wanted = computers[main]!.id;
    const bot = useApp.getState().parts.bots!.find((one) => (one.hostId ?? computers[0]!.id) === wanted)!;
    phonePrimary({ link, useApp }).savePrimary(bot);
    await link.flushBootCache();
    change(app.currentState = "background");
    await advance(3_100);
  }
  /** From now on the computers are behind these lines. */
  const lines = (...next: Line[]) => { since = Date.now(); next.forEach((line, i) => { computers[i]!.line = line; }); };
  const phonePrimary = ({ link, useApp }: Pick<ReturnType<typeof launch>, "link" | "useApp">) => phoneModule("../src/features/bots/primary", {
    "@/state/hooks": {}, "@/state/link": link, "@/state/prefs": load("../src/state/prefs"), "@/state/store": { useApp },
  });

  function car(state = "active") {
    const { link, store, useApp } = launch(state);
    const shown: { kind: string; state?: string; alert?: string; title?: string }[] = [];
    let emit: (event: object) => void = () => {};
    const voice = phoneModule("../src/features/voice/state", { "@/state/link": link, "@/state/store": store });
    /** The real controller's steps that need the computer (voice/live/session.ts `start`). */
    class LiveSessionController {
      current = { muted: false };
      private tell: (state: object) => void = () => {};
      constructor(private options: any) {}
      subscribe(listener: (state: object) => void) { this.tell = listener; return () => { this.tell = () => {}; }; }
      toggleMute() {}
      end() {}
      async start() {
        const { computer, chatId, botId, provider } = this.options;
        if (!voice.isVoiceHostActive(computer)) return this.tell({ status: "ended", problem: "That computer is not connected." });
        try {
          await link.callHost(computer, "link.voice.live", { chatId: raw(chatId), botId: raw(botId), provider, sdp: "v=0" });
          this.tell({ status: "listening", muted: false, working: false, problem: null, botSound: false });
        } catch (error) { this.tell({ status: "ended", problem: phoneCallProblem(error) }); }
      }
    }
    const raw = (load("../src/state/unified") as typeof import("../src/state/unified")).unscopeId;
    const idle = () => create<any>(() => ({}));
    const module = phoneModule("../src/features/car/index", {
      "../../../modules/botkins-car": { Car: { show: (json: string) => shown.push({ ...JSON.parse(json) }), releaseAudio() {}, addListener: (_: string, fn: typeof emit) => { emit = fn; } } },
      "../../../modules/botkins-audio": { callRoutes: null },
      "@/features/bots/primary": phonePrimary({ link, useApp }),
      "@/features/home/homeBot": load("../src/features/home/homeBot"),
      "@/features/home/useCarousel": phoneModule("../src/features/home/useCarousel", { "@/state/link": link, "@/state/store": store, "@/state/prefs": load("../src/state/prefs"), "./useHomeBotWait": {} }),
      "@/features/home/useWorkAccess": phoneModule("../src/features/home/useWorkAccess", { "@/state/link": link, "@/state/store": store }),
      "@/features/voice/callSound": { canTalkInCall: () => false }, "@/features/voice/chatAccess": {},
      "@/features/voice/live/session": { LiveSessionController, phoneLiveKit: () => ({}), selectedLiveProvider: () => "openai", voiceQuiet: async () => {} },
      "@/features/voice/liveCall": { useLiveCall: idle(), useCarCall: idle(), endLiveCall() {} },
      "@/features/voice/native": { audioModule: () => null }, "@/features/voice/state": voice,
      "@/features/voice/talk": { useTalk: idle(), endTalk() {} },
      "@/features/voice/workingSound": { liveWorkingSound: { start() {}, stop: async () => {}, onSound: () => () => {} }, phoneWorkingLevel: () => "off" },
      "@/features/watch/voice": { endWatchVoice() {} }, "@/state/aiChoice": {}, "@/state/faceFiles": { loadFaces() {} },
      "@/state/ledger": { trackResource: () => ({ release() {} }) }, "@/state/link": link, "@/state/prefs": load("../src/state/prefs"), "@/state/store": store,
      "./look": { carLook: () => ({}) }, "./microphone": {}, "./model": load("../src/features/car/model"), "./session": load("../src/features/car/session"),
    });
    module.listenForCar();
    const last = () => shown.at(-1)!;
    return {
      link, shown, last,
      send: (event: object) => emit(event),
      /** Until the car shows something else than "Connecting", or `ms` passed. Answers with the time since the lines were set. */
      async settled(ms = 60_000) {
        for (let left = ms; left > 0 && (!shown.length || last().state === CONNECTING || last().title === "Connecting"); left -= 50) await advance(50);
        return Date.now() - since;
      },
    };
  }
  await before();
  return { lines, lives, drops, vault, car, advance, become: (state: string) => change(app.currentState = state) };
}

const opened = { type: "opened", on: false };
/** The first open went straight to the talk: "Connecting", then listening, and nothing in between. */
function quiet(car: { shown: { kind: string; state?: string }[] }) {
  assert.deepEqual([...new Set(car.shown.map((screen) => screen.state ?? screen.kind))], [CONNECTING, "listening"]);
}

for (const [name, lines, state] of [
  ["one computer", [FAST], "active"],
  ["one computer, a slow line", [{ wait: 1_500, rate: 20_000 }], "active"],
  ["one computer, no connection for the first 16 seconds", [{ ...FAST, fails: 16_000 }], "active"],
  ["two computers, a slow line to the main bot's", [FAST, { wait: 1_500, rate: 20_000 }], "active"],
  ["two computers, the main bot's can't be reached for 3 seconds", [FAST, { ...FAST, fails: 3_000 }], "active"],
  ["two computers, the main bot's says nothing for 5 seconds", [FAST, { ...FAST, hangs: 5_000 }], "active"],
  ["two computers, both slow, the main bot's most", [{ wait: 800, rate: 100_000 }, { wait: 600, rate: 6_000 }], "active"],
  ["two computers, the iPhone locked", [FAST, { ...FAST, fails: 3_000 }], "background"],
] as const) test("a cold start in the car, " + name + ": the first call waits for its computer and starts", async (t) => {
  const w = await world(t, { count: lines.length });
  w.lines(...lines);
  const car = w.car(state);
  car.send(opened);
  const took = await car.settled();
  quiet(car);
  assert.deepEqual(w.lives, [lines.length > 1 ? "two" : "one"]);
  assert.ok(took < 20_000, String(took));
});

for (const count of [1, 2]) test(`an app that slept, ${count} computer(s): a path that died is replaced before the call`, async (t) => {
  const w = await world(t, { count });
  const car = w.car();
  await car.link.boot();
  await w.advance(1_000);
  w.become("background");
  await w.advance(60_000);
  w.lines(...(count > 1 ? [FAST] : []), { ...FAST, hangs: 3_000 });
  w.become("active");
  car.send(opened);
  await car.settled();
  quiet(car);
  assert.deepEqual(w.lives, [count > 1 ? "two" : "one"]);
});

for (const count of [1, 2]) test(`a computer that is off is said after 20 seconds, ${count === 1 ? "alone" : "also while another one answers"}`, async (t) => {
  const w = await world(t, { count });
  w.lines(...(count > 1 ? [FAST] : []), { ...FAST, hangs: Infinity });
  const car = w.car();
  car.send(opened);
  await car.settled(19_000);
  assert.equal(car.last().state, CONNECTING);
  assert.equal(await car.settled(), 20_000);
  assert.equal(car.last().kind, "team");
  assert.equal(car.last().alert, CAR_REASONS.offline);
  assert.deepEqual(w.lives, []);
});

test("a line that drops as the call starts is tried again once, quietly; a second time it is said", async (t) => {
  const w = await world(t);
  const car = w.car();
  w.drops.left = 1;
  car.send(opened);
  await car.settled();
  quiet(car);
  assert.deepEqual(w.lives, ["two", "two"]);
  car.send({ type: "end" });
  w.drops.left = 5;
  car.send(opened);
  await w.advance(50);
  await car.settled();
  assert.equal(car.last().alert, CAR_REASONS.offline);
  assert.equal(w.lives.length, 4);
});

test("End while it still connects: no call starts when the computer comes back", async (t) => {
  const w = await world(t);
  w.lines(FAST, { ...FAST, fails: 3_000 });
  const car = w.car();
  car.send(opened);
  await w.advance(1_000);
  car.send({ type: "end" });
  await w.advance(10_000);
  assert.equal(car.last().kind, "team");
  assert.equal(car.last().alert, undefined);
  assert.deepEqual(w.lives, []);
});

test("an iPhone that wasn't unlocked since it restarted says so, and starts nothing", async (t) => {
  const w = await world(t);
  w.vault.locked = true;
  const car = w.car("background");
  car.send(opened);
  await car.settled();
  assert.equal(car.last().title, EMPTY_WORDS.locked.title);
  assert.deepEqual(w.lives, []);
});
