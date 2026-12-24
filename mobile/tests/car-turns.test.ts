// The car without a live voice: a talk by turns (src/features/car, voice/talk.ts, voice/callSound.ts), run
// whole against a hand-made engine, recognizer and computer. What the engine is told is kept in order.
import assert from "node:assert/strict";
import { test } from "node:test";
import { create } from "zustand";
import * as home from "../src/features/home/homeBot";
import { CAR_REASONS } from "../src/features/car/model";
import { phoneModule } from "./render-phone";

const HOST = "h1";
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what: string, done: () => unknown, ms = 3_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(5)) if (done()) return;
  assert.fail("waited for " + what);
}

type Access = { granted: boolean; canAskAgain: boolean };
const GRANTED: Access = { granted: true, canAskAgain: true };

function world({ stt = "device", tts = "local", access = GRANTED, phoneHere = false, demo = false, ai = true, hear = true } = {}) {
  const log: string[] = [];
  const shown: Record<string, any>[] = [];
  const alerts: string[] = [];
  const sent: string[] = [];
  const calls: { method: string; args: any[] }[] = [];
  const granted = { now: access };
  let emit: (event: object) => void = () => {};

  // ---- The engine
  const listeners = new Map<string, Set<(event: any) => void>>();
  const tell = (name: string, event: object) => { for (const fn of [...(listeners.get(name) ?? [])]) fn(event); };
  const engine = { open: false, muted: false, taken: false, turn: 0, playing: null as ((whole: boolean) => void) | null };
  const ear = () => assert.equal(engine.playing, null, "the microphone is shut while the bot speaks");
  const duplex = {
    addListener(name: string, fn: (event: any) => void) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name)!.add(fn);
      return { remove: () => void listeners.get(name)!.delete(fn) };
    },
    async start(options: object) { log.push("open " + JSON.stringify(options)); engine.open = true; },
    async stop() { log.push("close"); engine.open = false; engine.playing?.(false); },
    setMuted(on: boolean) { if (!on && engine.open) ear(); engine.muted = on; },
    flush() { engine.playing?.(false); },
    ...(hear && {
      hear({ turn, onDevice }: { turn: number; onDevice: boolean }) { ear(); engine.turn = turn; log.push(onDevice ? "hear" : "hear through Apple"); },
      hearStop() { const turn = engine.turn; engine.turn = 0; queueMicrotask(() => tell("heardAll", { turn })); },
      hearCancel() { engine.turn = 0; },
      playFile(uri: string) {
        assert.equal(engine.turn, 0, "nothing is heard while the bot speaks");
        if (engine.taken) return Promise.resolve(false);
        log.push("play " + uri.split("/").at(-1)!.replace(/-.*-/, "-"));
        return new Promise<boolean>((resolve) => { engine.playing = (whole) => { engine.playing = null; resolve(whole); }; });
      },
    }),
  };

  // ---- The computer
  const parts = {
    bots: [{ id: "pip", name: "Pip", look: { head: "a", palette: "b" } }], chats: [{ id: "main", botId: "pip", main: true, time: 1 }],
    meta: { serverId: HOST, capabilities: ["main-chat-v1", "voice-v1"] }, settings: { carouselOrder: ["pip"] } as Record<string, unknown>, live: {},
    voice: { stt: { provider: stt }, tts: { provider: tts }, live: { provider: null } },
  };
  const useApp = create<any>(() => ({ pairing: { serverId: HOST, name: "Studio" }, link: "online", synced: true, unified: false, unifiedHosts: [], hostedDemo: demo, parts }));
  const chat = { runs: [] as any[], messages: [] as any[], asks: [] as any[] };
  const followers = new Set<() => void>();
  const change = (fn: () => void) => { fn(); for (const follower of [...followers]) follower(); };
  const access_ = {
    name: "Pip",
    read: () => { const run = chat.runs.find((one) => one.status === "Working"); return { busy: !!run, run, from: 0, queued: [], ...chat }; },
    async send(text: string) {
      sent.push(text);
      const id = "r" + sent.length;
      change(() => { chat.runs.unshift({ id, status: "Working", time: sent.length }); chat.messages.push({ role: "user", text, runId: id }); });
      return { delivery: "steer" };
    },
    stop: async () => {}, mine: () => true, tag: () => ({}),
    follow: (fn: () => void) => { followers.add(fn); return () => void followers.delete(fn); },
  };
  const link = {
    holdBackgroundLink: () => () => {}, api: {}, boot: async () => {}, isSavedStorageLocked: () => false, startBotThread: async () => "new", syncForPush: async () => true,
    callHost: async (_host: string, method: string, ...args: any[]) => {
      calls.push({ method, args });
      if (method === "link.voice.speak") return { audio: "UklGRg==", format: "wav" };
      if (method === "link.voice.transcribe") return { text: "Water the beds" };
    },
  };
  const store = { useApp, showToast: (text: string) => log.push("toast " + text) };
  const never = (what: string) => () => assert.fail(what + " changes the car's sound");
  const permissions = {
    getPermissionsAsync: async () => granted.now, requestPermissionsAsync: async () => { log.push("ask"); granted.now = GRANTED; return GRANTED; },
  };
  let speech: { onDone(): void; onStopped(): void } | null = null;
  const native = {
    duplexAudio: () => duplex,
    canRecognize: () => true, canRecord: () => true,
    recognitionModule: () => ({ ExpoSpeechRecognitionModule: { ...permissions, start: never("the phone's recognizer") } }),
    audioModule: () => ({ getRecordingPermissionsAsync: permissions.getPermissionsAsync, requestRecordingPermissionsAsync: permissions.requestPermissionsAsync, setAudioModeAsync: never("expo-audio's session"), createAudioPlayer: never("expo-audio's player") }),
    speechModule: () => ({ speak: (text: string, options: typeof speech) => { log.push("say " + text); speech = options; }, stop: async () => {} }),
    fileSystemModule: () => ({ Paths: { cache: "file:///tmp" }, File: class { uri: string; exists = true; constructor(dir: string, name: string) { this.uri = dir + "/" + name; } create() {} async write() {} delete() { this.exists = false; } } }),
  };
  const useCarCall = create<any>(() => ({ on: false }));
  const useLiveCall = create<any>(() => ({ call: null }));
  const usePrefs = create<any>(() => ({ carListens: true, carouselOrders: {} }));
  const working = { start: () => {}, stop: async () => {}, onSound: () => () => {} };
  const workingSound = { liveWorkingSound: working, talkWorkingSound: working, phoneWorkingLevel: () => "off" };
  const phoneEngine = { hostInfo: () => ({ id: HOST, name: "Studio" }), planFor: () => ({ where: "host" }), phoneInstalled: () => false };
  const withdrawals = new Set<() => void>();

  const state = phoneModule("../src/features/voice/state", { "@/state/link": { hostView: () => ({ link: "online", parts }) }, "@/state/store": store });
  const ttsModule = phoneModule("../src/features/voice/tts", { "@/state/link": link, "@/state/store": store, "./native": native, "./prefs": { usePhoneVoice: create(() => ({ speed: 1 })) }, "./state": state, "./phone/engine": phoneEngine });
  const dictation = phoneModule("../src/features/voice/dictation", { "react-native": { Platform: { OS: "ios" } }, "@/state/link": link, "@/state/store": store, "./native": native, "./tts": ttsModule, "./state": state, "./phone/engine": phoneEngine });
  const chats = { chatAccess: () => access_ };
  const talk = phoneModule("../src/features/voice/talk", { "@/state/link": link, "@/state/store": store, "./chatAccess": chats, "./dictation": dictation, "./state": state, "./tts": ttsModule, "./workingSound": workingSound });
  const callSound = phoneModule("../src/features/voice/callSound", { "../../../modules/botkins-audio": {}, "./dictation": dictation, "./native": native, "./state": state, "./talk": talk, "./workingSound": workingSound });
  const Car = { show: (json: string) => shown.push(JSON.parse(json)), releaseAudio: () => log.push("release"), addListener: (_: string, fn: typeof emit) => { emit = fn; }, phoneInFront: async () => phoneHere };
  const microphone = phoneModule("../src/features/car/microphone", { "react-native": { Alert: { alert: (title: string) => alerts.push(title) }, Linking: {} }, "@/features/voice/callSound": callSound, "../../../modules/botkins-car": { Car } });
  const car = phoneModule("../src/features/car/index", {
    "../../../modules/botkins-car": { Car }, "../../../modules/botkins-audio": { callRoutes: null },
    "@/features/bots/primary": { keptPrimary: () => undefined }, "@/features/home/homeBot": home,
    "@/features/home/useCarousel": { carouselScope: () => "x", carouselBots: ({ bots }: { bots: object[] }) => bots },
    "@/features/home/useWorkAccess": { workViewers: () => ({ access: () => ({ live: true }) }) },
    "@/features/voice/callSound": callSound, "@/features/voice/chatAccess": chats,
    "@/features/voice/live/session": { LiveSessionController: class { constructor() { assert.fail("no live voice is chosen"); } }, selectedLiveProvider: state.liveProviderFor, voiceQuiet: async () => {}, holdSound: () => { log.push("hold sound"); return () => log.push("sound free"); } },
    "@/features/voice/liveCall": { useLiveCall, useCarCall, endLiveCall() {} }, "@/features/voice/native": native, "@/features/voice/state": state,
    "@/features/voice/talk": talk, "@/features/voice/workingSound": workingSound, "@/features/watch/voice": { endWatchVoice() {} },
    "@/state/aiChoice": { authorizeAI: async () => ai, onWithdrawal: (fn: () => void) => { withdrawals.add(fn); return () => void withdrawals.delete(fn); } },
    "@/state/faceFiles": { loadFaces() {} }, "@/state/ledger": { trackResource: () => ({ release() {} }) }, "@/state/link": link, "@/state/prefs": { usePrefs }, "@/state/store": store,
    "@/state/team": { can: () => true }, "@/state/unified": { hostOfId: () => HOST },
    "./look": { carLook: () => ({ layers: [], eyes: {}, day: "#ffffff", night: "#000000" }) }, "./microphone": microphone,
    "./model": require("../src/features/car/model"), "./session": require("../src/features/car/session"),
  });
  car.listenForCar();
  const heard = (text: string, final = false) => tell("heard", { turn: engine.turn, text, final });
  return {
    car, talk, log, shown, alerts, sent, calls, engine, chat, useApp, useCarCall, followers, withdrawals, listeners, tell, heard,
    send: (event: object) => emit(event),
    state: () => shown.at(-1)!.state ?? shown.at(-1)!.kind,
    listening: () => until("the microphone", () => engine.turn),
    /** One whole sentence of the person's, ended by a pause. */
    async say(text: string) { await until("the microphone", () => engine.turn); heard(text, true); },
    answer: (text: string) => change(() => { const run = chat.runs[0]; run.status = "Completed"; chat.messages.push({ role: "assistant", text, runId: run.id }); }),
    fail: (detail: string) => change(() => Object.assign(chat.runs[0], { status: "Failed", detail })),
    ask: (title: string) => change(() => void chat.asks.push({ id: "a", kind: "permission", title })),
    async played() { await until("the reply's sound", () => engine.playing); engine.playing!(true); },
    spoken: () => { const now = speech!; speech = null; now.onDone(); },
    phoneCall(on: boolean) { engine.taken = on; if (on) engine.playing?.(false); tell("interrupted", { began: on }); emit({ type: "interrupted", on }); },
  };
}

