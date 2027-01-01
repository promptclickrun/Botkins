// A call beside the bot's work on the phone ("voice-call-v1"): what each provider is told and when, Talk by turns,
// and what the link gives an old and a new client. The rules are tested with the desktop (voice-call.test.mjs).
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { create } from "zustand";
import { LinkHost } from "../link-host/server.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { type CallMessage, type CallRun, snapshotOfState, UPDATE, VOICE_CALL } from "../link-host/voice-call.mjs";
import { ElevenLabsTransport } from "../src/features/voice/live/elevenlabs";
import { GeminiTransport } from "../src/features/voice/live/gemini";
import { OpenAISocketTransport } from "../src/features/voice/live/openai";
import type { DuplexLike, Line, LiveTransport, SocketLike } from "../src/features/voice/live/types";
import { WatchRTCTransport } from "../src/features/voice/live/watch-rtc";
import { WebRTCTransport } from "../src/features/voice/live/webrtc";
import { phoneModule } from "./render-phone";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(label: string, check: () => unknown, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await wait(10);
  }
  assert.fail("Timed out waiting for: " + label);
}
const about = (runId?: string, wanted = () => true) => ({ runId, wanted });

// ---- Providers: stand-ins for the microphone, the speaker and the connection

function phone() {
  const listeners: Record<string, Set<(event: never) => void>> = { frame: new Set(), output: new Set(), interrupted: new Set() };
  const audio: DuplexLike = {
    start: async () => {}, play() {}, flush() {}, setMuted() {}, setSpeaker() {}, stop: async () => {},
    addListener: (name: string, listener: (event: never) => void) => (listeners[name]!.add(listener), { remove: () => void listeners[name]!.delete(listener) }),
  } as DuplexLike;
  const sent: Record<string, unknown>[] = [];
  const socket: SocketLike = { readyState: 0, send: (data) => void sent.push(JSON.parse(data)), close() {}, onopen: null, onmessage: null, onerror: null, onclose: null };
  const receive = (message: unknown) => socket.onmessage?.({ data: JSON.stringify(message) });
  const open = () => {
    (socket as { readyState: number }).readyState = 1;
    socket.onopen?.();
  };
  const emit = (name: string, event: unknown) => listeners[name]!.forEach((listener) => listener(event as never));
  return { audio, sent, socket, receive, open, connect: () => socket, output: (level: number) => emit("output", { level }), mic: (level: number) => emit("frame", { data: "AAAA", level }) };
}
const heardLines = (transport: LiveTransport) => {
  const lines: Line[] = [];
  transport.on("line", (line) => lines.push(line));
  return lines;
};

const sockets = {
  gemini: (h: ReturnType<typeof phone>) => ({
    transport: new GeminiTransport({ url: "wss://x", setup: { setup: {} }, input: { sampleRate: 16000 }, output: { sampleRate: 24000 } }, h.audio, h.connect, async () => ""),
    ready: () => h.receive({ setupComplete: {} }),
    said: () => h.sent.filter((message) => "clientContent" in message).map((message) => (message.clientContent as { turns: { parts: { text: string }[] }[] }).turns[0]!.parts[0]!.text),
    speaks: (text: string) => h.receive({ serverContent: { outputTranscription: { text, finished: true } } }),
    person: (text: string, final: boolean) => h.receive({ serverContent: { inputTranscription: { text, finished: final } } }),
  }),
  elevenlabs: (h: ReturnType<typeof phone>) => ({
    transport: new ElevenLabsTransport({ url: "wss://x", init: {}, input: { sampleRate: 16000 }, output: { sampleRate: 16000 } }, h.audio, h.connect, async () => ""),
    ready: () => h.receive({ type: "conversation_initiation_metadata", conversation_initiation_metadata_event: { agent_output_audio_format: "pcm_16000", user_input_audio_format: "pcm_16000" } }),
    said: () => h.sent.filter((message) => message.type === "user_message").map((message) => message.text as string),
    speaks: (text: string) => h.receive({ type: "agent_response", agent_response_event: { response_id: "r" + text, agent_response: text } }),
    person: (text: string, final: boolean) => h.receive(final ? { type: "user_transcript", user_transcription_event: { event_id: 9, user_transcript: text } } : { type: "tentative_user_transcript", tentative_user_transcription_event: { event_id: 8, user_transcript: text } }),
  }),
};
for (const [name, make] of Object.entries(sockets))
  test(name + ": an update waits for the voice and the person, and the voice's next line is the reading of that reply", async () => {
    const h = phone();
    const { transport, ready, said, speaks, person } = make(h);
    const lines = heardLines(transport);
    const started = transport.start();
    h.open();
    ready();
    await started;
    h.output(0.5);
    const told = transport.tell(UPDATE + " Pip has finished.", about("run-7"));
    await wait(1500);
    assert.deepEqual(said(), [], "the voice speaks");
    h.output(0);
    person("And the red", false);
    await wait(1500);
    assert.deepEqual(said(), [], "the person speaks");
    person("And the red ones?", true);
    h.output(0.5);
    speaks("Nine of those.");
    h.output(0);
    assert.equal(await told, true);
    assert.deepEqual(said(), [UPDATE + " Pip has finished."]);
    // Some providers write the app's words down as the person's.
    person(UPDATE + " Pip has finished.", true);
    speaks("It is done.");
    assert.ok(!lines.some((line) => line.text.includes(UPDATE)), "never in the chat as the person's words");
    const readings = new Map(lines.filter((line) => line.who === "bot").reverse().map((line) => [line.text, line.reads]));
    assert.deepEqual([...readings].reverse(), [["Nine of those.", undefined], ["It is done.", "run-7"]]);
    // Told another way while it waited: not said.
    assert.equal(await transport.tell(UPDATE + " again", about("run-7", () => false)), false);
    const late = transport.tell(UPDATE + " late", about());
    transport.end();
    assert.equal(await late, false);
    assert.equal(said().length, 1);
  });

