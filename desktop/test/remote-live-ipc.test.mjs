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
import { scopeId } from "../desktop/unified-hosts.mjs";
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
  // Where each computer's speech to text sends a recording now; a test changes it on the computer, not in the client's cache.
  const destinations = { "host-a": { provider: "openai", target: "https://api.openai.com" }, "host-b": { provider: "openai", target: "https://api.openai.com" } };
  const uploads = [];
  // This computer's own speech to text, which the window's local calls reach (desktop/runtime.mjs, link/voice.mjs).
  const here = { destination: { provider: "openai", target: "https://api.openai.com" } };
  const voices = voice ?? { "host-a": { live: { provider: "gemini" }, stt: { provider: "openai" } }, "host-b": { live: { provider: "gemini" }, stt: { provider: "openai" } } };
  class StubClient {
    constructor(pairing, options) {
      Object.assign(this, { pairing, options });
    }
    start() {
      const id = this.pairing.serverId;
      setImmediate(() => {
        this.options.onParts?.({ meta: { name: this.pairing.name, version: "9.9.9", capabilities: ["live-endpoint-v1", "voice-v1", "stt-destination-v1"] }, bots: [{ id: "pip", name: "Pip" }], chats: [{ id: CHAT, botId: "pip", title: "Same id on " + id }], voice: voices[id] });
        this.options.onState?.("online");
      });
    }
    stop() {}
    wake() {}
    watch() {}
    async call(method, ...args) {
      sent.push({ host: this.pairing.serverId, method, args });
      if (method === "link.voice.live") return live[this.pairing.serverId];
      // The stand-in computer's speech to text, as its link answers (stt-destination-v1): what it sends to now, and a send
      // bound to another destination is refused here, before any adapter, as link/voice.mjs does.
      if (method === "link.voice.sttDestination") return destinations[this.pairing.serverId];
      if (method === "link.voice.transcribe") {
        const now = destinations[this.pairing.serverId];
        const { expect } = args[0];
        if (!expect || expect.provider !== now.provider || expect.target !== now.target) throw new Error("Speech to text changed in Settings › Voice while you spoke, so the recording wasn't sent. Try again.");
        uploads.push({ host: this.pairing.serverId, to: now.target });
        return { text: "heard on " + this.pairing.serverId };
      }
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
    local: async (name, args) => {
      if (name === "beginDictation") return { handle: "local:" + crypto.randomUUID(), destination: here.destination };
      local.push([name, args]);
      if (name === "transcribe") {
        const expect = args[3]?.expect;
        if (!expect || expect.provider !== here.destination.provider || expect.target !== here.destination.target) throw new Error("Speech to text changed in Settings › Voice while you spoke, so the recording wasn't sent. Try again.");
        uploads.push({ host: "here", to: here.destination.target });
        return { text: "heard here" };
      }
      return { id: "local-voice", kind: "gemini-ws" };
    },
  });
  // As the renderer does: the view's generation, read when the person clicks, goes with the first step.
  const view = () => remote.selection;
  const ipc = async (name, ...args) => {
    const answer = await window.call(name, args);
    assert.ok(answer.handled, name + " is answered here");
    return answer.value;
  };
  const use = async (id) => {
    remote.use(id);
    if (id) await until(id + " online", () => remote.state === "online" && remote.inUse()?.id === id);
  };
  return { remote, sent, told, posted, local, ipc, use, view, destinations, uploads, here };
}
const toB = (sent) => sent.filter((s) => s.host === "host-b");