test("no live voice: it listens on the iPhone, sends the words, reads the reply and listens again, in one open sound", async () => {
  const w = world();
  w.send({ type: "opened", on: false });
  assert.equal(w.state(), "connecting");
  await w.say("How are the beds?");
  assert.equal(w.state(), "listening");
  await until("the message", () => w.sent.length);
  assert.deepEqual(w.sent, ["How are the beds?"]);
  await until("thinking", () => w.state() === "working");
  w.answer("SECRET: the beds are fine.");
  await until("the reply", () => w.engine.playing);
  assert.equal(w.state(), "speaking");
  const speak = w.calls.find((call) => call.method === "link.voice.speak")!;
  assert.equal(speak.args[0].text, "SECRET: the beds are fine.", "the computer's reading voice");
  await w.played();
  await w.listening();
  assert.equal(w.state(), "listening");
  assert.equal(w.useCarCall.getState().on, true);
  assert.equal(w.talk.useTalk.getState().phase, "off", "the phone's own voice button shows nothing of it");
  assert.deepEqual(w.log, ["hold sound", 'open {"inputRate":16000,"outputRate":24000,"speaker":false,"turns":true}', "hear", "play botkins-0.wav", "hear"], "one session, opened once");

  w.send({ type: "end" });
  assert.equal(w.shown.at(-1)!.kind, "team");
  assert.equal(w.engine.turn, 0, "End shuts the microphone at once");
  await until("the sound given back", () => w.log.includes("sound free"));
  assert.deepEqual(w.log.slice(5), ["close", "release", "sound free"]);
  assert.equal(w.engine.muted, false, "the next live call finds the microphone open");
  assert.equal(w.useCarCall.getState().on, false);
  for (const left of [w.followers, w.withdrawals, ...w.listeners.values()]) assert.equal(left.size, 0, "nothing stays behind");
  assert.doesNotMatch(JSON.stringify(w.shown), /SECRET|How are the beds/, "no words from the chat reach the car's screen");
});

