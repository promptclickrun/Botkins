// A late answer on a Watch call: it is told to the voice in time, and its sound reaches the speaker whole.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { type CallMessage, type CallRun, VoiceCall } from "../link-host/voice-call.mjs";
import { serializePushDiagnosticReport, voiceTraceSummary } from "../src/features/settings/pushDiagnostics";
import { GeminiTransport } from "../src/features/voice/live/gemini";
import { clearVoiceTrace, traceVoice, voiceTrace } from "../src/features/voice/live/trace";
import { type DuplexLike, LEVEL_LOST_MS, type LiveTransport, type SocketLike, UNSPOKEN_MS, type WatchRtcLike } from "../src/features/voice/live/types";
import { WatchRTCTransport } from "../src/features/voice/live/watch-rtc";

type Events = Record<string, unknown>[];
type Rig = {
  transport: LiveTransport;
  start(): Promise<void>;
  sent: Events;
  asks(): void;
  /** The voice says "still working on it", and the level that says it stopped is lost. */
  speaksAndLosesTheEnd(): void;
  told(): number;
};
const ANSWER = "Here is the news.";
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const step = async (t: TestContext, ms: number) => { for (let i = 0; i < ms; i += 50) { t.mock.timers.tick(50); await flush(); } };

function gemini(run: (args: Record<string, unknown>) => Promise<string>): Rig & { receive(message: unknown): void; output(level: number): void } {
  const listeners: Record<string, Set<(event: never) => void>> = { frame: new Set(), output: new Set(), interrupted: new Set() };
  const audio = {
    noEchoCancel: true, start: async () => {}, play() {}, flush() {}, setMuted() {}, setSpeaker() {}, stop: async () => {},
    addListener: (name: string, listener: (event: never) => void) => (listeners[name]!.add(listener), { remove: () => void listeners[name]!.delete(listener) }),
  } as DuplexLike;
  const sent: Events = [];
  const socket: SocketLike = { readyState: 0, send: (data) => void sent.push(JSON.parse(data)), close() {}, onopen: null, onmessage: null, onerror: null, onclose: null };
  const receive = (message: unknown) => socket.onmessage?.({ data: JSON.stringify(message) });
  const output = (level: number) => listeners.output!.forEach((listener) => listener({ level } as never));
  const transport = new GeminiTransport({ url: "wss://x", setup: { setup: {} }, input: { sampleRate: 16000 }, output: { sampleRate: 24000 } }, audio, () => socket, (_name, args) => run(args));
  return {
    transport, sent, receive, output,
    async start() {
      const started = transport.start();
      (socket as { readyState: number }).readyState = 1;
      socket.onopen?.();
      receive({ setupComplete: {} });
      await started;
    },
    asks() {
      receive({ serverContent: { inputTranscription: { text: "Check the news" } } });
      receive({ toolCall: { functionCalls: [{ id: "f1", name: "ask_bot", args: { message: "Check the news" } }] } });
    },
    speaksAndLosesTheEnd() {
      // A last piece of the person's words, written down late and never ended.
      receive({ serverContent: { inputTranscription: { text: "." } } });
      receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "AAAA" } }] }, turnComplete: false } });
      output(0.4);
    },
    told: () => sent.filter((message) => ("clientContent" in message || "toolResponse" in message) && JSON.stringify(message).includes(ANSWER)).length,
  };
}

function rtc(run: (args: Record<string, unknown>) => Promise<string>): Rig {
  const on: Record<string, (value: never) => void> = {};
  const listen = (name: string) => (listener: (value: never) => void) => ((on[name] = listener), { remove() {} });
  const sent: Events = [];
  const watch = {
    sessionId: "watch", start: async () => "v=0", answer: async () => {}, send: (event: string) => void sent.push(JSON.parse(event)), input() {}, flush() {}, end: async () => {},
    onMessage: listen("message"), onState: listen("state"), onLevel: listen("level"), onInterrupted: listen("interrupted"),
  } as unknown as WatchRtcLike;
  const say = (event: Record<string, unknown>) => on.message!(JSON.stringify(event) as never);
  const transport = new WatchRTCTransport(watch, async () => ({ id: "s", kind: "webrtc", sdp: "v=0" }), (_name, args) => run(args));
  return {
    transport, sent,
    async start() {
      await transport.start();
      on.state!("open" as never);
    },
    asks() {
      say({ type: "response.created", response: { id: "r1" } });
      say({ type: "response.function_call_arguments.done", response_id: "r1", item_id: "i1", call_id: "c1", name: "ask_bot", arguments: JSON.stringify({ message: "Check the news" }) });
      say({ type: "response.done", response: { id: "r1", status: "completed", output: [{ type: "function_call", id: "i1", call_id: "c1", name: "ask_bot", arguments: JSON.stringify({ message: "Check the news" }) }] } });
    },
    speaksAndLosesTheEnd: () => on.level!({ mic: 0, output: 0.4 } as never),
    told: () => sent.filter((message) => message.type === "conversation.item.create" && JSON.stringify(message).includes(ANSWER)).length,
  };
}