test("OpenAI and Azure, by socket, WebRTC and Watch: the update goes in, and is answered only once the voice is quiet", async () => {
  const update = (events: Record<string, unknown>[]) => events.filter((event) => event.type === "conversation.item.create").length;
  const asked = (events: Record<string, unknown>[]) => events.filter((event) => event.type === "response.create").length;

  const h = phone();
  const socket = new OpenAISocketTransport({ url: "wss://x", token: "t", session: { type: "session.update", session: {} } }, h.audio, h.connect, async () => "");
  const socketStarted = socket.start();
  h.open();
  await socketStarted;

  let message: (event: { data: string }) => void = () => {};
  let channelOpen = () => {};
  const rtcSent: Record<string, unknown>[] = [];
  const track = { enabled: true, stop() {} };
  const channel = { readyState: "open", send: (data: string) => void rtcSent.push(JSON.parse(data)), close() {}, addEventListener: (name: string, fn: never) => void (name === "message" ? (message = fn) : name === "open" ? (channelOpen = fn) : 0) };
  class Peer {
    connectionState = "connected";
    addTrack() {}
    createDataChannel = () => channel;
    addEventListener() {}
    createOffer = async () => ({ sdp: "v=0", type: "offer" });
    async setLocalDescription() {}
    async setRemoteDescription() {}
    getStats = async () => new Map();
    close() {}
  }
  const webrtc = { RTCPeerConnection: Peer, mediaDevices: { getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track], release() {} }) } } as never;
  const negotiate = async () => ({ id: "s", kind: "webrtc" as const, sdp: "v=0" });
  const rtc = new WebRTCTransport(webrtc, negotiate, async () => "", async () => {});
  await rtc.start();
  channelOpen();

  const watchSent: Record<string, unknown>[] = [];
  let watchMessage: (text: string) => void = () => {};
  let watchState: (state: "open") => void = () => {};
  const off = { remove() {} };
  const rtcOf = { sessionId: "w", start: async () => "v=0", answer: async () => {}, send: (data: string) => void watchSent.push(JSON.parse(data)), input() {}, flush() {}, end: async () => {}, onMessage: (fn: never) => ((watchMessage = fn), off), onState: (fn: never) => ((watchState = fn), off), onLevel: () => off, onInterrupted: () => off };
  const watch = new WatchRTCTransport(rtcOf, negotiate, async () => "");
  await watch.start();
  assert.equal(await watch.tell("too early", about()), false, "kept, and tried again later");
  watchState("open");

  for (const [transport, sent, receive] of [
    [socket, h.sent, h.receive],
    [rtc, rtcSent, (event: unknown) => message({ data: JSON.stringify(event) })],
    [watch, watchSent, (event: unknown) => watchMessage(JSON.stringify(event))],
  ] as [LiveTransport, Record<string, unknown>[], (event: unknown) => void][]) {
    const lines = heardLines(transport);
    receive({ type: "response.created", response: { id: "r1" } });
    assert.equal(await transport.tell(UPDATE + " Pip has finished.", about("run-7")), true);
    assert.equal(update(sent), 1);
    assert.equal(asked(sent), 0, "never over the voice");
    receive({ type: "response.output_audio_transcript.done", item_id: "b1", transcript: "Still talking." });
    receive({ type: "response.done", response: { id: "r1", status: "completed", output: [] } });
    assert.equal(asked(sent), 1);
    receive({ type: "response.created", response: { id: "r2" } });
    receive({ type: "response.output_audio_transcript.done", item_id: "b2", transcript: "It is done." });
    assert.deepEqual(lines.map((line) => [line.text, line.reads]), [["Still talking.", undefined], ["It is done.", "run-7"]]);
    transport.end();
    assert.equal(await transport.tell("after", about()), false);
  }
  const codex = new WebRTCTransport(webrtc, negotiate, async () => "", async () => {}, undefined, "codex");
  await codex.start();
  assert.equal(await codex.tell("x", about()), false, "its computer tells a ChatGPT voice");
  codex.end();
});