test("End while the bot speaks stops the sound at once and leaves its work alone", async () => {
  const w = world();
  w.send({ type: "opened", on: false });
  await w.say("Go on");
  await until("the message", () => w.sent.length);
  w.answer("A long story.");
  await until("the reply", () => w.engine.playing);
  w.send({ type: "end" });
  assert.equal(w.engine.playing, null);
  await wait(30);
  assert.equal(w.log.filter((line) => line.startsWith("play")).length, 1);
  assert.equal(w.log.at(-1), "sound free");
});

test("End while the computer works: the reply that comes later is not read", async () => {
  const w = world();
  w.send({ type: "opened", on: false });
  await w.say("Count the seeds");
  await until("the message", () => w.sent.length);
  w.send({ type: "end" });
  w.answer("There are 42.");
  await wait(30);
  assert.equal(w.log.some((line) => line.startsWith("play")), false);
  assert.equal(w.shown.at(-1)!.kind, "team");
});

test("a phone call or Siri in the middle: nothing is heard or played during it, and the reply starts again after it", async () => {
  const w = world();
  w.send({ type: "opened", on: false });
  await w.listening();
  w.heard("Half a sent");
  w.phoneCall(true);
  assert.equal(w.engine.turn, 0);
  assert.equal(w.state(), "muted");
  await wait(20);
  assert.deepEqual(w.sent, [], "half a sentence is not sent");
  w.phoneCall(false);
  await w.say("Water the beds");
  await until("the message", () => w.sent.length);
  w.answer("Done.");
  await until("the reply", () => w.engine.playing);
  w.phoneCall(true);
  await wait(20);
  assert.equal(w.engine.playing, null);
  w.phoneCall(false);
  await w.played();
  await w.listening();
  assert.equal(w.log.filter((line) => line === "play botkins-0.wav").length, 2);
  assert.equal(w.state(), "listening");
  w.send({ type: "end" });
});

