// Scoped host pinning and startup optimization for Unified-mode voice runtime (#908).
// Covers pure host resolution, preflight APIs, VoiceDock/useLiveSession, LiveSessionController
// (WebRTC + socket), linked Talk mode (STT + chat send + TTS), lifetime teardown with zero
// cross-host fallback, and measurable before/after startup latency under synthetic slow waits.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { create } from "zustand";
import type { LinkState } from "../src/link/client";
import type { Bot, VoiceSettings } from "../src/link/types";
import { scopeId } from "../src/state/unified";
import { isVoiceHostAlive, resolveVoiceTarget, selectVoiceHostParts } from "../src/features/voice/host";
import { boundedLiveContext, LOCATION_WAIT_MS } from "../src/features/voice/live/context";
import { messageViews } from "./message-views";
import { readAloudText } from "../src/features/chat/readAloudText";
import { mount, phoneModule } from "./render-phone";

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

const voiceConfig = (patch: Partial<VoiceSettings> = {}): VoiceSettings => ({
  stt: { provider: "device" },
  tts: { provider: "device" },
  live: { provider: null },
  ...patch,
  providers: {
    openai: { baseUrl: "https://api.openai.com/v1", hasKey: true },
    azure: { kind: "openai", hasKey: false },
    elevenlabs: { hasKey: true },
    gemini: { hasKey: true },
    custom: { hasKey: false },
    local: { available: false, models: [] },
    codex: { available: true, signedIn: true },
    ...patch.providers,
  },
});

const makeBot = (id: string, name: string, voice?: Bot["voice"]): Bot =>
  ({ id, name, role: "", instructions: "", model: null, ...(voice ? { voice } : {}) }) as Bot;

const HOST_A = "host-a";
const HOST_B = "host-b";
const HOST_C = "host-c";
const BOT_A = "bot-a";
const CHAT_A = "chat-a";
const BOT_B = scopeId(HOST_B, "bot-b");
const CHAT_B = scopeId(HOST_B, "chat-b");
const BOT_C = scopeId(HOST_C, "bot-c");
const CHAT_C = scopeId(HOST_C, "chat-c");

type HostEntry = {
  pairing: { serverId: string; name: string };
  link: LinkState | null;
  route: null;
  parts: Record<string, unknown>;
};

function createVoiceEnv(options: {
  unified?: boolean;
  primaryId?: string | null;
  settingsHostId?: string | null;
  hosts?: Record<string, HostEntry>;
  canRecognize?: boolean;
  canRecord?: boolean;
} = {}) {
  const hostA: HostEntry = options.hosts?.[HOST_A] ?? {
    pairing: { serverId: HOST_A, name: "Mac Studio" },
    link: "online",
    route: null,
    parts: {
      meta: { serverId: HOST_A, name: "Mac Studio", capabilities: ["voice-v1", "bot-voice-v1", "voice-turns-v1", "voice-history-v1"] },
      voice: voiceConfig({ stt: { provider: "device", language: "en-US" }, tts: { provider: "device" }, live: { provider: "openai" } }),
      bots: [makeBot(BOT_A, "Alfie")],
      chats: [{ id: CHAT_A, botId: BOT_A, title: "A", count: 0, time: 1 }],
      live: { active: [], streams: {}, queued: {}, requests: [] },
    },
  };
  const hostB: HostEntry = options.hosts?.[HOST_B] ?? {
    pairing: { serverId: HOST_B, name: "Linux Box" },
    link: "online",
    route: null,
    parts: {
      meta: { serverId: HOST_B, name: "Linux Box", capabilities: ["voice-v1", "bot-voice-v1", "voice-turns-v1", "voice-history-v1"] },
      voice: voiceConfig({ stt: { provider: "openai", language: "fr-FR" }, tts: { provider: "elevenlabs" }, live: { provider: "gemini" } }),
      bots: [makeBot(BOT_B, "Glory")],
      chats: [{ id: CHAT_B, botId: BOT_B, title: "B", count: 0, time: 1 }],
      live: { active: [], streams: {}, queued: {}, requests: [] },
    },
  };

  const hosts: Record<string, HostEntry> = { [HOST_A]: hostA, [HOST_B]: hostB, ...options.hosts };
  const unified = options.unified ?? true;
  const primaryId = options.primaryId !== undefined ? options.primaryId : HOST_A;
  const settingsHostId = options.settingsHostId !== undefined ? options.settingsHostId : HOST_A;
  const settingsEntry = hosts[settingsHostId ?? primaryId ?? HOST_A];

  const useApp = create(() => ({
    unified,
    pairing: primaryId ? hosts[primaryId]?.pairing ?? { serverId: primaryId, name: primaryId } : null,
    pairings: Object.values(hosts).map((h) => h.pairing),
    settingsHostId,
    unifiedHosts: Object.entries(hosts).map(([id, h]) => ({
      id,
      name: h.pairing.name,
      state: (h.link ?? "offline") as LinkState,
      primary: id === primaryId,
      included: h.link !== null,
      revoked: h.link === "revoked",
      connecting: h.link === "connecting",
    })),
    link: (primaryId ? hosts[primaryId]?.link ?? "offline" : "offline") as LinkState,
    route: null,
    parts: {
      meta: settingsEntry?.parts.meta,
      voice: settingsEntry?.parts.voice,
      bots: Object.values(hosts).flatMap((h) => ((h.parts.bots as Bot[] | undefined) ?? [])),
      chats: Object.values(hosts).flatMap((h) => ((h.parts.chats as unknown[] | undefined) ?? [])),
      live: { active: [], streams: {}, queued: {}, requests: [] },
    },
    chats: {} as Record<string, { total: number; from: number; messages: unknown[] }>,
  }));

  const rpcCalls: { hostId: string; method: string; args: unknown[] }[] = [];
  const apiCalls: { method: string; args: unknown[] }[] = [];
  const toasts: { message: string; tone?: string }[] = [];
  const routes: string[] = [];
  const holds: string[] = [];

  const hostView = (id: string) =>
    hosts[id] ?? { pairing: undefined, link: null, route: null, parts: {} };

  let callHostImpl: (hostId: string, method: string, ...args: unknown[]) => Promise<unknown> = async (hostId, method, ...args) => {
    rpcCalls.push({ hostId, method, args });
    if (method === "link.voice.live") {
      const input = args[0] as { sdp?: string; provider?: string };
      if (input.sdp) return { id: `sess-${hostId}`, kind: "webrtc", sdp: "v=0 answer", tools: [] };
      return {
        id: `sess-${hostId}`,
        kind: "gemini-ws",
        url: "wss://gemini.example/ws",
        setup: { setup: { model: "models/gemini-live" } },
        input: { sampleRate: 16000 },
        output: { sampleRate: 24000 },
        tools: [],
      };
    }
    if (method === "link.voice.transcribe") return { text: "check the build" };
    if (method === "link.voice.speak") return { audio: "AAAA", format: "mp3" };
    return undefined;
  };

  const linkStub = {
    hostView,
    callHost: (hostId: string, method: string, ...args: unknown[]) => callHostImpl(hostId, method, ...args),
    api: new Proxy({}, {
      get: (_target, method: string) => (...args: unknown[]) => {
        apiCalls.push({ method, args });
        return Promise.reject(new Error(`Unexpected unscoped api.${method} call`));
      },
    }),
    watchChat: (id: string) => {
      holds.push(`watch:${id}`);
      return () => holds.push(`unwatch:${id}`);
    },
    holdBackgroundLink: (reason: string) => {
      holds.push(`hold:${reason}`);
      return () => holds.push(`release:${reason}`);
    },
  };

  const storeStub = {
    useApp,
    showToast: (message: string, tone?: string) => toasts.push({ message, tone }),
  };

  const nativeStub = {
    canRecognize: () => options.canRecognize ?? true,
    canRecord: () => options.canRecord ?? true,
    audioModule: () => null,
    fileSystemModule: () => null,
    recognitionModule: () => null,
    speechModule: () => null,
    webrtcModule: () => null,
    duplexAudio: () => null,
    keepAwakeModule: () => null,
  };

  const routerStub = { router: { push: (path: string) => routes.push(path) } };

  return {
    hosts,
    useApp,
    rpcCalls,
    apiCalls,
    toasts,
    routes,
    holds,
    linkStub,
    storeStub,
    nativeStub,
    routerStub,
    setCallHost(fn: typeof callHostImpl) {
      callHostImpl = fn;
    },
    disconnectHost(id: string) {
      if (hosts[id]) hosts[id] = { ...hosts[id], link: null, parts: {} };
      useApp.setState((state) => ({
        unifiedHosts: state.unifiedHosts.map((h) => (h.id === id ? { ...h, included: false, state: "offline" as LinkState } : h)),
      }));
    },
    revokeHost(id: string) {
      if (hosts[id]) hosts[id] = { ...hosts[id], link: "revoked" };
      useApp.setState((state) => ({
        unifiedHosts: state.unifiedHosts.map((h) => (h.id === id ? { ...h, state: "revoked" as LinkState, revoked: true } : h)),
      }));
    },
  };
}

