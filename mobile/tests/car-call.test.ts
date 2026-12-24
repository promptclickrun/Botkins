// The car's call against the app's own state: which bots it offers, which thread it talks in, one
// voice at a time, and what crosses to the car's screen (src/features/car/index.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { create } from "zustand";
import * as home from "../src/features/home/homeBot";
import { phoneModule } from "./render-phone";

const HOST = "h1";
const bot = (id: string, name: string, extra = {}) => ({ id, name, look: { head: "a", palette: "b" }, ...extra });
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((resolve) => setImmediate(resolve)); };

function world({ reachable = true, provider = "openai" as string | null, kept = undefined as { id: string; name: string } | undefined, chats = [] as object[], main = true } = {}) {
  const log: string[] = [];
  const shown: Record<string, any>[] = [];
  let emit: (event: object) => void = () => {};
  const controllers: { options: any; ended: number; tell: (state: object) => void; current: { muted: boolean } }[] = [];
  const parts = { bots: [bot("gordie", "Gordie"), bot("alfie", "Alfie"), bot("ghost", "Ghost", { hidden: true })], chats, meta: { serverId: HOST, capabilities: main ? ["main-chat-v1", "voice-v1"] : ["voice-v1"] }, voice: {}, settings: { carouselOrder: ["gordie", "alfie"] } };
  const useApp = create<any>(() => ({ pairing: { serverId: HOST, name: "Studio" }, link: "online", synced: true, unified: false, unifiedHosts: [], parts }));
  const useLiveCall = create<any>(() => ({ call: null }));
  const useCarCall = create<any>(() => ({ on: false }));
  const useTalk = create<any>(() => ({ phase: "off" }));
  const usePrefs = create<any>(() => ({ carListens: true, carouselOrders: {} }));
  class LiveSessionController {
    current = { muted: false };
    private listener: (state: object) => void = () => {};
    private record;
    constructor(options: any) {
      log.push(`talk ${options.botId} in ${options.chatId}`);
      controllers.push(this.record = { options, ended: 0, tell: (state) => this.listener({ muted: this.current.muted, working: false, problem: null, botSound: false, ...state }), current: this.current });
    }
    subscribe(listener: (state: object) => void) { this.listener = listener; return () => { this.listener = () => {}; }; }
    toggleMute() { this.current.muted = !this.current.muted; log.push(`mute ${this.current.muted}`); }
    async start() { log.push("start"); }
    end() { this.record.ended++; log.push("end"); }
  }
  const car = phoneModule("../src/features/car/index", {
    "../../../modules/botkins-car": { Car: { show: (json: string) => shown.push(JSON.parse(json)), releaseAudio: () => log.push("release"), addListener: (_: string, fn: typeof emit) => { emit = fn; } } },
    "../../../modules/botkins-audio": { callRoutes: null },
    "@/features/bots/primary": { keptPrimary: () => kept },
    "@/features/home/homeBot": home,
    "@/features/home/useCarousel": { carouselScope: () => "x", carouselBots: ({ bots }: { bots: { hidden?: boolean }[] }) => bots.filter((one) => !one.hidden) },
    "@/features/home/useWorkAccess": { workViewers: () => ({ access: () => ({ live: true }) }) },
    "@/features/voice/callSound": { canTalkInCall: () => false },
    "@/features/voice/chatAccess": {},
    "@/state/aiChoice": {},
    "./microphone": {},
    "@/features/voice/live/session": { LiveSessionController, phoneLiveKit: () => ({}), selectedLiveProvider: () => provider, voiceQuiet: async () => { log.push("quiet"); } },
    "@/features/voice/liveCall": { useLiveCall, useCarCall, endLiveCall: () => { log.push("end phone call"); useLiveCall.setState({ call: null }); } },
    "@/features/voice/native": { audioModule: () => null },
    "@/features/voice/state": { isVoiceHostActive: () => reachable, voiceCapability: () => true, voicePartsFor: () => useApp.getState().parts, voiceSupported: () => true },
    "@/features/voice/talk": { useTalk, endTalk: () => log.push("end talk") },
    "@/features/voice/workingSound": { liveWorkingSound: { start: () => log.push("chime"), stop: async () => {}, onSound: () => () => {} }, phoneWorkingLevel: () => "normal" },
    "@/features/watch/voice": { endWatchVoice: () => log.push("end watch") },
    "@/state/faceFiles": { loadFaces: () => {} },
    "@/state/ledger": { trackResource: () => ({ release: () => log.push("ledger") }) },
    "@/state/link": { api: { mainChat: async (id: string) => `new-main-${id}` }, boot: async () => {}, holdBackgroundLink: () => { log.push("hold"); return () => log.push("let go"); }, isSavedStorageLocked: () => false, startBotThread: async (id: string) => `new-${id}`, syncForPush: async () => reachable },
    "@/state/prefs": { usePrefs },
    "@/state/store": { useApp },
    "@/state/team": { can: () => true },
    "@/state/unified": { hostOfId: () => HOST },
    "./look": { carLook: () => ({ layers: [], eyes: {}, day: "#ffffff", night: "#000000" }) },
    "./model": require("../src/features/car/model"),
    "./session": require("../src/features/car/session"),
  });
  car.listenForCar();
  return { car, log, shown, controllers, useApp, useLiveCall, useCarCall, send: async (event: object) => { emit(event); await settle(); } };
}