test("a turn that failed doesn't read out why: that can name a setting", async () => {
  const w = world();
  w.send({ type: "opened", on: false });
  await w.say("Order seeds");
  await until("the message", () => w.sent.length);
  w.fail("Turn on Ordering in Settings.");
  await until("the reply", () => w.engine.playing);
  assert.deepEqual(w.calls.filter((call) => call.method === "link.voice.speak").map((call) => call.args[0].text), ["I couldn't finish that. The reason is in the chat, for after the drive."]);
  w.send({ type: "end" });
});

test("a sound that can't come back ends the talk and says so", async () => {
  const w = world();
  w.send({ type: "opened", on: false });
  await w.listening();
  w.tell("interrupted", { began: true, failed: true });
  assert.equal(w.shown.at(-1)!.alert, CAR_REASONS.microphone);
});

test("mute drops the open sentence, waits as long as it takes, and an answer is still read", async () => {
  const w = world();
  w.send({ type: "opened", on: false });
  await w.listening();
  w.heard("Never mi");
  w.send({ type: "mute" });
  assert.equal(w.engine.turn, 0);
  assert.equal(w.state(), "muted");
  w.ask("Pay 12 dollars");
  await until("the request", () => w.engine.playing);
  const said = w.calls.filter((call) => call.method === "link.voice.speak").map((call) => call.args[0].text).join(" ");
  assert.match(said, /I need your approval/);
  await w.played();
  for (let part = 0; part < 4; part++) { await wait(10); w.engine.playing?.(true); }
  const all = w.calls.filter((call) => call.method === "link.voice.speak").map((call) => call.args[0].text).join(" ");
  assert.match(all, /wait in the chat until the drive is over/);
  assert.doesNotMatch(all, /on screen/);
  assert.equal(w.engine.turn, 0, "still muted");
  w.send({ type: "mute" });
  await w.listening();
  assert.deepEqual(w.sent, []);
  w.send({ type: "end" });
});

test("the microphone isn't allowed yet: the car says what to do when parked, and the iPhone asks when it is opened", async () => {
  const w = world({ access: { granted: false, canAskAgain: true } });
  w.send({ type: "opened", on: false });
  await until("the alert", () => w.shown.at(-1)!.alert);
  assert.equal(w.shown.at(-1)!.alert, CAR_REASONS.permission);
  assert.equal(w.log.includes("ask"), false, "no question on a screen nobody looks at");
  assert.equal(w.engine.open, false);
  w.send({ type: "phone" });
  await until("the question", () => w.log.includes("ask"));
  w.send({ type: "phone" });
  await wait(10);
  assert.equal(w.log.filter((line) => line === "ask").length, 1);
  w.send({ type: "retry" });
  await w.listening();
  w.send({ type: "end" });
});