/** This phone's own busy setting. */
const CHAT_PREFS = { useChatPrefs: create(() => ({ busyDelivery: "steer" as "steer" | "queue" | "interrupt" })) };

// ---- 1. Pure host resolution & cross-host isolation

test("resolveVoiceTarget pins scoped/raw IDs strictly and fails closed on cross-host conflicts", () => {
  assert.equal(resolveVoiceTarget({ botId: BOT_B }, HOST_A, { unified: true, settingsHostId: HOST_A }), HOST_B);
  assert.equal(resolveVoiceTarget({ botId: BOT_A }, HOST_A, { unified: true, settingsHostId: HOST_B }), HOST_A);
  assert.equal(resolveVoiceTarget({ chatId: CHAT_B, botId: BOT_B }, HOST_A, { unified: true, settingsHostId: HOST_A }), HOST_B);
  // Settings / no-target lookup still tracks settingsHostId.
  assert.equal(resolveVoiceTarget(undefined, HOST_A, { unified: true, settingsHostId: HOST_B }), HOST_B);
  assert.equal(resolveVoiceTarget(undefined, HOST_A, { unified: true, settingsHostId: null }), HOST_A);
  // Cross-host conflicts fail closed.
  assert.equal(resolveVoiceTarget({ chatId: CHAT_B, botId: BOT_A }, HOST_A, { unified: true }), null);
  assert.equal(resolveVoiceTarget({ chatId: CHAT_A, botId: BOT_B }, HOST_A, { unified: true }), null);
  assert.equal(resolveVoiceTarget({ chatId: CHAT_B, botId: BOT_C }, HOST_A, { unified: true }), null);
  assert.equal(resolveVoiceTarget({ chatId: CHAT_B, botId: BOT_B, hostId: HOST_A }, HOST_A, { unified: true }), null);
  assert.equal(resolveVoiceTarget({ botId: BOT_A, hostId: HOST_B }, HOST_A, { unified: true }), null);
  assert.equal(resolveVoiceTarget({ hostId: null }, HOST_A, { unified: true }), null);
});

test("selectVoiceHostParts never falls back across computers in unified or single-host mode", () => {
  const hostAParts = { meta: { capabilities: ["voice-v1"] }, voice: voiceConfig({ live: { provider: "openai" } }) };
  const hostBParts = { meta: { capabilities: ["voice-v1"] }, voice: voiceConfig({ live: { provider: "gemini" } }) };
  const views: Record<string, { link: LinkState | null; parts: Record<string, unknown> }> = {
    [HOST_A]: { link: "online", parts: hostAParts },
    [HOST_B]: { link: "online", parts: hostBParts },
  };
  const unifiedSnap = {
    unified: true,
    primaryId: HOST_A,
    settingsHostId: HOST_B,
    unifiedHosts: [
      { id: HOST_A, name: "A", state: "online" as LinkState, primary: true, included: true },
      { id: HOST_B, name: "B", state: "online" as LinkState, primary: false, included: true },
    ],
    parts: hostBParts, // merged settings host is B
    link: "online" as LinkState,
  };
  // Raw primary bot reads host A even though merged settings host is B.
  assert.equal(selectVoiceHostParts(unifiedSnap, { botId: BOT_A }, (id) => views[id] ?? { link: null, parts: {} }), hostAParts);
  // Scoped secondary bot reads host B.
  assert.equal(selectVoiceHostParts(unifiedSnap, { botId: BOT_B }, (id) => views[id] ?? { link: null, parts: {} }), hostBParts);
  // Unknown / disconnected host C returns {} (never falls back to A or B).
  assert.deepEqual(selectVoiceHostParts(unifiedSnap, { botId: BOT_C }, (id) => views[id] ?? { link: null, parts: {} }), {});
  assert.equal(isVoiceHostAlive(HOST_C, unifiedSnap, null), false);

  // Single-host mode on host A rejects scoped secondary bot B.
  const singleSnap = { ...unifiedSnap, unified: false, parts: hostAParts };
  assert.deepEqual(selectVoiceHostParts(singleSnap, { botId: BOT_B }, () => ({ link: null, parts: {} })), {});
  assert.equal(selectVoiceHostParts(singleSnap, { botId: BOT_A }, () => ({ link: null, parts: {} })), hostAParts);
});

// ---- 2. Preflight APIs: liveProviderFor, canTalk, startChatVoice, hooks

test("liveProviderFor, canTalk and startChatVoice use target host data while keeping Settings on settingsHost", () => {
  const env = createVoiceEnv({
    unified: true,
    primaryId: HOST_A,
    settingsHostId: HOST_A,
    canRecognize: false, // device STT unavailable
    canRecord: true, // computer STT available
  });
  // Host A: live=openai, stt=device (unavailable because canRecognize=false).
  // Host B: live=gemini, stt=openai (available because canRecord=true), bot override -> elevenlabs.
  env.hosts[HOST_B].parts.bots = [makeBot(BOT_B, "Glory", { live: { provider: "elevenlabs" } })];

  const stateMod = phoneModule("../src/features/voice/state", {
    "@/state/link": env.linkStub,
    "@/state/store": env.storeStub,
  });
  const dictationMod = phoneModule("../src/features/voice/dictation", {
    "react-native": { Platform: { OS: "ios" } },
    "@/state/link": env.linkStub,
    "@/state/store": env.storeStub,
    "./native": env.nativeStub,
    "./tts": { stopSpeech() {} },
    "./state": stateMod,
    "./phone/engine": { hostInfo: () => ({ id: HOST_B, name: "Linux Box" }), planFor: () => ({ where: "host" }), transcribeOnPhone: async () => "" },
  });
  const talkCalls: { chatId: string; botId?: string }[] = [];
  const liveCalls: { chatId: string; botId: string }[] = [];
  const apiMod = phoneModule("../src/features/voice/api", {
    "expo-router": env.routerStub,
    "react-native": { Keyboard: { dismiss() {} } },
    "@/state/hooks": { useCan: () => true },
    "@/state/store": env.storeStub,
    "./dictation": dictationMod,
    "./native": env.nativeStub,
    "./state": stateMod,
    "./TalkBar": { TalkBar: "TalkBar" },
    "./tts": { speakText() {}, stopSpeech() {}, useSpeakingNow: create(() => ({ id: null })) },
    "./liveCall": { startLiveCall: (chatId: string, botId: string) => liveCalls.push({ chatId, botId }) },
    "./talk": { startTalk: (chatId: string, botId?: string) => talkCalls.push({ chatId, botId }), endTalk() {}, useTalk: create(() => ({ phase: "off" })), canTalk: dictationMod.canListen },
  });

  // Secondary scoped bot picks host B's override, NOT host A's openai.
  assert.equal(stateMod.liveProviderFor(BOT_B), "elevenlabs");
  // Primary raw bot picks host A's openai.
  assert.equal(stateMod.liveProviderFor(BOT_A), "openai");
  // Even if settingsHost switches to host B, raw primary bot still resolves host A!
  env.useApp.setState({ settingsHostId: HOST_B });
  assert.equal(stateMod.liveProviderFor(BOT_A), "openai");
  assert.equal(stateMod.voiceSettings()?.live.provider, "gemini", "Settings (no target) follows settingsHost");

  // canTalk(botId) checks target host's STT mode (host B uses openai -> canRecord=true; host A uses device -> canRecognize=false).
  assert.equal(dictationMod.canListen(BOT_B), true);
  assert.equal(dictationMod.canListen(BOT_A), false);
  assert.equal(dictationMod.canListen(BOT_C), false, "disconnected host fails closed");

  // When host B has no live provider and host A has openai, startChatVoice on host B starts Talk (not Live).
  env.hosts[HOST_B].parts.voice = voiceConfig({ stt: { provider: "openai" }, tts: { provider: "elevenlabs" }, live: { provider: null } });
  env.hosts[HOST_B].parts.bots = [makeBot(BOT_B, "Glory")];
  assert.equal(stateMod.liveProviderFor(BOT_B), null);
  apiMod.startChatVoice(CHAT_B, BOT_B);
  assert.deepEqual(liveCalls, []);
  assert.deepEqual(talkCalls, [{ chatId: CHAT_B, botId: BOT_B }]);

  // When host B has live provider and host A has none, startChatVoice on host B starts Live on host B.
  env.hosts[HOST_A].parts.voice = voiceConfig({ live: { provider: null } });
  env.hosts[HOST_B].parts.voice = voiceConfig({ live: { provider: "gemini" } });
  apiMod.startChatVoice(CHAT_B, BOT_B);
  assert.deepEqual(liveCalls, [{ chatId: CHAT_B, botId: BOT_B }]);

  // Cross-host mismatch or disconnected host fails closed without starting live/talk or opening settings.
  liveCalls.length = 0;
  talkCalls.length = 0;
  apiMod.startChatVoice(CHAT_B, BOT_A);
  apiMod.startChatVoice(CHAT_C, BOT_C);
  assert.deepEqual(liveCalls, []);
  assert.deepEqual(talkCalls, []);
  assert.deepEqual(env.routes, []);
  assert.equal(env.toasts.length, 2);
});