test("opening the car's app talks in the main bot's own thread, hands-free, after every other voice ended", async () => {
  const w = world({ chats: [{ id: "main-gordie", botId: "gordie", main: true, time: 1 }, { id: "newer", botId: "gordie", time: 9 }] });
  await w.send({ type: "opened", on: false });
  assert.deepEqual(w.log.filter((line) => !/hold|let go|ledger/.test(line)), ["end talk", "end phone call", "end watch", "quiet", "talk gordie in main-gordie", "start"]);
  assert.equal(w.controllers[0]!.options.place, "car");
  assert.equal(w.useCarCall.getState().on, true);
  w.controllers[0]!.tell({ status: "thinking" });
  assert.equal(w.shown.at(-1)!.state, "working");
  assert.ok(w.log.includes("chime"), "a long wait has its sound");
  await w.send({ type: "end" });
  assert.equal(w.controllers[0]!.ended, 1);
  assert.equal(w.useCarCall.getState().on, false);
  assert.equal(w.log.filter((line) => line === "ledger").length, 1);
  assert.ok(w.log.includes("release"));
  assert.equal(w.shown.at(-1)!.kind, "team");
});

test("a bot without a thread gets its Main chat", async () => {
  const w = world();
  await w.send({ type: "opened", on: true });
  assert.equal(w.controllers.length, 0, "CarPlay brought it back, nobody opened it");
  await w.send({ type: "tap", id: "alfie" });
  assert.ok(w.log.includes("talk alfie in new-main-alfie"));
});

test("a computer that can't be reached ends in an alert, with no microphone opened", async () => {
  const w = world({ reachable: false });
  // The wait for the computer is 15 seconds; the clock jumps past it.
  const real = Date.now;
  let ahead = 0;
  Date.now = () => real() + (ahead += 4_000);
  try { await w.send({ type: "opened", on: false }); await new Promise((resolve) => setTimeout(resolve, 900)); } finally { Date.now = real; }
  assert.equal(w.controllers.length, 0);
  assert.equal(w.shown.at(-1)!.kind, "team");
  assert.equal(w.shown.at(-1)!.alert, "Your computer can't be reached.");
});

test("a call that starts on the phone takes the voice, and the car lets the phone keep the sound", async () => {
  const w = world();
  await w.send({ type: "opened", on: false });
  w.useLiveCall.setState({ call: { id: 1, chatId: "c", botId: "gordie" } });
  assert.equal(w.controllers[0]!.ended, 1);
  assert.equal(w.log.includes("release"), false);
  assert.ok(w.useLiveCall.getState().call, "the car's ending leaves the phone's call alone");
});

test("access that is taken away during a talk ends it", async () => {
  const w = world();
  await w.send({ type: "opened", on: false });
  w.controllers[0]!.tell({ status: "ended", problem: "The computer is no longer connected." });
  assert.equal(w.controllers[0]!.ended, 1);
  assert.equal(w.shown.at(-1)!.alert, "Your computer can't be reached.");
  w.useApp.setState({ link: "revoked", synced: false });
  await settle();
  assert.equal(w.shown.at(-1)!.kind, "empty");
  assert.equal(w.shown.at(-1)!.title, "This iPhone was removed");
});

test("the main bot is the person's own, never the next one when it is gone", async () => {
  assert.equal(world({ kept: { id: "alfie", name: "Alfie" } }).car.team().main.id, "alfie");
  assert.equal(world({ kept: { id: "gone", name: "Gone" } }).car.team().main, undefined);
  assert.deepEqual(world({ provider: null }).car.team(), { bots: [], empty: "voice" });
});

test("nothing from a chat crosses to the car's screen", async () => {
  const w = world({ chats: [{ id: "main-gordie", botId: "gordie", main: true, time: 1, title: "SECRET title", preview: "SECRET preview" }] });
  await w.send({ type: "opened", on: false });
  w.controllers[0]!.tell({ status: "speaking", caption: "SECRET words", heard: "SECRET words" });
  await w.send({ type: "end" });
  assert.doesNotMatch(JSON.stringify(w.shown), /SECRET/);
  assert.doesNotMatch(JSON.stringify(w.shown), /Ghost/, "a hidden bot stays hidden");
});