// ---- Talk by turns

/** Talk with a microphone and a reading voice the test plays: `say(text)` is one turn of the person's speech. */
function talkRoom(speakUpdates = false, tiny?: typeof import("../src/features/voice/tinyAsr").tinyListen) {
  const live = { streams: { c: "" } };
  const chat = { runs: [] as CallRun[], messages: [] as CallMessage[], asks: [] as { id: string; kind: string; title: string }[], queued: [] as { id: string; text: string }[] };
  const listeners = new Set<() => void>();
  const spoken: string[] = [];
  const order: string[] = [];
  const sent: string[] = [];
  let handlers: { onText(text: string, final: boolean): void; ended(): void } | null = null;
  const speaking = create<{ id: string | null }>(() => ({ id: null }));
  let onSend = (_text: string) => {};
  const working = () => chat.runs.find((run) => run.status === "Working");
  const access = {
    name: "Pip",
    read: () => ({ busy: !!working(), run: working(), steerable: true, from: 0, ...chat }),
    send: async (text: string) => (sent.push(text), onSend(text), { delivery: "steer" }),
    stop: async () => {},
    mine: () => true,
    tag: () => ({ clientMessageId: "mine" }),
    follow: (fn: () => void) => (listeners.add(fn), () => void listeners.delete(fn)),
  };
  const talk = phoneModule("../src/features/voice/talk", {
    "react-native": { AppState: { addEventListener: () => ({ remove() {} }) } },
    "./prefs": { usePhoneVoice: { getState: () => ({ speakUpdates, tiny: tiny ? "en" : "" }) } },
    "@/state/chatPrefs": { useChatPrefs: { getState: () => ({ updates: true, work: "lines" }) } },
    "@/state/link": { holdBackgroundLink: () => () => {} },
    "@/state/store": { showToast() {}, useApp: create(() => ({ texts: { c: { get stream() { return live.streams.c; } } }, parts: { live, chats: [{ id: "c", botId: "pip" }] } })) },
    "./chatAccess": { chatAccess: () => access },
    "./dictation": {
      canListen: () => true,
      listen: tiny ? (given: Parameters<typeof tiny>[1]) => tiny("en", given) : async (given: NonNullable<typeof handlers>) => {
        handlers = given;
        order.push("listen");
        const end = () => {
          if (handlers === given) handlers = null;
          given.ended();
        };
        return { stop: end, cancel: end };
      },
    },
    "./state": { isVoiceHostActive: () => true, resolveVoiceHost: () => "host", sttProviderFor: () => "device" },
    "./tts": {
      useSpeakingNow: speaking,
      stopSpeech: () => speaking.setState({ id: null }),
      speakText: (id: string, text: string) => {
        assert.equal(handlers, null, "the microphone is closed while the bot reads");
        spoken.push(text);
        order.push("read");
        speaking.setState({ id });
        setTimeout(() => speaking.setState({ id: null }), 5);
      },
    },
    "./workingSound": { talkWorkingSound: { start() {}, stop: async () => {} }, phoneWorkingLevel: () => "off" },
  });
  return {
    chat, spoken, order, sent, talk, listeners, live,
    listening: () => !!handlers,
    set: (change: () => void) => (change(), listeners.forEach((fn) => fn())),
    onSend: (fn: (text: string) => void) => (onSend = fn),
    begin: (text: string) => handlers!.onText(text, false),
    async say(text: string) {
      await until("the phone to listen", () => handlers);
      const now = handlers!;
      now.onText(text, true);
      now.ended();
      if (handlers === now) handlers = null;
    },
  };
}