// ---- 3. VoiceDock + useLiveSession in Unified mode (no primary pin, no restart on settingsHost change)

test("VoiceDock and useLiveSession pin secondary calls to target host and ignore settingsHost changes", async (t) => {
  const env = createVoiceEnv({ unified: true, primaryId: HOST_A, settingsHostId: HOST_A });
  env.hosts[HOST_A].parts.meta = { serverId: HOST_A, name: "Mac Studio", capabilities: ["voice-v1"] };
  env.hosts[HOST_A].parts.voice = voiceConfig({ live: { provider: "openai" } });
  env.hosts[HOST_B].parts.meta = { serverId: HOST_B, name: "Linux Box", capabilities: ["voice-v1", "voice-turns-v1", "voice-history-v1", "bot-voice-v1"] };
  env.hosts[HOST_B].parts.voice = voiceConfig({ live: { provider: "gemini" } });

  const stateMod = phoneModule("../src/features/voice/state", {
    "@/state/link": env.linkStub,
    "@/state/store": env.storeStub,
  });

  const started: Record<string, unknown>[] = [];
  let ends = 0;
  const wake: string[] = [];
  let meterStarts = 0;
  let sample: (level: number) => void;
  const pipClose: (() => void)[] = [];
  let pipStops = 0;
  class FakeController {
    constructor(readonly opts: Record<string, unknown>) {}
    subscribe(fn: (s: object) => void) {
      const state = { status: "listening", problem: null, started: true, muted: false, speaker: false, input: "conversation", holding: false, level: 0, metered: false, botSound: false, savesTurns: true, savesHistory: true, captions: [] };
      sample = level => fn({ ...state, level, metered: true });
      fn(state);
      return () => {};
    }
    start() {
      started.push(this.opts);
    }
    end() {
      ends++;
    }
  }

  const liveCallMod = phoneModule("../src/features/voice/liveCall", {});
  const useLiveSessionMod = phoneModule("../src/features/voice/useLiveSession", {
    "react-native": {
      Platform: { OS: "ios" },
      Animated: { Value: class { stopAnimation() {} interpolate() {} }, timing: () => ({ start() { meterStarts++; } }) },
    },
    "@/state/hooks": { useCapability: () => false },
    "@/state/store": env.storeStub,
    "@/state/useAppActive": { useAppActive: (enabled: boolean) => enabled },
    "@/data/botLook": { colorsOf: () => [], lookOf: () => ({}) },
    "@/ui": { useTheme: () => ({ dark: false }) },
    "@/ui/useMotion": { useMotion: (enabled = true) => enabled },
    "./liveCall": liveCallMod,
    "./live/session": { LiveSessionController: FakeController, phoneLiveKit: () => ({}) },
    "./workingSound": { liveWorkingSound: { start() {}, stop() {}, onSound: () => () => {} }, phoneWorkingLevel() {} },
    "./pip": {
      createVoicePiPBridge: ({ onClose }: { onClose: () => void }) => {
        pipClose.push(onClose);
        return { start() {}, stop() { pipStops++; }, update() {} };
      },
      resolveBotPiPColors: () => [],
    },
    "../../../modules/botkins-audio": {},
    "./native": { ...env.nativeStub, keepAwakeModule: () => ({
      async activateKeepAwakeAsync() { wake.push("on"); },
      async deactivateKeepAwake() { wake.push("off"); },
    }) },
    "./state": stateMod,
  });
  const { VoiceDock } = phoneModule("../src/features/voice/VoiceDock", {
    "lucide-react-native": { Hand: "interrupt", Mic: "mic", MicOff: "mic-off", PhoneOff: "end" },
    "react-native": { View: "View", Animated: { View: "AnimatedView" } },
    "@/state/hooks": { useBot: () => makeBot(BOT_B, "Glory") },
    "@/state/store": env.storeStub,
    "@/ui": {
      BotAvatar: "BotAvatar", Glass: "Glass", HoldMenu: "HoldMenu", IconButton: "IconButton", Tap: "Tap", T: "Text",
      space: {}, radius: {}, useTheme: () => ({ colors: { danger: "red", ink: "ink", surface: "paper" } }),
    },
    "./VoiceAvatarTransition": { VoiceAvatarAnchor: "VoiceAvatarAnchor" },
    "./liveCall": liveCallMod,
    "./useLiveSession": useLiveSessionMod,
  });

  const alreadyMounted = await mount(createElement(VoiceDock, { chatId: CHAT_B, active: false, hero: true }));
  await act(async () => liveCallMod.startLiveCall(CHAT_B, BOT_B));
  assert.equal(started.length, 0, "a hidden tab cannot claim a new call");
  const tree = await mount(createElement(VoiceDock, { chatId: CHAT_B }));
  await alreadyMounted.unmount();

  assert.equal(started.length, 1);
  assert.equal(started[0]!.computer, HOST_B, "VoiceDock pins computer to target secondary host, not primary");
  assert.equal(started[0]!.provider, "gemini", "useLiveSession picks host B's live provider");
  assert.equal(started[0]!.savesTurns, true, "reads voice-turns-v1 from host B, not host A");
  assert.equal(started[0]!.savesHistory, true, "reads voice-history-v1 from host B, not host A");
  assert.equal(ends, 0);

  // Main Chat can still be mounted in another tab when Inbox opens the very same chat.
  const hidden = await mount(createElement(VoiceDock, { chatId: CHAT_B, hero: true, active: false }));
  assert.equal(started.length, 1, "a second mounted surface must not open another Gemini session");
  await hidden.unmount();
  assert.equal(liveCallMod.useLiveCall.getState().call?.chatId, CHAT_B, "closing a hidden surface must not hang up");
  assert.equal(ends, 0);

  // During a transition both surfaces can report focus. Even an in-flight call must be shared.
  const other = await mount(createElement(VoiceDock, { chatId: CHAT_B, active: true }));
  assert.equal(started.length, 1, "overlapping visible docks share one controller");
  await act(async () => liveCallMod.startLiveCall(CHAT_B, BOT_B));
  assert.equal(started.length, 1, "a repeated start is not a redial");
  await other.unmount();
  assert.equal(ends, 0, "leaving one of two views must not stop the other");
  assert.equal(liveCallMod.useLiveCall.getState().call?.chatId, CHAT_B);
  assert.equal(pipClose.length, 1);
  assert.equal(pipStops, 0);
  assert.deepEqual(wake, ["on"]);

  // A mounted dock stops owning the display when covered, even if the app stays in front.
  await act(async () => sample(0.1));
  assert.equal(meterStarts, 1);
  await act(async () => tree.root.update(createElement(VoiceDock, { chatId: CHAT_B, active: true, visible: false })));
  await act(async () => sample(0.15));
  assert.equal(meterStarts, 1, "a sheet covers the focused chat");
  assert.deepEqual(wake, ["on", "off"]);
  await act(async () => tree.root.update(createElement(VoiceDock, { chatId: CHAT_B, active: false })));
  await act(async () => sample(0.2));
  assert.equal(meterStarts, 1, "no animations for a hidden meter");
  assert.deepEqual(wake, ["on", "off"]);
  assert.equal(tree.root.root.findByType("BotAvatar" as never).props.animated, false);
  assert.equal(ends, 0);
  assert.equal(pipStops, 0);
  await act(async () => tree.root.update(createElement(VoiceDock, { chatId: CHAT_B, active: true })));
  await act(async () => sample(0.3));
  assert.equal(meterStarts, 2);
  assert.deepEqual(wake, ["on", "off", "on"]);
  assert.equal(started.length, 1);

  // Switching settingsHostId in Unified mode must NOT restart or end the call.
  await act(async () => {
    env.useApp.setState({ settingsHostId: HOST_B });
  });
  await act(async () => {
    env.useApp.setState({ settingsHostId: null });
  });
  assert.equal(started.length, 1);
  assert.equal(ends, 0);

  // A reconnect may change which voice history methods the host supports.
  await act(async () => {
    env.hosts[HOST_B].parts.meta = { serverId: HOST_B, capabilities: ["voice-v1", "bot-voice-v1"] };
    env.useApp.setState(state => ({ parts: { ...state.parts } }));
  });
  assert.equal(started.length, 2);
  assert.equal(started[1].savesHistory, false);
  assert.equal(started[1].savesTurns, false);
  assert.equal(ends, 1);

  // End and redial in one commit. Late PiP or unmount callbacks cannot end the new call.
  const oldId = liveCallMod.useLiveCall.getState().call?.id;
  await act(async () => { liveCallMod.endLiveCall(); liveCallMod.startLiveCall(CHAT_B, BOT_B); });
  await act(async () => { pipClose[1](); liveCallMod.endCallIfCurrent(oldId); });
  assert.notEqual(liveCallMod.useLiveCall.getState().call?.id, oldId);
  assert.equal(liveCallMod.useLiveCall.getState().call?.chatId, CHAT_B);
  assert.equal(started.length, 3);
  assert.equal(ends, 2);

  // Disconnecting host B tears down the session cleanly.
  await act(async () => {
    env.disconnectHost(HOST_B);
  });
  assert.equal(ends, 3);
  assert.equal(pipStops, 3);
  assert.equal(wake.at(-1), "off");
  await tree.unmount();
  assert.equal(liveCallMod.useLiveCall.getState().call, null);
});