test("refused before, with Botkins in front on the iPhone: it points to Settings there", async () => {
  const w = world({ access: { granted: false, canAskAgain: false }, phoneHere: true });
  w.send({ type: "opened", on: false });
  await until("the alert on the phone", () => w.alerts.length);
  assert.equal(w.shown.at(-1)!.alert, CAR_REASONS.permission);
  assert.equal(w.log.includes("ask"), false);
});

test("the demo has its own agreement; elsewhere AI sharing that is off ends the talk before anything opens", async () => {
  const demo = world({ demo: true, ai: false });
  demo.send({ type: "opened", on: false });
  await demo.listening();
  demo.send({ type: "end" });
  const off = world({ ai: false });
  off.send({ type: "opened", on: false });
  await until("the alert", () => off.shown.at(-1)!.alert);
  assert.equal(off.shown.at(-1)!.alert, CAR_REASONS.ai);
  assert.equal(off.engine.open, false);
  // Turned off on the computer in the middle of a talk.
  const later = world();
  later.send({ type: "opened", on: false });
  await later.listening();
  later.useApp.setState((now: any) => ({ parts: { ...now.parts, settings: { ...now.parts.settings, aiSharing: "deny" } } }));
  assert.equal(later.shown.at(-1)!.alert, CAR_REASONS.ai);
  assert.equal(later.engine.turn, 0);
});

test("recognition that fails on the device is tried once through Apple, then said; a changed microphone just listens again", async () => {
  const w = world();
  w.send({ type: "opened", on: false });
  await w.listening();
  w.tell("heardAll", { turn: w.engine.turn, problem: "moved" });
  w.tell("heardAll", { turn: w.engine.turn, problem: "unavailable" });
  assert.deepEqual(w.log.slice(2), ["hear", "hear", "hear through Apple"]);
  await w.say("Hello");
  await until("the message", () => w.sent.length);
  w.answer("Hi.");
  await w.played();
  for (let i = 0; i < 2; i++) {
    await w.listening();
    const { turn } = w.engine;
    w.tell("heardAll", { turn, problem: "failed" });
    w.tell("heardAll", { turn, problem: "failed" });
    await wait(10);
  }
  assert.equal(w.shown.at(-1)!.alert, CAR_REASONS.unheard);
});

test("the computer's own dictation gets the turn as a recording, ended by a pause", async () => {
  const w = world({ stt: "openai" });
  w.send({ type: "opened", on: false });
  await until("the microphone", () => w.engine.open && !w.engine.muted && w.listeners.get("frame")?.size);
  const loud = Buffer.alloc(1280);
  for (let i = 0; i < 640; i++) loud.writeInt16LE(i % 2 ? 12_000 : -12_000, i * 2);
  const frame = (sound: Buffer) => w.tell("frame", { data: sound.toString("base64"), level: 0 });
  for (let i = 0; i < 10; i++) { frame(loud); await wait(30); }
  const real = Date.now;
  Date.now = () => real() + 2_000;
  try { frame(Buffer.alloc(1280)); } finally { Date.now = real; }
  assert.equal(w.engine.muted, true);
  await until("the message", () => w.sent.length);
  assert.deepEqual(w.sent, ["Water the beds"]);
  const { audio, format } = w.calls.find((call) => call.method === "link.voice.transcribe")!.args[0];
  assert.equal(format, "wav");
  assert.equal(Buffer.from(audio, "base64").length, 44 + 11 * 1280, "every piece, once");
  w.send({ type: "end" });
});

test("this phone's own reading voice speaks in the open sound, and says a piece again that a call cut off", async () => {
  const w = world({ tts: "device" });
  w.send({ type: "opened", on: false });
  await w.say("Hello");
  await until("the message", () => w.sent.length);
  w.answer("Hi there.");
  await until("the voice", () => w.log.at(-1) === "say Hi there.");
  w.phoneCall(true);
  await wait(10);
  w.phoneCall(false);
  await until("the voice again", () => w.log.filter((line) => line === "say Hi there.").length === 2);
  w.spoken();
  await w.listening();
  w.send({ type: "end" });
});

test("an app without the new sound says that voice isn't available, never that a live voice is needed", async () => {
  const w = world({ hear: false });
  assert.deepEqual(w.car.team(), { bots: [], empty: "voice" });
  w.send({ type: "opened", on: false });
  await until("the reason", () => w.shown.at(-1)!.title === "Voice isn't available");
  assert.doesNotMatch(JSON.stringify(w.shown.at(-1)), /live voice/i);
});
