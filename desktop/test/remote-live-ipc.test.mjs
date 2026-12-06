// Live voice and dictation through the window's IPC (desktop/remote-window.mjs), on a real RemoteHosts with two stub
// computers, A and B, whose chats have the same id. The window's steps are driven as src/voice.ts and
// src/ComposerVoice.tsx make them: bind (beginLiveVoice / beginDictation) before the microphone opens, a delay for the
// microphone and the offer, then the start or the recording's send with its handle. No real microphone, provider or audio.
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { tempDir } from "./fake-copilot.mjs";
import { RemoteHosts } from "../desktop/remotehosts.mjs";
import { DICTATION_SWITCHED, remoteWindow } from "../desktop/remote-window.mjs";
import { NOT_SELECTED, PENDING_GONE, SWITCHED } from "../desktop/remote-live.mjs";

const CHAT = "chat-same-id";
const until = async (what, check, ms = 5000) => {
  const limit = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > limit) throw new Error("Timed out waiting for " + what);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
const gemini = (id) => ({ id, provider: "gemini", kind: "gemini-ws", url: "wss://generativelanguage.googleapis.com/ws/x?access_token=t", expiresAt: Date.now() + 60_000, setup: {}, input: { sampleRate: 16000 }, output: { sampleRate: 24000 } });
const openai = (id) => ({ id, provider: "openai", kind: "openai-ws", url: "wss://api.openai.com/v1/realtime?model=m", calls: "https://api.openai.com/v1/realtime/calls", token: "ek", expiresAt: Date.now() + 60_000, session: {} });

/** Two stub computers in a real RemoteHosts. `live[host]` is what each answers to link.voice.live; `voice[host]` its voice settings. */
function computers(t, { live = { "host-a": gemini("voice-A"), "host-b": gemini("voice-B") }, voice } = {}) {
  const sent = [];
  const voices = voice ?? { "host-a": { live: { provider: "gemini" }, stt: { provider: "openai" } }, "host-b": { live: { provider: "gemini" }, stt: { provider: "openai" } } };
  class StubClient {
    constructor(pairing, options) {
      Object.assign(this, { pairing, options });
    }
    start() {
      const id = this.pairing.serverId;
      setImmediate(() => {
        this.options.onParts?.({ meta: { name: this.pairing.name, version: "9.9.9", capabilities: ["live-endpoint-v1", "voice-v1"] }, bots: [{ id: "pip", name: "Pip" }], chats: [{ id: CHAT, botId: "pip", title: "Same id on " + id }], voice: voices[id] });
        this.options.onState?.("online");
      });
    }
    stop() {}
    wake() {}
    watch() {}
    async call(method, ...args) {
      sent.push({ host: this.pairing.serverId, method, args });
      if (method === "link.voice.live") return live[this.pairing.serverId];
      if (method === "link.voice.transcribe") return { text: "heard on " + this.pairing.serverId };
      return null;
    }
  }
  const remote = new RemoteHosts({ file: join(tempDir(t), "rh.json"), protect: null, lib: { LinkClient: StubClient }, device: { name: "Laptop", platform: "darwin" } });
  t.after(() => remote.stop());
  for (const [id, name] of [["host-a", "Studio"], ["host-b", "Cloud"]]) remote.adoptPairing({ serverId: id, serverKey: "k", secretKey: "s", hosts: ["127.0.0.1:1"], name }, { name });
  const told = [];
  const posted = [];
  const local = [];
  const window = remoteWindow({
    remote,
    host: {
      dialogs: {},
      paths: { documents: () => tempDir(t) },
      pdf: async () => Buffer.alloc(0),
      fetch: async (url) => (posted.push(url), { ok: true, status: 201, headers: { get: () => null }, text: async () => "v=0\r\nanswer" }),
      window: { peerToPeer() {}, send: (channel, message) => told.push([channel, message]) },
    },
    local: async (name, args) => (local.push([name, args]), name === "transcribe" ? { text: "heard here" } : { id: "local-voice", kind: "gemini-ws" }),
  });
  const ipc = async (name, ...args) => {
    const answer = await window.call(name, args);
    assert.ok(answer.handled, name + " is answered here");
    return answer.value;
  };
  const use = async (id) => {
    remote.use(id);
    if (id) await until(id + " online", () => remote.state === "online" && remote.inUse()?.id === id);
  };
  return { remote, sent, told, posted, local, ipc, use };
}
const toB = (sent) => sent.filter((s) => s.host === "host-b");

test("a live call bound on A is never started on B: a switch while the microphone opens cancels it, and B gets nothing", { timeout: 15_000 }, async (t) => {
  const c = computers(t);
  await c.use("host-a");
  // src/voice.ts LiveCall.start: bind first, then the (slow) microphone, then the start with its handle.
  const { handle } = await c.ipc("beginLiveVoice", CHAT, { provider: "gemini" });
  await c.use("host-b");
  await new Promise((resolve) => setTimeout(resolve, 30)); // the microphone and the offer take a moment
  await assert.rejects(c.ipc("startLiveVoice", CHAT, { handle }), (error) => [SWITCHED, PENDING_GONE].includes(error.message));
  assert.deepEqual(toB(c.sent), [], "no session, audio or offer reached B");
  assert.deepEqual(c.sent.filter((s) => s.method === "link.voice.live"), [], "no session was started anywhere");
  // A WebRTC start the same way: the offer reaches no one.
  await c.use("host-a");
  const second = await c.ipc("beginLiveVoice", CHAT, { provider: "gemini" });
  await c.use("host-b");
  await assert.rejects(c.ipc("startLiveVoice", CHAT, { handle: second.handle, sdp: "v=0\r\noffer" }));
  assert.deepEqual(c.posted, []);
  assert.deepEqual(toB(c.sent), []);
});