test("plan decisions stay on the rendered computer and ignore late results after switching", async () => {
  const sent = [];
  const remote = {
    selection: 3, isUnified: () => true, inUse: () => null,
    bindHost: id => ({ capabilities: ["chat-plan-v1"], still: () => true, call: (_, args) => { sent.push([id, ...args]); return "saved"; } }),
  };
  const view = remoteWindow({ remote, host: { window: {} }, local: () => assert.fail("not local") });
  const request = { name: "plan_save" };
  const guard = { selection: 3, unified: true, hostId: "other" };
  const save = () => view.call("chat.a2uiAction", [scopeId("other", "chat"), request, guard]);
  assert.deepEqual(await save(), { handled: true, value: "saved" });
  assert.deepEqual(sent, [["other", "chat", request]]);
  await assert.rejects(view.call("chat.a2uiAction", ["chat", { name: "plan_accept" }, guard]), /changed/);
  const late = save();
  remote.selection++;
  await assert.rejects(late, /changed/);
  await assert.rejects(save(), /changed/);
  assert.equal(sent.length, 2);
});

test("Markdown saves use only the open file's computer, even if the text looks like a scoped ID", async () => {
  const writes = [];
  const remote = {
    selection: 4, isUnified: () => true, inUse: () => null,
    bindHost: id => ({ capabilities: ["markdown-files-v1"], still: () => true, call: (name, args) => writes.push([id, name, ...args]) }),
  };
  const view = remoteWindow({ remote, host: { window: {} }, local: () => assert.fail("not local") });
  const body = { version: "first", markdown: scopeId("another", "example") };
  const guard = { selection: 4, unified: true, hostId: "original" };
  const save = () => view.call("artifacts.saveMarkdown", [scopeId("original", "doc"), body, guard]);
  await save();
  remote.selection++;
  await assert.rejects(save(), /changed/);
  assert.deepEqual(writes, [["original", "artifacts.saveMarkdown", "doc", body]]);
});

test("a guarded Markdown download cannot search other computers when the local file is gone", async () => {
  const remote = { selection: 4, isUnified: () => true, inUse: () => null, bindHost: () => assert.fail("wrong host") };
  const view = remoteWindow({ remote, host: { window: {} }, local: (name, args) => {
    assert.equal(name, "artifacts.read");
    assert.equal(args[0], "/notes.md");
    throw new Error("File gone");
  } });
  const guard = { selection: 4, unified: true, hostId: "local" };
  await assert.rejects(view.call("artifacts.read", ["/notes.md", { offset: 0, length: 1 }, guard]), /File gone/);
  await assert.rejects(view.call("artifacts.read", ["/notes.md", { offset: 0, length: 1 }, { ...guard, hostId: "another" }]), /changed/);
});

test("a Settings speech sample cannot follow a switch to another single computer", async () => {
  const sent = [];
  let selected = "a";
  const remote = {
    inUse: () => selected ? { id: selected } : null,
    isUnified: () => false,
    call: (name, args) => sent.push([selected, name, args]),
  };
  const view = remoteWindow({ remote, host: { window: {} }, local: (name, args) => sent.push(["local", name, args]) });
  const sample = (hostId) => view.call("speak", ["Example", { hostId, speed: 1 }]);
  await sample("a");
  selected = "b";
  await assert.rejects(sample("a"), /computer/i);
  selected = null;
  await assert.rejects(sample("a"), /computer/i);
  await sample("local");
  assert.deepEqual(sent, [["a", "speak", ["Example", { speed: 1 }]], ["local", "speak", ["Example", { speed: 1 }]]]);
});

test("unified live preview prepares the local window and keeps the offer, speech and stop on the bot's host", async () => {
  const peers = [], sent = [];
  const remote = {
    inUse: () => null, isUnified: () => true,
    bindHost: (id) => ({ call: async (method, [options]) => {
      sent.push([id, method, options]);
      if (options.sdp === "failed") throw new Error("Offer failed");
      return options.sdp ? { kind: "webrtc", id: "session" } : { ok: true };
    } }),
  };
  const view = remoteWindow({ remote, host: { window: { peerToPeer: (on) => peers.push(on) } }, local: () => assert.fail("not a local preview") });
  const preview = (options, selected = "r") => view.call("previewLiveVoice", [options], selected);
  const botId = "rh~s~b";
  await preview({ prepare: true, botId });
  assert.deepEqual(peers, [true]);
  assert.deepEqual(sent, []);
  await preview({ sdp: "offer", botId });
  await preview({ id: "session", say: "sample" }, "local");
  await preview({ id: "session", stop: true });
  assert.deepEqual(sent, [
    ["s", "previewLiveVoice", { sdp: "offer", botId: "b" }],
    ["s", "previewLiveVoice", { id: "session", say: "sample" }],
    ["s", "previewLiveVoice", { id: "session", stop: true }],
  ]);
  await preview({ prepare: true });
  await assert.rejects(preview({ sdp: "failed" }), /Offer failed/);
  assert.deepEqual(peers, [true, false, true, false]);
});