// ---- 4. LiveSessionController (WebRTC + Socket) scoped RPC routing & teardown

test("LiveSessionController routes start, history, ask_bot send, and endLive strictly to target host with unscoped IDs", async () => {
  const env = createVoiceEnv({ unified: true, primaryId: HOST_A, settingsHostId: HOST_A });
  const stateMod = phoneModule("../src/features/voice/state", {
    "@/state/link": env.linkStub,
    "@/state/store": env.storeStub,
  });
  const chatAccessMod = phoneModule("../src/features/voice/chatAccess", {
    "expo-crypto": { randomUUID: () => "message-1" },
    "@/state/chatPrefs": CHAT_PREFS,
    "@/state/link": env.linkStub,
    "@/state/store": env.storeStub,
    "./state": stateMod,
  });
  const devicePrefsStore = create(() => ({ loaded: true, sources: {} }));
  const phoneVoiceStore = create(() => ({ speed: 1, liveInput: "conversation" as const }));

  const { LiveSessionController, voiceQuiet } = phoneModule("../src/features/voice/live/session", {
    "@/state/chatPrefs": CHAT_PREFS,
    "@/state/aiChoice": {authorizeAI:async()=>true,onWithdrawal:()=>()=>{}},
    "@/state/assist": {activeFor:()=>undefined},
    "@/device/policy": {grantFor:()=>({allowed:true,ask:false})},
    "@/state/devicePrefs": { loadDevicePrefs: async () => {}, useDevicePrefs: devicePrefsStore },
    "@/state/link": env.linkStub,
    "@/state/store": env.storeStub,
    "../../../../modules/botkins-audio": {},
    "../chatAccess": chatAccessMod,
    "../location": { readLocation: async () => null },
    "../native": env.nativeStub,
    "../prefs": { loadPhoneVoice: async () => {}, usePhoneVoice: phoneVoiceStore },
    "../state": stateMod,
    "../tts": { stopSpeech() {} },
  });

  // 4a. WebRTC (offer) session on secondary host B
  const channels: { open(): void; receive(msg: unknown): void }[] = [];
  const told: string[] = [];
  const fakeTrack = { enabled: true, stop() {} };
  const fakeStream = { getAudioTracks: () => [fakeTrack], getTracks: () => [fakeTrack], release() {} };
  class FakePeer {
    connectionState = "connected";
    addTrack() {}
    createDataChannel() {
      const listeners = new Map<string, ((e: { data: unknown }) => void)[]>();
      const ch = {
        readyState: "connecting",
        addEventListener(name: string, fn: (e: { data: unknown }) => void) {
          listeners.set(name, [...(listeners.get(name) ?? []), fn]);
        },
        send(text: string) { told.push(text); },
        close() {},
        open() {
          ch.readyState = "open";
          for (const fn of listeners.get("open") ?? []) fn({ data: null });
        },
        receive(msg: unknown) {
          for (const fn of listeners.get("message") ?? []) fn({ data: JSON.stringify(msg) });
        },
      };
      channels.push(ch);
      return ch;
    }
    addEventListener() {}
    async createOffer() { return { sdp: "v=0 offer", type: "offer" }; }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() {}
  }

  const rtcCtrl = new LiveSessionController({
    chatId: CHAT_B,
    botId: BOT_B,
    computer: HOST_B,
    provider: "openai",
    kit: {
      webrtc: { RTCPeerConnection: FakePeer, mediaDevices: { getUserMedia: async () => fakeStream } } as never,
      duplex: null,
      connect: (() => { throw new Error("not socket"); }) as never,
      route: async () => {},
    },
    savesTurns: true,
    savesHistory: true,
  });

  // Simulate assistant answering on host B when `send` arrives so `askBot` resolves cleanly.
  const defaultCallHost = env.linkStub.callHost;
  let refuses = false;
  env.setCallHost(async (hostId, method, ...args) => {
    const result = await (async () => {
      env.rpcCalls.push({ hostId, method, args });
      if (method === "link.voice.live") {
        const input = args[0] as { sdp?: string };
        if (input.sdp) return { id: `sess-${hostId}`, kind: "webrtc", sdp: "v=0 answer", tools: [] };
        return {
          id: `sess-${hostId}`,
          kind: "gemini-ws",
          url: "wss://gemini.example/ws",
          setup: { setup: { model: "models/gemini-live" } },
          input: { sampleRate: 16000 },
          output: { sampleRate: 24000 },
          tools: [],
        };
      }
      if (method === "send") {
        if (refuses) throw new Error("Turn on Sending in Settings.");
        queueMicrotask(() => {
          env.useApp.setState((s) => ({
            chats: {
              ...s.chats,
              [CHAT_B]: {
                total: 2,
                from: 0,
                messages: [
                  { role: "user", text: String(args[1]), voiceId: (args[2] as { voiceId?: string }).voiceId, runId: "r1" },
                  { role: "assistant", text: "All green.", runId: "r1" },
                ],
              },
            },
          }));
        });
      }
      return undefined;
    })();
    void defaultCallHost;
    return result;
  });

  await rtcCtrl.start();
  channels[0]!.open();
  // User transcript -> saved via recordVoiceLine on host B with raw chatId.
  channels[0]!.receive({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "Hello Glory" });
  // ask_bot tool call -> sends to host B with raw chatId and finishes cleanly.
  channels[0]!.receive({
    type: "response.done",
    response: { status: "completed", output: [{ type: "function_call", call_id: "c1", name: "ask_bot", arguments: JSON.stringify({ message: "check the build" }) }] },
  });
  await tick(900);
  // End session -> flushes history then sends link.voice.endLive to host B (NOT primary host A!).
  rtcCtrl.end();
  await tick(20);

  assert.equal(env.apiCalls.length, 0, "never falls back to unscoped api proxy");
  assert.ok(env.rpcCalls.every((c) => c.hostId === HOST_B), "every RPC goes strictly to host B: " + JSON.stringify(env.rpcCalls));
  const liveStart = env.rpcCalls.find((c) => c.method === "link.voice.live");
  assert.deepEqual(liveStart?.args[0], { chatId: "chat-b", botId: "bot-b", provider: "openai", sdp: "v=0 offer" });
  const historyCall = env.rpcCalls.find((c) => c.method === "recordVoiceLine");
  assert.equal(historyCall?.args[0], "chat-b");
  const sendCall = env.rpcCalls.find((c) => c.method === "send");
  assert.equal(sendCall?.args[0], "chat-b");
  assert.equal(sendCall?.args[1], "check the build");
  assert.equal((sendCall?.args[2] as { delivery?: string }).delivery, "steer", "by this phone's own busy setting");
  const endCall = env.rpcCalls.find((c) => c.method === "link.voice.endLive");
  assert.deepEqual(endCall, { hostId: HOST_B, method: "link.voice.endLive", args: [`sess-${HOST_B}`] });

  // A message that can't be sent: the driver hears that, never the error's own words. On the phone they are said.
  refuses = true;
  for (const place of [undefined, "car"] as const) {
    channels.length = told.length = 0;
    const call = new LiveSessionController({
      chatId: CHAT_B, botId: BOT_B, computer: HOST_B, provider: "openai", savesTurns: false, savesHistory: false, ...(place && { place }),
      kit: { webrtc: { RTCPeerConnection: FakePeer, mediaDevices: { getUserMedia: async () => fakeStream } } as never, duplex: null, connect: (() => { throw new Error("not socket"); }) as never, route: async () => {} },
    });
    await call.start();
    channels[0]!.open();
    channels[0]!.receive({ type: "response.done", response: { status: "completed", output: [{ type: "function_call", call_id: "c2", name: "ask_bot", arguments: JSON.stringify({ message: "order seeds" }) }] } });
    await tick(50);
    call.end();
    const answer = told.map((text) => JSON.parse(text)).find((event) => event.item?.type === "function_call_output")?.item.output;
    assert.match(answer, place ? /^{"result":"The message didn't reach the bot\. Try again in a moment, or leave it until the drive is over\."}$/ : /Turn on Sending in Settings\./);
  }
  refuses = false;

  // The car waits until the last call's native audio has really stopped (features/car).
  let soundFree!: () => void;
  const stopping = new Promise<void>((resolve) => { soundFree = resolve; });
  const lastCall = new LiveSessionController({
    chatId: CHAT_B, botId: BOT_B, computer: HOST_B, provider: "openai", savesTurns: false, savesHistory: false,
    kit: { webrtc: { RTCPeerConnection: FakePeer, mediaDevices: { getUserMedia: async () => fakeStream } } as never, duplex: { stop: () => stopping } as never, connect: (() => { throw new Error("not socket"); }) as never, route: async () => {} },
  });
  await lastCall.start();
  lastCall.end();
  let quiet = false;
  const waiting = voiceQuiet().then(() => { quiet = true; });
  await tick(120);
  assert.equal(quiet, false, "the sound isn't free yet");
  soundFree();
  await waiting;
  assert.equal(quiet, true);

  // 4b. Socket session (Gemini) on secondary host B + mid-call disconnect sends no RPC to host A
  env.rpcCalls.length = 0;
  let socketOpen: (() => void) | null = null;
  let socketMsg: ((e: { data: unknown }) => void) | null = null;
  const fakeDuplex = {
    async start() {},
    play() {},
    flush() {},
    setMuted() {},
    setSpeaker() {},
    async stop() {},
    addListener: () => ({ remove() {} }),
  };
  const sockCtrl = new LiveSessionController({
    chatId: CHAT_B,
    botId: BOT_B,
    computer: HOST_B,
    provider: "gemini",
    kit: {
      webrtc: null,
      duplex: fakeDuplex,
      connect: () => {
        const s = {
          readyState: 1,
          send() {},
          close() { s.readyState = 3; },
          set onopen(fn: (() => void) | null) { socketOpen = fn; },
          get onopen() { return socketOpen; },
          set onmessage(fn: ((e: { data: unknown }) => void) | null) { socketMsg = fn; },
          get onmessage() { return socketMsg; },
          onerror: null,
          onclose: null,
        };
        queueMicrotask(() => {
          socketOpen?.();
          socketMsg?.({ data: JSON.stringify({ setupComplete: {} }) });
        });
        return s as never;
      },
      route: async () => {},
    },
    savesTurns: true,
    savesHistory: true,
  });

  await sockCtrl.start();
  assert.equal(sockCtrl.current.status, "listening");
  assert.deepEqual(env.rpcCalls[0], {
    hostId: HOST_B,
    method: "link.voice.live",
    args: [{ chatId: "chat-b", botId: "bot-b", provider: "gemini" }],
  });

  // Disconnect host B mid-call -> controller ends cleanly and does NOT send endLive to host A.
  env.rpcCalls.length = 0;
  env.disconnectHost(HOST_B);
  await tick(10);
  assert.equal(sockCtrl.current.status, "ended");
  assert.equal(env.rpcCalls.length, 0, "disconnected host never falls back endLive to primary");
  assert.equal(env.apiCalls.length, 0);

  // "Don't allow" on another computer leaves the call alone; on this one it ends the call and its microphone at once.
  const again = createVoiceEnv({ unified: true, primaryId: HOST_A, settingsHostId: HOST_A });
  Object.assign(env.hosts, { [HOST_B]: again.hosts[HOST_B] });
  env.useApp.setState({ unifiedHosts: again.useApp.getState().unifiedHosts });
  let stopped = 0;
  const offCtrl = new LiveSessionController({
    chatId: CHAT_B,
    botId: BOT_B,
    computer: HOST_B,
    provider: "gemini",
    kit: {
      webrtc: null,
      duplex: { ...fakeDuplex, stop: async () => { stopped++; } },
      connect: () => {
        const s = { readyState: 1, send() {}, close() { s.readyState = 3; }, onopen: null as (() => void) | null, onmessage: null as ((e: { data: unknown }) => void) | null, onerror: null, onclose: null };
        queueMicrotask(() => { s.onopen?.(); s.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) }); });
        return s as never;
      },
      route: async () => {},
    },
    savesTurns: true,
    savesHistory: true,
  });
  await offCtrl.start();
  const deny = (id: string) => {
    env.hosts[id] = { ...env.hosts[id]!, parts: { ...env.hosts[id]!.parts, settings: { aiSharing: "deny" } } };
    env.useApp.setState({});
  };
  deny(HOST_A);
  assert.equal(offCtrl.current.status, "listening");
  assert.equal(stopped, 0);
  deny(HOST_B);
  assert.equal(offCtrl.current.status, "ended");
  assert.match(offCtrl.current.problem ?? "", /^AI sharing is off on this computer/);
  await tick(20);
  assert.ok(stopped > 0, "the microphone is closed"); // Stopping twice is safe: end() asks again to learn when the sound is free.
  assert.equal(env.rpcCalls.at(-1)?.method, "link.voice.endLive");
  env.rpcCalls.length = 0;

  // 4c. Cross-host mismatch fails closed with zero RPCs.
  const badCtrl = new LiveSessionController({
    chatId: CHAT_B,
    botId: BOT_A,
    computer: HOST_B,
    provider: "gemini",
    kit: { webrtc: null, duplex: fakeDuplex, connect: (() => {}) as never, route: async () => {} },
    savesTurns: true,
    savesHistory: true,
  });
  await badCtrl.start();
  assert.equal(badCtrl.current.status, "ended");
  assert.equal(env.rpcCalls.length, 0);
});