for (const [name, make, waitMs] of [["Gemini", gemini, 12_000], ["WebRTC", rtc, 45_000]] as const)
  for (const seconds of [5, 11, 13, 20, 30, 60])
    test(`${name}: an answer after ${seconds} s is told once, within 8 s, though the Watch lost the end of the last sound`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
      const runs: CallRun[] = [];
      const messages: CallMessage[] = [];
      let work!: VoiceCall;
      const rig = make((args) => work.ask(String(args.message), { voiceId: "v1" }));
      work = new VoiceCall({
        name: "Pip", mine: () => true, waitMs, stop: async () => {}, tell: (text, about) => rig.transport.tell(text, about),
        read: () => ({ busy: runs[0]?.status === "Working", run: runs[0], runs, messages, from: 0, asks: [], queued: [] }) as never,
        send: async (text, key) => {
          runs.push({ id: "r1", status: "Working", time: Date.now() } as CallRun);
          messages.push({ role: "user", text, runId: "r1", ...key } as CallMessage);
          return { delivery: "steer" } as never;
        },
      });
      work.begin();
      await rig.start();
      rig.asks();
      await step(t, 500);
      const late = seconds * 1000 > waitMs;
      await step(t, late ? waitMs - 400 : seconds * 1000 - 500);
      if (late) {
        rig.speaksAndLosesTheEnd();
        await step(t, seconds * 1000 - waitMs - 100);
      }
      assert.equal(rig.told(), 0);
      runs[0] = { id: "r1", status: "Completed", time: 1 } as CallRun;
      messages.push({ role: "assistant", text: ANSWER, runId: "r1" } as CallMessage);
      work.changed();
      await step(t, 8000);
      assert.equal(rig.told(), 1);
      rig.transport.end();
      work.end();
    });

test("the voice that stays silent after an answer is told it once more, and not when it spoke or the person did", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const about = { runId: "r1", wanted: () => true };
  for (const [after, times] of [["silence", 2], ["voice", 1], ["person", 1]] as const) {
    const rig = gemini(async () => "");
    await rig.start();
    const took = rig.transport.tell(ANSWER, about);
    await step(t, 500);
    assert.equal(await took, true);
    if (after === "voice") rig.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "AAAA" } }] } } });
    if (after === "person") rig.receive({ serverContent: { inputTranscription: { text: "Wait", finished: true } } });
    await step(t, UNSPOKEN_MS * 3);
    assert.equal(rig.told(), times, after);
    rig.transport.end();
  }
});

test("a lost last level ends the speaking state, and a long queued answer is not cut short by it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const rig = gemini(async () => "");
  await rig.start();
  // Six seconds of sound, sent at once.
  rig.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(24_000 * 2 * 6).toString("base64") } }] } } });
  rig.output(0.4);
  await step(t, 5000);
  assert.equal(rig.transport.status, "speaking");
  await step(t, 1000 + LEVEL_LOST_MS + 1000);
  assert.equal(rig.transport.status, "listening");
  rig.transport.end();
});

test("the trace of a call keeps names and numbers, never text", () => {
  clearVoiceTrace();
  assert.match(voiceTraceSummary(voiceTrace()), /Nothing recorded/);
  traceVoice("answer-told", 12.4);
  traceVoice("Your doctor said yes", 1);
  traceVoice("watch-heard", undefined, 5000);
  assert.deepEqual(voiceTrace().map(({ event, value }) => [event, value]), [["answer-told", 12], ["watch-heard", undefined]]);
  assert.ok(voiceTrace()[0]!.at > voiceTrace()[1]!.at, "a step the Watch reports late has its own time");
  for (let i = 0; i < 500; i++) traceVoice("sound-on");
  assert.equal(voiceTrace().length, 400);
  assert.equal(JSON.parse(serializePushDiagnosticReport({ ranAt: 1 } as never, voiceTrace())).voice.length, 400);
  clearVoiceTrace();
});

const swiftReady = process.platform === "darwin" && (() => {
  try { execFileSync("swiftc", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
})();
test("the bot's sound: order, limit, interrupt, a lost packet and an older app", { skip: !swiftReady && "needs swiftc on a Mac" }, () => {
  const out = mkdtempSync(join(tmpdir(), "botkins-watch-audio-"));
  try {
    const binary = join(out, "check");
    execFileSync("swiftc", ["-o", binary, ...["modules/botkins-watch/ios/WatchAudioOutbox.swift", "targets/watch/WatchAudioInbox.swift", "tests/fixtures/watch-audio/main.swift"].map((file) => join(__dirname, "..", file))]);
    assert.equal(execFileSync(binary, { encoding: "utf8" }).trim(), "ok");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