test("a live call bound on A is never started on B: a switch while the microphone opens cancels it, and B gets nothing", { timeout: 15_000 }, async (t) => {
  const c = computers(t);
  await c.use("host-a");
  // src/voice.ts LiveCall.start: bind first, then the (slow) microphone, then the start with its handle.
  const { handle } = await c.ipc("beginLiveVoice", CHAT, { provider: "gemini", selection: c.view() });
  await c.use("host-b");
  await new Promise((resolve) => setTimeout(resolve, 30)); // the microphone and the offer take a moment
  await assert.rejects(c.ipc("startLiveVoice", CHAT, { handle }), (error) => [SWITCHED, PENDING_GONE].includes(error.message));
  assert.deepEqual(toB(c.sent), [], "no session, audio or offer reached B");
  assert.deepEqual(c.sent.filter((s) => s.method === "link.voice.live"), [], "no session was started anywhere");
  // A WebRTC start the same way: the offer reaches no one.
  await c.use("host-a");
  const second = await c.ipc("beginLiveVoice", CHAT, { provider: "gemini", selection: c.view() });
  await c.use("host-b");
  await assert.rejects(c.ipc("startLiveVoice", CHAT, { handle: second.handle, sdp: "v=0\r\noffer" }));
  assert.deepEqual(c.posted, []);
  assert.deepEqual(toB(c.sent), []);
});

test("a call begun on this computer never starts on a computer chosen while its microphone opened", { timeout: 15_000 }, async (t) => {
  const c = computers(t);
  const { handle } = await c.ipc("beginLiveVoice", CHAT, { provider: "gemini", selection: c.view() });
  assert.match(handle, /^local:/);
  await c.use("host-b");
  await assert.rejects(c.ipc("startLiveVoice", CHAT, { handle }), { message: SWITCHED });
  assert.deepEqual(c.sent, []);
  assert.deepEqual(c.local, [], "nor here: the window has moved on");
  // Without a switch it goes on here, with the handle taken off.
  await c.use(null);
  const again = await c.ipc("beginLiveVoice", CHAT, { provider: "gemini", selection: c.view() });
  await c.ipc("startLiveVoice", CHAT, { handle: again.handle });
  assert.deepEqual(c.local, [["startLiveVoice", [CHAT, {}]]]);
});

test("with no switch the call starts on A, and a valid session of another provider opens no connection", { timeout: 15_000 }, async (t) => {
  const ok = computers(t);
  await ok.use("host-a");
  const { handle } = await ok.ipc("beginLiveVoice", CHAT, { provider: "gemini", selection: ok.view() });
  const session = await ok.ipc("startLiveVoice", CHAT, { handle });
  assert.equal(session.id, "voice-A");
  assert.deepEqual(toB(ok.sent), []);
  // A says Gemini, the window chose Gemini, but A hands back a valid OpenAI session: refused, ended on A, no offer posted.
  const odd = computers(t, { live: { "host-a": openai("voice-odd"), "host-b": openai("x") } });
  await odd.use("host-a");
  for (const sdp of [undefined, "v=0\r\noffer"]) {
    const begun = await odd.ipc("beginLiveVoice", CHAT, { provider: "gemini", selection: odd.view() });
    await assert.rejects(odd.ipc("startLiveVoice", CHAT, { handle: begun.handle, ...(sdp && { sdp }) }), { message: NOT_SELECTED });
  }
  assert.deepEqual(odd.posted, []);
  assert.deepEqual(odd.sent.filter((s) => s.method === "link.voice.endLive").map((s) => s.args[0]), ["voice-odd", "voice-odd"]);
  // The window chose OpenAI while A is set to Gemini: refused before anything is asked of A.
  const before = odd.sent.length;
  await assert.rejects(odd.ipc("beginLiveVoice", CHAT, { provider: "openai", selection: odd.view() }), { message: NOT_SELECTED });
  assert.equal(odd.sent.length, before);
});