// ---- 5. Linked Talk mode on secondary host (computer STT + chat send + computer TTS)

test("linked Talk mode on a secondary host routes STT, chat send, and TTS strictly to that host", async () => {
  const env = createVoiceEnv({ unified: true, primaryId: HOST_A, settingsHostId: HOST_A });
  // Host A: live=openai, stt=device, tts=device.
  // Host B: live=null (Talk mode), stt=openai (computer), tts=elevenlabs (computer), bot-voice-v1 enabled.
  env.hosts[HOST_B].parts.voice = voiceConfig({
    stt: { provider: "openai", language: "de-DE" },
    tts: { provider: "elevenlabs", voice: "Rachel" },
    live: { provider: null },
  });

  const stateMod = phoneModule("../src/features/voice/state", {
    "@/state/link": env.linkStub,
    "@/state/store": env.storeStub,
  });
  const chatAccessMod = phoneModule("../src/features/voice/chatAccess", {
    "expo-crypto": { randomUUID: () => "message-1" },
    "@/state/chatPrefs": CHAT_PREFS,
    "@/state/link": env.linkStub,
    "@/state/store": env.storeStub,
    "./state": stateMod,
  });

  // Fake audio + filesystem so dictation records and sends to host B, and TTS fetches & plays from host B.
  let currentMeter = -10;
  let lastPlayerStatus: ((s: { didJustFinish?: boolean }) => void) | null = null;
  const fakeAudio = {
    IOSOutputFormat: { LINEARPCM: "lpcm" },
    AudioQuality: { HIGH: 1 },
    requestRecordingPermissionsAsync: async () => ({ granted: true }),
    setAudioModeAsync: async () => {},
    AudioModule: {
      AudioRecorder: class {
        uri = "file:///tmp/rec.wav";
        isRecording = true;
        async prepareToRecordAsync() {}
        record() {}
        getStatus() { return { isRecording: this.isRecording, durationMillis: 900, metering: currentMeter }; }
        async stop() { this.isRecording = false; }
        release() {}
      },
    },
    createAudioPlayer: () => ({
      volume: 1,
      play() {
        queueMicrotask(() => lastPlayerStatus?.({ didJustFinish: true }));
      },
      pause() {},
      remove() {},
      setPlaybackRate() {},
      addListener(_name: string, fn: (s: { didJustFinish?: boolean }) => void) {
        lastPlayerStatus = fn;
        return { remove() {} };
      },
    }),
  };
  const fakeFs = {
    Paths: { cache: "file:///tmp" },
    File: class {
      constructor(public uri: string, name?: string) {
        if (name) this.uri = uri + "/" + name;
      }
      async base64() { return "V0FW"; }
      write() {}
      delete() {}
    },
  };
  const richNative = {
    ...env.nativeStub,
    audioModule: () => fakeAudio,
    fileSystemModule: () => fakeFs,
  };
  const engineMod = {
    hostInfo: (id?: string | null) => ({ id: id ?? HOST_B, name: id === HOST_B ? "Linux Box" : "Mac Studio" }),
    planFor: () => ({ where: "host" as const }),
    phoneInstalled: () => false,
    speakOnPhoneModel: async () => {},
    transcribeOnPhone: async () => "",
  };
  const phoneVoiceStore = create(() => ({ speed: 1, liveInput: "conversation" as const }));

  const ttsMod = phoneModule("../src/features/voice/tts", {
    "@/state/link": env.linkStub,
    "@/state/store": env.storeStub,
    "./native": richNative,
    "./prefs": { usePhoneVoice: phoneVoiceStore },
    "./state": stateMod,
    "./phone/engine": engineMod,
  });
  const dictationMod = phoneModule("../src/features/voice/dictation", {
    "react-native": { Platform: { OS: "ios" } },
    "@/state/link": env.linkStub,
    "@/state/store": env.storeStub,
    "./native": richNative,
    "./tts": ttsMod,
    "./state": stateMod,
    "./phone/engine": engineMod,
  });
  const talkMod = phoneModule("../src/features/voice/talk", {
    "@/state/link": env.linkStub,
    "@/state/store": env.storeStub,
    "./chatAccess": chatAccessMod,
    "./dictation": dictationMod,
    "./state": stateMod,
    "./tts": ttsMod,
    "./workingSound": { talkWorkingSound: { start() {}, stop: async () => {} }, phoneWorkingLevel: () => "off" },
  });

  // When host B receives `send`, simulate the assistant replying in chat B.
  env.setCallHost(async (hostId, method, ...args) => {
    env.rpcCalls.push({ hostId, method, args });
    if (method === "link.voice.transcribe") return { text: "run tests" };
    if (method === "send") {
      queueMicrotask(() => {
        env.useApp.setState((s) => ({
          chats: {
            ...s.chats,
            [CHAT_B]: {
              total: 2,
              from: 0,
              messages: [
                { role: "user", text: "run tests", runId: "r1" },
                { role: "assistant", text: "All tests passed.", runId: "r1" },
              ],
            },
          },
        }));
      });
      return undefined;
    }
    if (method === "link.voice.speak") return { audio: "TVAz", format: "mp3" };
    return undefined;
  });

  // Wait for 1 full turn: listen -> transcribe on host B -> send to host B -> speak via host B.
  let turnDone!: () => void;
  const done = new Promise<void>((resolve) => (turnDone = resolve));
  let spokeOnce = false;
  const offSpeak = ttsMod.useSpeakingNow.subscribe((s: { id: string | null }) => {
    if (s.id) spokeOnce = true;
    else if (spokeOnce) {
      offSpeak();
      turnDone();
    }
  });

  // Start Talk on secondary host B: loud speech for ~250ms, then silence for PAUSE_MS (~1700ms) ends the clip.
  talkMod.startTalk(CHAT_B, BOT_B);
  await tick(250);
  currentMeter = -60;
  await Promise.race([done, tick(4500)]);
  talkMod.endTalk();

  assert.equal(env.apiCalls.length, 0, "never calls unscoped api proxy");
  assert.ok(env.rpcCalls.length >= 3, "ran transcribe + send + speak, got: " + JSON.stringify(env.rpcCalls));
  assert.ok(env.rpcCalls.every((c) => c.hostId === HOST_B), "every Talk RPC went to host B: " + JSON.stringify(env.rpcCalls));
  const transcribe = env.rpcCalls.find((c) => c.method === "link.voice.transcribe");
  assert.equal((transcribe?.args[0] as { language?: string }).language, "de-DE", "uses host B's STT language");
  const send = env.rpcCalls.find((c) => c.method === "send");
  assert.equal(send?.args[0], "chat-b", "sends with raw chatId to host B");
  assert.equal(send?.args[1], "run tests");
  const speak = env.rpcCalls.find((c) => c.method === "link.voice.speak");
  assert.equal((speak?.args[0] as { botId?: string }).botId, "bot-b", "speaks with raw botId on host B");

  // Mid-talk host disconnect tears down Talk cleanly and never falls back to host A.
  env.rpcCalls.length = 0;
  currentMeter = -10;
  talkMod.startTalk(CHAT_B, BOT_B);
  await tick(50);
  env.disconnectHost(HOST_B);
  await tick(50);
  assert.equal(talkMod.useTalk.getState().phase, "off");
  assert.match(talkMod.useTalk.getState().problem, /not connected/i);
  assert.equal(env.rpcCalls.length, 0);
});