test("a call begun on this computer never starts on a computer chosen while its microphone opened", { timeout: 15_000 }, async (t) => {
  const c = computers(t);
  const { handle } = await c.ipc("beginLiveVoice", CHAT, { provider: "gemini" });
  assert.match(handle, /^local:/);
  await c.use("host-b");
  await assert.rejects(c.ipc("startLiveVoice", CHAT, { handle }), { message: SWITCHED });
  assert.deepEqual(c.sent, []);
  assert.deepEqual(c.local, [], "nor here: the window has moved on");
  // Without a switch it goes on here, with the handle taken off.
  await c.use(null);
  const again = await c.ipc("beginLiveVoice", CHAT, { provider: "gemini" });
  await c.ipc("startLiveVoice", CHAT, { handle: again.handle });
  assert.deepEqual(c.local, [["startLiveVoice", [CHAT, {}]]]);
});

test("with no switch the call starts on A, and a valid session of another provider opens no connection", { timeout: 15_000 }, async (t) => {
  const ok = computers(t);
  await ok.use("host-a");
  const { handle } = await ok.ipc("beginLiveVoice", CHAT, { provider: "gemini" });
  const session = await ok.ipc("startLiveVoice", CHAT, { handle });
  assert.equal(session.id, "voice-A");
  assert.deepEqual(toB(ok.sent), []);
  // A says Gemini, the window chose Gemini, but A hands back a valid OpenAI session: refused, ended on A, no offer posted.
  const odd = computers(t, { live: { "host-a": openai("voice-odd"), "host-b": openai("x") } });
  await odd.use("host-a");
  for (const sdp of [undefined, "v=0\r\noffer"]) {
    const begun = await odd.ipc("beginLiveVoice", CHAT, { provider: "gemini" });
    await assert.rejects(odd.ipc("startLiveVoice", CHAT, { handle: begun.handle, ...(sdp && { sdp }) }), { message: NOT_SELECTED });
  }
  assert.deepEqual(odd.posted, []);
  assert.deepEqual(odd.sent.filter((s) => s.method === "link.voice.endLive").map((s) => s.args[0]), ["voice-odd", "voice-odd"]);
  // The window chose OpenAI while A is set to Gemini: refused before anything is asked of A.
  const before = odd.sent.length;
  await assert.rejects(odd.ipc("beginLiveVoice", CHAT, { provider: "openai" }), { message: NOT_SELECTED });
  assert.equal(odd.sent.length, before);
});

test("End before start lets go of the binding, and is never routed to another computer", { timeout: 15_000 }, async (t) => {
  const c = computers(t);
  await c.use("host-a");
  const { handle } = await c.ipc("beginLiveVoice", CHAT, { provider: "gemini" });
  await c.ipc("endLiveVoice", handle);
  await assert.rejects(c.ipc("startLiveVoice", CHAT, { handle }), { message: PENDING_GONE });
  assert.deepEqual(c.sent, [], "an unstarted call has nothing to end on any computer");
});

test("a recording bound on A is not sent after a switch to B, nor after A's speech service changes; with neither it goes to A", { timeout: 15_000 }, async (t) => {
  const c = computers(t);
  await c.use("host-a");
  const audio = new Uint8Array([1, 2, 3]);
  // src/ComposerVoice.tsx: bind, record (a moment), switch, then the send.
  const { handle } = await c.ipc("beginDictation", { provider: "openai" });
  await c.use("host-b");
  await assert.rejects(c.ipc("transcribe", audio, "webm", "en", { handle }), { message: DICTATION_SWITCHED });
  assert.deepEqual(c.sent.filter((s) => s.method === "link.voice.transcribe"), [], "the recording reached no computer");
  // Bound on this computer, then a switch: not sent here or there.
  await c.use(null);
  const here = await c.ipc("beginDictation", { provider: "openai" });
  await c.use("host-b");
  await assert.rejects(c.ipc("transcribe", audio, "webm", "en", { handle: here.handle }), { message: DICTATION_SWITCHED });
  assert.deepEqual(c.local, []);
  // A's chosen service changes while recording: not sent.
  await c.use("host-a");
  const changed = await c.ipc("beginDictation", { provider: "openai" });
  c.remote.parts.voice = { ...c.remote.parts.voice, stt: { provider: "azure" } };
  await assert.rejects(c.ipc("transcribe", audio, "webm", "en", { handle: changed.handle }), { message: DICTATION_SWITCHED });
  c.remote.parts.voice = { ...c.remote.parts.voice, stt: { provider: "openai" } };
  // No switch: it goes to A, once.
  const good = await c.ipc("beginDictation", { provider: "openai" });
  assert.deepEqual(await c.ipc("transcribe", audio, "webm", "en", { handle: good.handle }), { text: "heard on host-a" });
  await assert.rejects(c.ipc("transcribe", audio, "webm", "en", { handle: good.handle }), { message: DICTATION_SWITCHED }, "a binding is used once");
  assert.deepEqual(c.sent.filter((s) => s.method === "link.voice.transcribe").map((s) => s.host), ["host-a"]);
  assert.deepEqual(toB(c.sent), []);
});