test("End before start lets go of the binding, and is never routed to another computer", { timeout: 15_000 }, async (t) => {
  const c = computers(t);
  await c.use("host-a");
  const { handle } = await c.ipc("beginLiveVoice", CHAT, { provider: "gemini", selection: c.view() });
  await c.ipc("endLiveVoice", handle);
  await assert.rejects(c.ipc("startLiveVoice", CHAT, { handle }), { message: PENDING_GONE });
  assert.deepEqual(c.sent, [], "an unstarted call has nothing to end on any computer");
});

test("a recording bound on A is not sent after a switch to B, nor after A's speech service changes; with neither it goes to A", { timeout: 15_000 }, async (t) => {
  const c = computers(t);
  await c.use("host-a");
  const audio = new Uint8Array([1, 2, 3]);
  // src/ComposerVoice.tsx: bind, record (a moment), switch, then the send.
  const { handle } = await c.ipc("beginDictation", { provider: "openai", selection: c.view() });
  await c.use("host-b");
  await assert.rejects(c.ipc("transcribe", audio, "webm", "en", { handle }), { message: DICTATION_SWITCHED });
  assert.deepEqual(c.sent.filter((s) => s.method === "link.voice.transcribe"), [], "the recording reached no computer");
  // Bound on this computer, then a switch: not sent here or there.
  await c.use(null);
  const here = await c.ipc("beginDictation", { provider: "openai", selection: c.view() });
  await c.use("host-b");
  await assert.rejects(c.ipc("transcribe", audio, "webm", "en", { handle: here.handle }), { message: DICTATION_SWITCHED });
  assert.deepEqual(c.local, []);
  // No switch: it goes to A, once.
  await c.use("host-a");
  const good = await c.ipc("beginDictation", { provider: "openai", selection: c.view() });
  assert.deepEqual(await c.ipc("transcribe", audio, "webm", "en", { handle: good.handle }), { text: "heard on host-a" });
  await assert.rejects(c.ipc("transcribe", audio, "webm", "en", { handle: good.handle }), { message: DICTATION_SWITCHED }, "a binding is used once");
  assert.deepEqual(c.sent.filter((s) => s.method === "link.voice.transcribe").map((s) => s.host), ["host-a"]);
  assert.deepEqual(toB(c.sent), [], "B was never asked or sent anything");
});