// Advance the injected delays, not time spent compiling fixtures or waiting on
// other CI jobs. Drain promise continuations before advancing each clock tick.
async function timed<T>(t: import("node:test").TestContext, work: Promise<T>): Promise<T> {
  let done = false;
  void work.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i <= 400; i++) {
    await new Promise<void>(resolve => setImmediate(resolve));
    if (done) return work;
    t.mock.timers.tick(5);
  }
  throw new Error("Voice startup did not finish in two seconds of simulated time");
}

test("readLocation preserves consent/fast reads and bounds slow reverse-geocoding without losing coordinates", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  let permissionState: "granted" | "denied" = "denied";
  let lastKnown: { coords: { latitude: number; longitude: number } } | null = { coords: { latitude: 37.7749, longitude: -122.4194 } };
  let geocodeDelayMs = 15;
  let geocodeCalls = 0;

  const locMod = phoneModule("../src/features/voice/location", {
    "@/device/location": { locationAccess: async () => ({ state: permissionState }) },
    "@/device/native": {
      locationModule: () => ({
        Accuracy: { Low: 2 },
        getLastKnownPositionAsync: async () => lastKnown,
        getCurrentPositionAsync: async () => {
          await tick(1000);
          return { coords: { latitude: 1, longitude: 2 } };
        },
        reverseGeocodeAsync: async () => {
          geocodeCalls++;
          await tick(geocodeDelayMs);
          return [{ city: "San Francisco", region: "CA", country: "USA" }];
        },
      }),
    },
  });

  // Permission denied: returns null immediately without calling geocode.
  assert.equal(await locMod.readLocation(), null);
  assert.equal(geocodeCalls, 0);

  // Fast fix + fast geocode: returns full location + place promptly.
  permissionState = "granted";
  const fastStart = Date.now();
  const fast = await timed(t, locMod.readLocation());
  const fastElapsed = Date.now() - fastStart;
  assert.deepEqual(fast, { latitude: 37.77, longitude: -122.42, place: "San Francisco, CA, USA" });
  assert.ok(fastElapsed < 150, `fast read took ${fastElapsed}ms`);

  // Fast fix + slow geocode (800ms): bounds geocode tightly (~100ms) and STILL keeps rounded coordinates!
  geocodeDelayMs = 800;
  const slowGeoStart = Date.now();
  const slowGeo = await timed(t, locMod.readLocation());
  const slowGeoElapsed = Date.now() - slowGeoStart;
  assert.deepEqual(slowGeo, { latitude: 37.77, longitude: -122.42 });
  assert.ok(slowGeoElapsed < 220, `slow geocode should be tightly bounded (was ${slowGeoElapsed}ms, old GEOCODE_MS was 1000ms)`);

  // No cached fix + slow GPS (1000ms): bounded tightly (<220ms) instead of 1500ms.
  lastKnown = null;
  const slowGpsStart = Date.now();
  const slowGps = await timed(t, locMod.readLocation());
  const slowGpsElapsed = Date.now() - slowGpsStart;
  assert.equal(slowGps, null);
  assert.ok(slowGpsElapsed < 220, `slow GPS should be tightly bounded (was ${slowGpsElapsed}ms)`);
});

test("boundedLiveContext enforces one shared deadline and never bypasses Location consent", async () => {
  let reads = 0;
  // Consent OFF: never calls read.
  const off = await boundedLiveContext(async () => ({ location: "off" }), async () => { reads++; return { latitude: 1, longitude: 2 }; }, 100);
  assert.equal(off, undefined);
  assert.equal(reads, 0);

  // Slow prefs load past deadline: returns undefined and never calls read when prefs resolves late.
  const slowPrefs = await boundedLiveContext(
    async () => { await tick(120); return { location: "read" }; },
    async () => { reads++; return { latitude: 1, longitude: 2 }; },
    40,
  );
  assert.equal(slowPrefs, undefined);
  await tick(120);
  assert.equal(reads, 0, "late prefs resolution must not fire readLocation");
});