test("Talk by turns, started mid-turn: status at once, the result between turns and never over the person", async () => {
  const room = talkRoom();
  room.chat.runs.push({ id: "r0", status: "Working", title: "Count the seedlings", time: 1 });
  room.chat.messages.push({ role: "user", text: "Count the seedlings", runId: "r0" });
  room.talk.startTalk("c", "pip");
  await room.say("How's it going?");
  await until("the status", () => room.spoken.length === 1);
  assert.match(room.spoken[0]!, /^I'm working on your request: "Count the seedlings"/);
  assert.deepEqual(room.sent, []);

  // The person has begun to speak when the work finishes: their turn ends first.
  await until("listening again", room.listening);
  room.begin("Also");
  room.set(() => {
    room.chat.messages.push({ role: "assistant", text: "There are 42.", runId: "r0" });
    room.chat.runs[0]!.status = "Completed";
  });
  await wait(100);
  assert.equal(room.spoken.length, 1, "not over the person");
  room.onSend((text) =>
    room.set(() => {
      room.chat.runs.unshift({ id: "r1", status: "Completed", time: 2 });
      room.chat.messages.push({ role: "user", text, runId: "r1" }, { role: "assistant", text: "Watered.", runId: "r1" });
    }),
  );
  await room.say("Also water them");
  await until("both", () => room.spoken.join(" ").includes("Watered."));
  assert.deepEqual(room.sent, ["Also water them"]);
  assert.equal(room.spoken.join(" ").split("There are 42.").length - 1, 1, "the result is said once");

  // An approval interrupts an empty microphone, and the talk goes on.
  await until("listening again", room.listening);
  room.set(() => {
    room.chat.runs.unshift({ id: "r2", status: "Working", childOf: "r1", time: 3 });
    room.chat.asks.push({ id: "a", kind: "permission", title: "Open the shed" });
  });
  await until("the approval", () => room.spoken.at(-1)?.includes("I need your approval"));
  await until("listening again", room.listening);
  room.talk.endTalk();
  assert.equal(room.listeners.size, 0);
  assert.equal(room.chat.runs[0]!.status, "Working", "ending the talk stops nothing");
});

test("Talk by turns: Stop on the screen ends the wait, and the phone listens again", async () => {
  const room = talkRoom();
  room.onSend((text) =>
    room.set(() => {
      room.chat.runs.unshift({ id: "r1", status: "Working", time: 2 });
      room.chat.messages.push({ role: "user", text, runId: "r1" });
    }),
  );
  room.talk.startTalk("c", "pip");
  await room.say("Dig the bed");
  await until("the turn", () => room.chat.runs.length === 1);
  await wait(50);
  room.set(() => void (room.chat.runs[0]!.status = "Stopped"));
  await until("a word", () => room.spoken.length === 1);
  assert.equal(room.spoken[0], "I was stopped before it finished.");
  await until("listening again", room.listening);
  room.talk.endTalk();
});

// ---- The link

test("the link gives the new tools only to a client that asks, tells every voice what is under way, and hides the owner's approvals from a member", async () => {
  const backend = new MockBackend({ speed: 0.05 });
  const link = new LinkHost({ relay: false, dir: mkdtempSync(join(tmpdir(), "voice-call-")), backend, port: 0 }) as any;
  const asked: any[] = [];
  link.voice.live = async (input: any) => (asked.push(input), { id: "live-1", kind: "webrtc", sdp: "v=0" });
  try {
    const chat = (backend.snapshot().chats as any[]).find((item) => item.id === "chat-blog");
    const open = (options = {}) => link.liveVoice({ chatId: chat.id, botId: chat.botId, provider: "openai", sdp: "v=0", ...options });
    const names = (session: any) => session.tools.map((tool: any) => tool.name);
    assert.deepEqual(names(await open()), ["ask_bot"], "an older phone runs one tool");
    assert.doesNotMatch(asked[0].instructions, /bot_status/);
    assert.match(asked[0].instructions, /A message that starts with \[Botkins update\]/);
    assert.deepEqual(names(await open({ call: true, delivery: "queue" })), ["ask_bot", "bot_status", "stop_bot"]);
    assert.match(asked[1].instructions, /call bot_status/);
    assert.equal(asked[1].about.delivery, "queue");
    assert.deepEqual(names(await open({ provider: "codex" })), ["ask_bot", "bot_status", "stop_bot"], "the computer runs a ChatGPT voice's tools");
    await assert.rejects(open({ delivery: "loudly" }), /isn't known/);
  } finally {
    await link.stop();
  }
  const state = { streams: { c: "" }, requests: [{ id: "a", chatId: "c", kind: "permission", title: "Pay 12 dollars" }, { id: "q", chatId: "c", kind: "question", title: "Which day?" }] };
  assert.deepEqual(snapshotOfState(state, { id: "c" }).asks.map((ask) => ask.title), ["Pay 12 dollars", "Which day?"]);
  assert.deepEqual(snapshotOfState(state, { id: "c" }, { member: true }).asks, [{ id: "a", kind: "permission", owner: true }, { id: "q", kind: "question", title: "Which day?" }]);
  assert.equal(VOICE_CALL, "voice-call-v1");
});

for (const enabled of [false, true]) test("Talk speaks visible interim updates only when enabled: " + enabled, async () => {
  const room = talkRoom(enabled);
  room.talk.startTalk("c", "pip");
  try {
    room.onSend(text => room.set(() => {
      room.chat.messages.push({ role: "user", text, runId: "new", clientMessageId: "mine" });
      room.chat.runs.push({ id: "new", status: "Working" });
      room.live.streams.c = "Checking. An unfinished";
    }));
    await room.say("Check this");
    await until("one submission", () => room.sent.length === 1);
    if (enabled) await until("first sentence", () => room.spoken.length === 1);
    room.set(() => {
      room.live.streams.c = "";
      room.chat.messages.push({ role: "assistant", text: "Checking.", runId: "new", interim: true });
    });
    room.set(() => {
      room.chat.messages.push({ role: "assistant", text: "Finished.", runId: "new" });
      room.chat.runs[0]!.status = "Completed";
    });
    await until("final answer", room.listening);
    assert.deepEqual(room.spoken, enabled ? ["Checking.", "Finished."] : ["Finished."]);
    assert.deepEqual(room.sent, ["Check this"]);
  } finally { room.talk.endTalk(); }
});

for (const platform of ["ios", "android"] as const) test("TinyASR " + platform + " endpoint submits once, after the mic closes, then listens again", async () => {
  const listeners = new Map<string, (event: unknown) => void>();
  let starts = 0, stops = 0, finals = 0;
  const state = { currentState: "active", addEventListener: (name: string, listener: (event: unknown) => void) => {
    listeners.set(name, listener);
    return { remove: () => listeners.delete(name) };
  } };
  const device = {
    available: true, start: async () => { starts++; }, stop: async () => { stops++; },
    addListener: state.addEventListener,
    async request(payload: string) {
      const { op, pcm } = JSON.parse(payload);
      if (op === "push") return JSON.stringify({ text: "A changing guess", endpoint: pcm === "end" });
      if (op === "finish") {
        assert.equal(stops, 1);
        finals++;
        return JSON.stringify({ text: "Final words." });
      }
      return "{}";
    },
  };
  const tiny = phoneModule("../src/features/voice/tinyAsr", {
    "react-native": { AppState: state, Platform: { OS: platform } },
    "expo-router": { router: { push: assert.fail } },
    "expo-modules-core": { requireOptionalNativeModule: () => device },
    "./native": { audioModule: () => ({ getRecordingPermissionsAsync: async () => ({ granted: true }), requestRecordingPermissionsAsync: assert.fail }), duplexAudio: () => device },
    "@/state/store": { showToast: assert.fail },
  }, platform);
  const room = talkRoom(false, tiny.tinyListen);
  room.onSend(text => room.set(() => {
    room.chat.messages.push({ role: "user", text, runId: "new", clientMessageId: "mine" });
    room.chat.runs.push({ id: "new", status: "Working" });
  }));
  room.talk.startTalk("c", "pip");
  try {
    await until("microphone", () => starts === 1);
    const emit = (data: string) => listeners.get("frame")?.({ data, level: 0.7 });
    emit("speech");
    await until("preview", () => room.talk.useTalk.getState().heard === "A changing guess");
    assert.deepEqual(room.sent, []);
    emit("end"); emit("end");
    await until("one send", () => room.sent.length);
    assert.equal(stops, 1);
    assert.equal(finals, 1);
    assert.deepEqual(room.sent, ["Final words."]);
    room.set(() => {
      room.chat.messages.push({ role: "assistant", text: "Received.", runId: "new" });
      room.chat.runs[0]!.status = "Completed";
    });
    await until("listening after playback", () => starts === 2);
    assert.deepEqual(room.spoken, ["Received."]);
    listeners.get("change")?.("background");
    await until("background stop", () => stops === 2);
    assert.equal(finals, 1);
    assert.deepEqual(room.sent, ["Final words."]);
  } finally { room.talk.endTalk(); }
});