test("a recording goes only to the destination bound when it started: the computer's own state decides, not the client's cache", { timeout: 15_000 }, async (t) => {
  const c = computers(t);
  await c.use("host-a");
  const audio = new Uint8Array([1, 2, 3]);
  // Bound to A's OpenAI; while the person speaks, another of the owner's devices points A's speech to text at a custom
  // service. This window's cached parts of A still say OpenAI; A itself refuses the send before any upload.
  const { handle } = await c.ipc("beginDictation", { provider: "openai", selection: c.view() });
  c.destinations["host-a"] = { provider: "custom", target: "https://speech.example.net" };
  assert.equal(c.remote.parts.voice.stt.provider, "openai", "the client's cache is stale");
  await assert.rejects(c.ipc("transcribe", audio, "webm", "en", { handle }), /changed in Settings › Voice/);
  // Same provider, another address (a custom base URL changed): refused too.
  c.destinations["host-a"] = { provider: "openai", target: "https://api.openai.com" };
  const second = await c.ipc("beginDictation", { provider: "openai", selection: c.view() });
  c.destinations["host-a"] = { provider: "openai", target: "https://proxy.example.org" };
  await assert.rejects(c.ipc("transcribe", audio, "webm", "en", { handle: second.handle }), /changed in Settings › Voice/);
  assert.deepEqual(c.uploads, [], "no recording left for any service");
  // The window chose local recognition, but A sends to a service now: refused before recording starts.
  await assert.rejects(c.ipc("beginDictation", { provider: "local", selection: c.view() }), /switched computers|wasn't sent/);
});

test("on this computer too: a recording begun for one destination is refused after Settings › Voice changes it", { timeout: 15_000 }, async (t) => {
  const c = computers(t);
  const audio = new Uint8Array([1, 2, 3]);
  c.here.destination = { provider: "local", target: "local" };
  const { handle } = await c.ipc("beginDictation", { provider: "local", selection: c.view() });
  c.here.destination = { provider: "openai", target: "https://api.openai.com" };
  await assert.rejects(c.ipc("transcribe", audio, "wav", "en", { handle }), /changed in Settings › Voice/);
  assert.deepEqual(c.uploads, []);
  // Unchanged: it is read here, once.
  c.here.destination = { provider: "local", target: "local" };
  const again = await c.ipc("beginDictation", { provider: "local", selection: c.view() });
  assert.deepEqual(await c.ipc("transcribe", audio, "wav", "en", { handle: again.handle }), { text: "heard here" });
  assert.deepEqual(c.uploads, [{ host: "here", to: "local" }]);
});

test("an older computer that can't hold a recording to its destination is not sent one", { timeout: 15_000 }, async (t) => {
  const c = computers(t);
  await c.use("host-a");
  c.remote.parts.meta = { ...c.remote.parts.meta, capabilities: c.remote.parts.meta.capabilities.filter((x) => x !== "stt-destination-v1") };
  await assert.rejects(c.ipc("beginDictation", { provider: "openai", selection: c.view() }), /^Error: Update .+ to do this from here\.$|^Update .+ to do this from here\.$/);
  await assert.rejects(c.ipc("transcribe", new Uint8Array([1]), "webm", "en"), /wasn't sent/, "and a recording with no binding never goes to another computer");
  assert.deepEqual(c.sent.filter((s) => s.method.startsWith("link.voice")), []);
});

test("a click is bound to the view it was made in: a switch while settings are read or a chat is made refuses the first step", { timeout: 15_000 }, async (t) => {
  const c = computers(t);
  await c.use("host-a");
  // The composer reads the view at the click, then awaits settings and maybe a new chat (delayed here).
  for (const [step, first] of [["live", (view) => c.ipc("beginLiveVoice", CHAT, { provider: "gemini", selection: view })], ["dictation", (view) => c.ipc("beginDictation", { provider: "openai", selection: view })]]) {
    await c.use("host-a");
    const clicked = c.view();
    await new Promise((resolve) => setTimeout(resolve, 20)); // voiceSettings / startChat
    await c.use("host-b");
    await assert.rejects(first(clicked), /switched computers/, step);
    assert.deepEqual(toB(c.sent), [], step + ": nothing reached B");
  }
  // A first step with no view named is refused too.
  await assert.rejects(c.ipc("beginLiveVoice", CHAT, { provider: "gemini" }), /switched computers/);
  // This computer's own view: a switch to A after the click refuses it as well.
  await c.use(null);
  const here = c.view();
  await c.use("host-a");
  await assert.rejects(c.ipc("beginLiveVoice", CHAT, { provider: "gemini", selection: here }), /switched computers/);
  assert.deepEqual(c.sent.filter((s) => s.method === "link.voice.live" || s.method === "link.voice.sttDestination"), []);
});