test("LiveSessionController startup parallelizes prefs, transport, and bounded location (synthetic before/after)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const PREFS_MS = 120;
  const DEVICE_PREFS_MS = 80;
  const OFFER_SETUP_MS = 120;
  const SLOW_OPTIONAL_LOC_MS = 1500; // old LOCATION_WAIT_MS ceiling
  const OLD_SERIAL_BASELINE_MS = PREFS_MS + DEVICE_PREFS_MS + SLOW_OPTIONAL_LOC_MS; // 1700ms before link.voice.live!

  const env = createVoiceEnv({ unified: true, primaryId: HOST_A, settingsHostId: HOST_A });
  const stateMod = phoneModule("../src/features/voice/state", {
    "@/state/link": env.linkStub,
    "@/state/store": env.storeStub,
  });
  const chatAccessMod = phoneModule("../src/features/voice/chatAccess", {
    "expo-crypto": { randomUUID: () => "message-1" },
    "@/state/chatPrefs": CHAT_PREFS,
    "@/state/link": env.linkStub,
    "@/state/store": env.storeStub,
    "./state": stateMod,
  });

  async function measureOfferStart(opts: { locationOn: boolean; locDelayMs: number }) {
    const devicePrefsStore = create(() => ({ loaded: false, sources: {} as { location?: "read" | "off" } }));
    const phoneVoiceStore = create(() => ({ speed: 1, liveInput: "conversation" as const }));
    let locAsked = 0;
    let liveRpcAt = 0;
    let receivedContext: unknown;
    const t0 = Date.now();

    env.setCallHost(async (hostId, method, ...args) => {
      if (method === "link.voice.live") {
        liveRpcAt = Date.now() - t0;
        receivedContext = (args[0] as { context?: unknown }).context;
        await tick(20);
        return { id: `sess-${hostId}`, kind: "webrtc", sdp: "v=0 answer", tools: [] };
      }
      return undefined;
    });

    const { LiveSessionController } = phoneModule("../src/features/voice/live/session", {
    "@/state/chatPrefs": CHAT_PREFS,
      "@/state/aiChoice": {authorizeAI:async()=>true,onWithdrawal:()=>()=>{}},
      "@/state/assist": {activeFor:()=>undefined},
      "@/device/policy": {grantFor:()=>({allowed:true,ask:false})},
      "@/state/devicePrefs": {
        loadDevicePrefs: async () => {
          await tick(DEVICE_PREFS_MS);
          devicePrefsStore.setState({ loaded: true, sources: { location: opts.locationOn ? "read" : "off" } });
        },
        useDevicePrefs: devicePrefsStore,
      },
      "@/state/link": env.linkStub,
      "@/state/store": env.storeStub,
      "../../../../modules/botkins-audio": {},
      "../chatAccess": chatAccessMod,
      "../location": {
        readLocation: async () => {
          locAsked++;
          await tick(opts.locDelayMs);
          return { latitude: 59.33, longitude: 18.07, place: "Stockholm, Sweden" };
        },
      },
      "../native": env.nativeStub,
      "../prefs": {
        loadPhoneVoice: async () => {
          await tick(PREFS_MS);
          phoneVoiceStore.setState({ speed: 1, liveInput: "push" });
        },
        usePhoneVoice: phoneVoiceStore,
      },
      "../state": stateMod,
      "../tts": { stopSpeech() {} },
    });

    const fakeTrack = { enabled: true, stop() {} };
    const fakeStream = { getAudioTracks: () => [fakeTrack], getTracks: () => [fakeTrack], release() {} };
    class TimedPeer {
      connectionState = "connected";
      addTrack() {}
      createDataChannel() {
        return { readyState: "connecting", addEventListener() {}, send() {}, close() {} };
      }
      addEventListener() {}
      async createOffer() {
        await tick(OFFER_SETUP_MS);
        return { sdp: "v=0 offer", type: "offer" };
      }
      async setLocalDescription() {}
      async setRemoteDescription() {}
      close() {}
    }

    const ctrl = new LiveSessionController({
      chatId: CHAT_B,
      botId: BOT_B,
      computer: HOST_B,
      provider: "openai",
      kit: {
        webrtc: { RTCPeerConnection: TimedPeer, mediaDevices: { getUserMedia: async () => fakeStream } } as never,
        duplex: null,
        connect: (() => {}) as never,
        route: async () => {},
      },
      savesTurns: true,
      savesHistory: true,
    });

    await timed(t, ctrl.start());
    assert.equal(fakeTrack.enabled, false, "a late push-to-talk preference must close the actual track");
    const totalMs = Date.now() - t0;
    const finalInput = ctrl.current.input;
    ctrl.end();
    return { liveRpcAt, totalMs, locAsked, receivedContext, finalInput };
  }

  // Case A: Location OFF -> 0 location calls; prefs + devicePrefs + offer run in parallel (~120ms vs 240ms+ serial).
  const offRun = await measureOfferStart({ locationOn: false, locDelayMs: SLOW_OPTIONAL_LOC_MS });
  assert.equal(offRun.locAsked, 0, "consent preserved: location never queried when OFF");
  assert.equal(offRun.receivedContext, undefined);
  assert.equal(offRun.finalInput, "push", "loaded voice prefs still applied before session opens");
  assert.ok(offRun.liveRpcAt < 220, `location-off start should overlap prefs+offer (got ${offRun.liveRpcAt}ms)`);

  // Case B: Location ON + fast read (20ms) -> context STILL included with zero extra wait beyond offer setup!
  const fastRun = await measureOfferStart({ locationOn: true, locDelayMs: 20 });
  assert.equal(fastRun.locAsked, 1);
  assert.deepEqual(fastRun.receivedContext, { location: { latitude: 59.33, longitude: 18.07, place: "Stockholm, Sweden" } });
  assert.ok(fastRun.liveRpcAt < 220, `fast location overlapped offer setup (got ${fastRun.liveRpcAt}ms)`);

  // Case C: Location ON + synthetic slow read (1500ms) -> tightly bounded (~250ms vs ~1700ms before!).
  const slowRun = await measureOfferStart({ locationOn: true, locDelayMs: SLOW_OPTIONAL_LOC_MS });
  assert.equal(slowRun.locAsked, 1);
  assert.equal(slowRun.receivedContext, undefined);
  assert.equal(slowRun.finalInput, "push");
  assert.ok(slowRun.liveRpcAt < LOCATION_WAIT_MS + 120, `slow location tightly bounded (got ${slowRun.liveRpcAt}ms vs old ~${OLD_SERIAL_BASELINE_MS}ms)`);
  assert.ok(OLD_SERIAL_BASELINE_MS - slowRun.liveRpcAt > 1200, "saves >1200ms over old serial baseline");

  // Case D: Socket provider (Gemini) with synthetic slow location (1500ms) + slow voicePrefs (120ms):
  // voicePrefs runs in parallel with context AND link.voice.live; slow location is tightly bounded (~250ms).
  async function measureSocketStart(opts: { locationOn: boolean; locDelayMs: number }) {
    const devicePrefsStore = create(() => ({ loaded: false, sources: {} as { location?: "read" | "off" } }));
    const phoneVoiceStore = create(() => ({ speed: 1, liveInput: "conversation" as const }));
    let liveRpcAt = 0;
    const t0 = Date.now();
    env.setCallHost(async (hostId, method) => {
      if (method === "link.voice.live") {
        liveRpcAt = Date.now() - t0;
        await tick(40);
        return {
          id: `sess-${hostId}`,
          kind: "gemini-ws",
          url: "wss://gemini.example/ws",
          setup: { setup: { model: "models/gemini-live" } },
          input: { sampleRate: 16000 },
          output: { sampleRate: 24000 },
          tools: [],
        };
      }
      return undefined;
    });
    const { LiveSessionController } = phoneModule("../src/features/voice/live/session", {
    "@/state/chatPrefs": CHAT_PREFS,
      "@/state/aiChoice": {authorizeAI:async()=>true,onWithdrawal:()=>()=>{}},
      "@/state/assist": {activeFor:()=>undefined},
      "@/device/policy": {grantFor:()=>({allowed:true,ask:false})},
      "@/state/devicePrefs": {
        loadDevicePrefs: async () => {
          await tick(DEVICE_PREFS_MS);
          devicePrefsStore.setState({ loaded: true, sources: { location: opts.locationOn ? "read" : "off" } });
        },
        useDevicePrefs: devicePrefsStore,
      },
      "@/state/link": env.linkStub,
      "@/state/store": env.storeStub,
      "../../../../modules/botkins-audio": {},
      "../chatAccess": chatAccessMod,
      "../location": {
        readLocation: async () => {
          await tick(opts.locDelayMs);
          return { latitude: 59.33, longitude: 18.07 };
        },
      },
      "../native": env.nativeStub,
      "../prefs": {
        loadPhoneVoice: async () => {
          await tick(PREFS_MS);
          phoneVoiceStore.setState({ speed: 1, liveInput: "push" });
        },
        usePhoneVoice: phoneVoiceStore,
      },
      "../state": stateMod,
      "../tts": { stopSpeech() {} },
    });
    const ctrl = new LiveSessionController({
      chatId: CHAT_B,
      botId: BOT_B,
      computer: HOST_B,
      provider: "gemini",
      kit: {
        webrtc: null,
        duplex: { async start() {}, play() {}, flush() {}, setMuted() {}, setSpeaker() {}, async stop() {}, addListener: () => ({ remove() {} }) },
        connect: () => {
          const s: Record<string, unknown> = { readyState: 1, send() {}, close() { s.readyState = 3; }, onopen: null, onmessage: null, onerror: null, onclose: null };
          queueMicrotask(() => {
            (s.onopen as (() => void) | null)?.();
            (s.onmessage as ((e: { data: unknown }) => void) | null)?.({ data: JSON.stringify({ setupComplete: {} }) });
          });
          return s as never;
        },
        route: async () => {},
      },
      savesTurns: true,
      savesHistory: true,
    });
    await timed(t, ctrl.start());
    const totalMs = Date.now() - t0;
    const finalInput = ctrl.current.input;
    ctrl.end();
    return { liveRpcAt, totalMs, finalInput };
  }

  const sockSlow = await measureSocketStart({ locationOn: true, locDelayMs: SLOW_OPTIONAL_LOC_MS });
  const sockOff = await measureSocketStart({ locationOn: false, locDelayMs: SLOW_OPTIONAL_LOC_MS });
  assert.equal(sockSlow.finalInput, "push");
  assert.equal(sockOff.finalInput, "push");
  assert.ok(sockSlow.liveRpcAt < LOCATION_WAIT_MS + 120, `socket slow location bounded (got ${sockSlow.liveRpcAt}ms)`);
  assert.ok(sockOff.liveRpcAt < DEVICE_PREFS_MS + 100, `socket loc-off does not wait for voicePrefs before RPC (got ${sockOff.liveRpcAt}ms)`);

  t.diagnostic(
    `startup benchmark (offer): old_serial_baseline=${OLD_SERIAL_BASELINE_MS}ms | after_slow_loc=${slowRun.liveRpcAt}ms (total ${slowRun.totalMs}ms) | after_fast_loc=${fastRun.liveRpcAt}ms | after_loc_off=${offRun.liveRpcAt}ms`,
  );
  t.diagnostic(
    `startup benchmark (socket): old_serial_baseline=${OLD_SERIAL_BASELINE_MS}ms | after_slow_loc=${sockSlow.liveRpcAt}ms (total ${sockSlow.totalMs}ms) | after_loc_off=${sockOff.liveRpcAt}ms (total ${sockOff.totalMs}ms)`,
  );
});

test("cancelling a draft during audio conversion removes the clip without requesting transcription", async t => {
  const converting = Promise.withResolvers<void>();
  const encoded = Promise.withResolvers<string>();
  const removed = Promise.withResolvers<void>();
  const callHost = t.mock.fn();
  const release = t.mock.fn();
  const onText = t.mock.fn();
  const ended = t.mock.fn();
  class AudioRecorder {
    uri = "cache://draft.m4a";
    async prepareToRecordAsync() {}
    record() {}
    getStatus() { return { isRecording: true }; }
    async stop() {}
    release() { release(); }
  }
  const audio = {
    requestRecordingPermissionsAsync: async () => ({ granted: true }), setAudioModeAsync: async () => {},
    AudioModule: { AudioRecorder },
  };
  const fs = { File: class {
    exists = true;
    base64() { converting.resolve(); return encoded.promise; }
    delete() { removed.resolve(); }
  } };
  const { listen } = phoneModule("../src/features/voice/dictation", {
    "react-native": { Platform: { OS: "android" } }, "@/state/link": { callHost }, "@/state/store": {},
    "./tts": { stopSpeech() {} }, "./phone/engine": {}, "./clip": { hasSpeech: () => true },
    "./native": { audioModule: () => audio, fileSystemModule: () => fs },
    "./state": {
      resolveVoiceHost: () => HOST_B, isVoiceHostActive: (id: string) => id === HOST_B,
      voiceSettings: () => voiceConfig({ stt: { provider: "openai" } }),
    },
  }, "android");
  const capture = await listen({ onText, setLevel() {}, quiet() {}, ended }, BOT_B, HOST_B);
  assert.ok(capture);
  t.after(() => capture.cancel());
  capture.stop();
  await converting.promise;
  capture.cancel();
  encoded.resolve("clip");
  await removed.promise;
  assert.equal(callHost.mock.callCount(), 0);
  assert.equal(onText.mock.callCount(), 0);
  assert.equal(release.mock.callCount(), 1);
  assert.equal(ended.mock.callCount(), 1);
});

test("synthetic voice is scoped to the bot, stops on interruption and never falls back to the host", async () => {
  const env = createVoiceEnv();
  const state = phoneModule("../src/features/voice/state", {
    "@/state/link": env.linkStub, "@/state/store": env.storeStub,
  });
  const calls: string[] = [];
  let stop = 0;
  let fail = false;
  let release: () => void = () => {};
  const tts = phoneModule("../src/features/voice/tts", {
    "@/state/link": env.linkStub, "@/state/store": env.storeStub,
    "./native": { ...env.nativeStub, audioModule: () => ({ setAudioModeAsync: async () => {} }) },
    "./prefs": { usePhoneVoice: create(() => ({ synthetic: { [BOT_B]: "preset:arthur" } })) },
    "./state": state,
    "./phone/engine": {},
    "./neu": {
      neuModule: () => ({ stop: () => { stop++; release(); } }),
      neuRequest: async ({ id, text }: { id: string; text: string }) => {
        calls.push(id + "/" + text);
        if (fail) throw new Error("missing model");
        await new Promise<void>(resolve => { release = resolve; });
      },
    },
  });
  tts.speakText("one", "An update.", { botId: BOT_B });
  await tick();
  tts.speakText("two", "Final.", { botId: BOT_B, queue: true });
  tts.stopSpeech();
  await tick();
  assert.equal(stop, 1);
  assert.deepEqual(calls, ["preset:arthur/An update."]);
  fail = true;
  tts.speakText("three", "Retry.", { botId: BOT_B, quiet: true });
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(tts.useSpeakingNow.getState().id, null);
  assert.equal(env.rpcCalls.length, 0);
});


for (const os of ["ios", "android"] as const) test(os + " chat Read aloud pins the author, inherits only shared choices and never substitutes speech", async t => {
  const env = createVoiceEnv();
  const state = phoneModule("../src/features/voice/state", {
    "@/state/link": env.linkStub, "@/state/store": env.storeStub,
  });
  const history: string[] = [];
  const prefs = create(() => ({ synthetic: { [BOT_B]: "preset:arthur" }, speed: 1 }));
  let release = () => {};
  let unavailable = false;
  const tts = phoneModule("../src/features/voice/tts", {
    "@/state/link": env.linkStub, "@/state/store": env.storeStub,
    "./native": {
      ...env.nativeStub,
      audioModule: () => ({ setAudioModeAsync: async () => {} }),
      fileSystemModule: () => unavailable ? null : { Paths: { cache: "file:///tmp" }, File: class { uri = "clip"; } },
      speechModule: () => ({ speak: (_: string, options: { onDone(): void }) => { history.push("system"); options.onDone(); }, stop: async () => {} }),
    },
    "./prefs": { usePhoneVoice: prefs }, "./state": state,
    "./phone/engine": {
      planFor: () => ({ where: "phone", model: "phonon-31m-en", voice: "local-pick" }),
      speakOnPhoneModel: async (model: string, text: string, voice: string) => {
        history.push([model, voice, text].join("/")); throw new Error("offline model failed");
      },
      hostInfo: () => ({ name: "Test host" }),
    },
    "./neu": {
      neuModule: () => ({ stop: () => { history.push("stopped"); release(); } }),
      neuRequest: async ({ id, text }: { id: string; text: string }) => {
        history.push(id + "/" + text);
        await new Promise<void>(resolve => { release = resolve; });
      },
    },
  }, os);
  const { MessageRow } = messageViews({
    "react-native": { View: "View", StyleSheet: { hairlineWidth: 1 } }, "expo-router": {}, "react-native-reanimated": {}, "lucide-react-native": {},
    "@/state/hooks": {}, "@/state/unified": {}, "@/state/link": {}, "@/state/store": {}, "@/features/bots/AlertActions": {}, "./A2uiSurface": {},
    "./FeedTouch": { SwipeTarget: "SwipeTarget", TwiceTarget: "TwiceTarget" },
    "@/ui": { T: "T", IconButton: "IconButton", BotAvatar: "Avatar", MessageHold: "Hold", space: {}, radius: {}, useTheme: () => ({ colors: {} }), useMessageLink: () => null },
    "@/features/voice/tts": tts, "./readAloudText": { readAloudText },
    "./feedLook": { useFeedLook: () => ({ rich: true, chatBotId: BOT_A }), useFeedWidth: () => 300 },
  }, os);
  const message = { role: "assistant", text: "**Hello.**", botId: BOT_B };
  const screen = await mount(createElement(MessageRow, { chatId: CHAT_B, group: false, bots: new Map(), actions: { canVoice: true },
    item: { kind: "message", key: "m1", message, index: 1, end: false, latest: false } }));
  t.after(screen.unmount);
  const tap = (label = "Read aloud") => act(async () => { screen.root.root.findByProps({ label }).props.onPress(); await tick(); });
  await tap();
  await tap("Stop reading");
  assert.deepEqual(history, ["preset:arthur/Hello.", "stopped"]);
  const parts = env.hosts[HOST_B]!.parts;
  parts.voice = voiceConfig({ tts: { provider: "elevenlabs", model: "shared-model", voice: "shared-voice" } });
  prefs.setState({ synthetic: { [BOT_B]: "saved-clone" } });
  await tap();
  await tap("Stop reading");
  assert.deepEqual(history.splice(2), ["saved-clone/Hello.", "stopped"]);
  prefs.setState({ synthetic: {} });
  env.setCallHost(async (host, method, input) => {
    const pick = input as { botId: string; voice: string };
    history.push([host, method, pick.botId, pick.voice].join("/"));
    throw new Error("mock failure");
  });
  await tap();
  assert.deepEqual(history.splice(2), [HOST_B + "/link.voice.speak/bot-b/shared-voice"]);
  parts.bots = [makeBot(BOT_B, "Glory", { tts: { provider: "openai", model: "bot-model", voice: "bot-voice" } })];
  await tap();
  assert.deepEqual(history.splice(2), [HOST_B + "/link.voice.speak/bot-b/bot-voice"]);
  unavailable = true;
  await tap();
  assert.deepEqual(history.splice(2), []);
  unavailable = false;
  parts.bots = [makeBot(BOT_B, "Glory", { tts: { provider: "local" } })];
  await tap();
  assert.deepEqual(history.splice(2), ["phonon-31m-en/local-pick/Hello."]);
  parts.bots = [makeBot(BOT_B, "Glory", { tts: { provider: "device" } })];
  await tap();
  assert.deepEqual(history.splice(2), ["system"]);
});
