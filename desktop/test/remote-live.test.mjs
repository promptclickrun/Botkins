// Live voice in another computer's chat (desktop/remote-live.mjs, live-endpoints.mjs), on two stub computers whose
// chats have the same id and different, secret words in them. The "provider" is a stub that records everything
// the voice would hear or say. No microphone, no provider, no network.
//
// - A call is bound to one computer and one client from start to end: a switch while it starts, while ask_bot
//   waits, or while the reply settles ends it, and nothing of the other computer's chat reaches the provider.
// - ask_bot's answer is the reply to that request only, found by its voice id and run: an unrelated reply, an
//   older one, or a page that rolled past the request never answer it.
// - Ending a call stops its waits, timers and listeners, tells the window to close the microphone, and tells
//   the computer it is over.
// - Where the audio goes: a session whose provider, kind or address isn't the provider's is refused before any
//   audio leaves, and the WebRTC offer goes from this computer to the provider's own address, never to the computer.
import assert from "node:assert/strict";
import test from "node:test";
import { CODEX_HERE, NEEDS_UPDATE, NOT_SELECTED, PENDING_GONE, SWITCHED, remoteLive } from "../desktop/remote-live.mjs";
import { WRONG_PLACE, checkSession, exchangeOffer, providerAddress } from "../desktop/live-endpoints.mjs";

const SECRET_A = "SENTINEL-A-heron-forty-two";
const SECRET_B = "SENTINEL-B-private-salary-figure";
const CHAT = "chat-same-id";

/** A Gemini session as a computer hands it out. */
const gemini = (id) => ({ id, provider: "gemini", kind: "gemini-ws", url: "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=t", expiresAt: Date.now() + 60_000, setup: {}, input: { sampleRate: 16000 }, output: { sampleRate: 24000 } });
const openai = (id, over = {}) => ({ id, provider: "openai", kind: "openai-ws", url: "wss://api.openai.com/v1/realtime?model=m", calls: "https://api.openai.com/v1/realtime/calls", token: "ek_short", expiresAt: Date.now() + 60_000, session: {}, ...over });

/**
 * Two stub computers, A and B, and a window that uses one at a time. Each holds its own chat (same id) and answers
 * `link.voice.live` with `session(host)`. `bind()` behaves as RemoteHosts.bind: bound to the host in use when called.
 */
function world({ session = (host) => gemini("voice-" + host) } = {}) {
  const hosts = {
    A: { messages: [{ role: "user", text: "earlier" }, { role: "assistant", text: SECRET_A + " old reply", runId: "run-old" }], running: [], asking: false, sent: [], ended: [] },
    B: { messages: [{ role: "assistant", text: SECRET_B, runId: "run-b" }], running: [], asking: false, sent: [], ended: [] },
  };
  let current = "A";
  let epoch = 0;
  const listeners = new Set();
  const changed = () => [...listeners].forEach((fn) => fn());
  const gates = {};
  const bind = () => {
    const hostId = current;
    const mine = epoch;
    const still = () => current === hostId && epoch === mine;
    const h = hosts[hostId];
    return {
      hostId,
      name: "Computer " + hostId,
      still,
      capabilities: ["live-endpoint-v1"],
      call: async (method, args) => {
        if (!still()) throw new Error("You switched computers, so nothing was sent.");
        h.sent.push([method, args]);
        if (gates[method]) await gates[method]();
        if (method === "link.voice.live") return session(hostId);
        if (method === "link.voice.endLive") h.ended.push(args[0]);
        if (method === "send") h.messages.push({ role: "user", text: args[1], voiceId: args[2].voiceId });
        return null;
      },
      chat: (chatId) => (still() && chatId === CHAT ? { botId: "pip", asking: h.asking, running: [...h.running], messages: [...h.messages], delivery: h.delivery, work: workOf(h) } : null),
      follow() {},
      onChange: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
      liveProvider: () => h.provider ?? "gemini",
    };
  };
  const switchTo = (id) => {
    current = id;
    epoch++;
    changed();
  };
  return { hosts, bind, switchTo, changed, gates, listeners };
}
/** The chat as remotehosts.mjs hands it over: a run that was seen and doesn't run any more is over. */
function workOf(h) {
  const ids = (h.seen ??= new Set());
  for (const id of [...h.running, ...h.messages.map((m) => m.runId).filter(Boolean)]) ids.add(id);
  const runs = [...ids].map((id) => ({ id, status: h.running.includes(id) ? "Working" : (h.ended_as ?? "Completed") }));
  return { busy: h.running.length > 0, run: runs.find((run) => run.status === "Working"), runs, messages: [...h.messages], from: 0, asks: h.asking ? [{ id: "ask-1", kind: "permission", title: "Send it" }] : [], queued: h.queued ?? [] };
}
/** The provider: everything the voice is told comes through here. */
function provider() {
  const heard = [];
  return { heard, say: (text) => heard.push(text), saw: (...secrets) => secrets.some((secret) => heard.some((text) => String(text).includes(secret))) };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
/** As the window does it: bind the call (begin, before the microphone), then start it with its handle. */
async function call(live, chat = CHAT, { provider = "gemini", sdp, azureOrigin } = {}) {
  const { handle } = live.begin(chat, { provider, ...(azureOrigin && { azureOrigin }) });
  return live.start(chat, { handle, ...(sdp && { sdp }) });
}

test("ask_bot answers with the reply to that request only: by its voice id and run, never an older or unrelated reply", { timeout: 15_000 }, async () => {
  const w = world();
  const ended = [];
  const live = remoteLive({ bind: w.bind, ended: (id, reason) => ended.push([id, reason]), settleMs: 5 });
  const p = provider();
  const session = await call(live);
  const asked = live.tool(session.id, "ask_bot", { request: "What is the gate code?" });
  await tick();
  const [, [, , { voiceId }]] = w.hosts.A.sent.find(([m]) => m === "send");
  // An unrelated reply arrives first (another run): it is not the answer.
  w.hosts.A.messages.push({ role: "assistant", text: SECRET_A + " unrelated", runId: "run-other" });
  w.changed();
  await new Promise((r) => setTimeout(r, 20));
  // The request is given its run, which works and then replies.
  const heard = w.hosts.A.messages.find((m) => m.voiceId === voiceId);
  heard.runId = "run-1";
  w.hosts.A.running = ["run-1"];
  w.changed();
  w.hosts.A.messages.push({ role: "assistant", text: "Heron forty two.", runId: "run-1" });
  w.changed();
  await new Promise((r) => setTimeout(r, 20));
  w.hosts.A.running = [];
  w.changed();
  p.say(await asked);
  assert.deepEqual(p.heard, ["Heron forty two."]);
  assert.equal(p.saw(SECRET_A + " old", SECRET_A + " unrelated", SECRET_B), false);
  await live.end(session.id);
  assert.equal(w.listeners.size, 0, "no listener is left");
});

test("a message goes by the busy setting shown in the window, and a result from before the call is told once", { timeout: 15_000 }, async () => {
  for (const delivery of ["steer", "queue", "interrupt"]) {
    const w = world();
    const said = [];
    w.hosts.A.delivery = delivery;
    w.hosts.A.running = ["run-0"];
    const live = remoteLive({ bind: w.bind, settleMs: 5, timeoutMs: 40, say: (id, text, about) => (said.push([id, text, about.runId]), true) });
    const session = await call(live);
    assert.match(await live.tool(session.id, "bot_status", {}), /is working/);
    assert.equal(w.hosts.A.sent.filter(([method]) => method === "send").length, 0);
    await live.tool(session.id, "ask_bot", { request: "Use green" });
    assert.equal(w.hosts.A.sent.find(([method]) => method === "send")[1][2].delivery, delivery);
    w.hosts.A.running = [];
    w.hosts.A.messages.push({ role: "assistant", text: "Planned.", runId: "run-0" });
    w.changed();
    w.changed();
    assert.equal(said.length, 1);
    assert.match(said[0][1], /finished the work that was under way.*Planned\.$/);
    assert.equal(said[0][2], "run-0");
    await live.end(session.id);
    assert.equal(w.hosts.A.sent.some(([method]) => method === "stop"), false, "hanging up stops nothing");
    assert.equal(w.listeners.size, 0);
  }
});

test("a reply never comes from position: a page that rolled past the request leaves ask_bot waiting, then 'still working'", { timeout: 15_000 }, async () => {
  const w = world();
  const live = remoteLive({ bind: w.bind, settleMs: 5, timeoutMs: 80 });
  const p = provider();
  const session = await call(live);
  const asked = live.tool(session.id, "ask_bot", { request: "Anything new?" });
  await tick();
  // The chat's page now holds the last 60 messages only: the request scrolled out, and 60 bot lines followed.
  w.hosts.A.messages = Array.from({ length: 60 }, (_, i) => ({ role: "assistant", text: SECRET_A + " line " + i, runId: "run-flood" }));
  w.changed();
  p.say(await asked);
  assert.match(p.heard[0], /still working/);
  assert.equal(p.saw(SECRET_A), false);
  await live.end(session.id);
});

test("a switch while ask_bot waits or while the reply settles ends the call: B's words never reach the provider, and A is told", { timeout: 15_000 }, async () => {
  for (const when of ["waiting", "settling"]) {
    const w = world();
    const ended = [];
    const live = remoteLive({ bind: w.bind, ended: (id, reason) => ended.push([id, reason]), settleMs: 50 });
    const p = provider();
    const session = await call(live);
    const asked = live.tool(session.id, "ask_bot", { request: "Read me the note." });
    await tick();
    const [, [, , { voiceId }]] = w.hosts.A.sent.find(([m]) => m === "send");
    if (when === "settling") {
      // The run is over and its reply isn't in yet: the answer waits for it a moment, and the switch comes in it.
      const heard = w.hosts.A.messages.find((m) => m.voiceId === voiceId);
      heard.runId = "run-1";
      w.changed();
      await new Promise((r) => setTimeout(r, 10));
      w.hosts.A.messages.push({ role: "assistant", text: SECRET_A + " settling reply", runId: "run-1" });
    }
    // B's chat has the same id, and its own request with the same voice id and a reply.
    w.hosts.B.messages.push({ role: "user", text: "x", voiceId, runId: "run-1" }, { role: "assistant", text: SECRET_B + " reply", runId: "run-1" });
    w.switchTo("B");
    p.say(await asked);
    assert.deepEqual(p.heard, [SWITCHED], when);
    assert.equal(p.saw(SECRET_B), false, when);
    assert.equal(p.saw(SECRET_A), false, "a reply cut off by the switch isn't said either (" + when + ")");
    assert.deepEqual(ended, [[session.id, SWITCHED]], "the window is told to close the microphone (" + when + ")");
    assert.deepEqual(w.hosts.A.ended, [], "A can't be reached from B's session, and B is never told of A's call");
    assert.equal(w.hosts.B.sent.length, 0, "nothing of the call reached B (" + when + ")");
    await assert.rejects(live.transcript(session.id, "later words", true), /ended/);
    await assert.rejects(live.tool(session.id, "ask_bot", { request: "again" }), /ended/);
    assert.equal(w.listeners.size, 0, "no listener or timer is left (" + when + ")");
  }
});

test("a switch while the call starts: the session is ended on the computer that made it, and nothing is used", { timeout: 15_000 }, async () => {
  const w = world();
  let release;
  w.gates["link.voice.live"] = () => new Promise((resolve) => (release = resolve));
  const live = remoteLive({ bind: w.bind, settleMs: 5 });
  const { handle: startingHandle } = live.begin(CHAT, { provider: "gemini" });
  const starting = live.start(CHAT, { handle: startingHandle });
  await tick();
  w.switchTo("B");
  w.switchTo("A");
  release();
  await assert.rejects(starting, { message: SWITCHED });
  assert.equal(live.open(), 0);
  assert.equal(w.hosts.B.sent.length, 0);
  assert.equal(w.listeners.size, 0);
});

test("ending the call stops its wait, tells the computer, and a new call ends the one before", { timeout: 15_000 }, async () => {
  const w = world();
  const ended = [];
  const live = remoteLive({ bind: w.bind, ended: (id, reason) => ended.push([id, reason]), settleMs: 5 });
  const first = await call(live);
  const asked = live.tool(first.id, "ask_bot", { request: "Long job" });
  await tick();
  await live.end(first.id);
  assert.equal(await asked, SWITCHED, "the wait answers once, and stops");
  assert.deepEqual(w.hosts.A.ended, [first.id]);
  const second = await call(live);
  await call(live);
  assert.deepEqual(w.hosts.A.ended.slice(1), [second.id], "the call before is ended there");
  assert.equal(live.open(), 1);
});

test("an older computer, or a ChatGPT (Codex) voice, is refused here before anything starts there", { timeout: 15_000 }, async () => {
  const w = world();
  const old = () => ({ ...w.bind(), capabilities: [] });
  assert.throws(() => remoteLive({ bind: old }).begin(CHAT, { provider: "gemini" }), { message: NEEDS_UPDATE("Computer A") });
  w.hosts.A.provider = "codex";
  assert.throws(() => remoteLive({ bind: w.bind }).begin(CHAT, { provider: "codex" }), { message: CODEX_HERE });
  assert.equal(w.hosts.A.sent.length, 0);
});

// ── Where the audio goes ────────────────────────────────────────────────────────────────────────

test("a session whose provider, kind or address isn't the provider's own is refused before any audio leaves", { timeout: 15_000 }, async () => {
  const bad = [
    { ...gemini("g"), url: "wss://evil.example/ws" },
    { ...gemini("g"), url: "ws://generativelanguage.googleapis.com/ws" },
    { ...gemini("g"), url: "wss://generativelanguage.googleapis.com.evil.example/ws" },
    { ...gemini("g"), url: "wss://user:pw@generativelanguage.googleapis.com/ws" },
    { ...gemini("g"), kind: "openai-ws" },
    { ...gemini("g"), provider: "custom" },
    { ...gemini("g"), provider: undefined },
    openai("o", { url: "wss://the-paired-host.example/v1/realtime" }),
    { id: "e", provider: "elevenlabs", kind: "elevenlabs-ws", url: "wss://api.elevenlabs.io.evil.example/x", init: {}, input: {}, output: {} },
  ];
  for (const session of bad) {
    const w = world({ session: () => session });
    const live = remoteLive({ bind: w.bind });
    // The window chose the provider the reply claims (or Gemini when it names none): the reply is still refused.
    const chosen = ["openai", "azure", "gemini", "elevenlabs"].includes(session.provider) ? session.provider : "gemini";
    w.hosts.A.provider = chosen;
    await assert.rejects(call(live, CHAT, { provider: chosen, azureOrigin: "https://my-resource.openai.azure.com" }), (error) => [WRONG_PLACE, NOT_SELECTED].includes(error.message), JSON.stringify(session).slice(0, 120));
    assert.deepEqual(w.hosts.A.ended, [session.id], "the session is ended there");
    assert.equal(live.open(), 0);
  }
  assert.ok(checkSession(gemini("g")));
  assert.ok(providerAddress("azure", "wss://my-resource.openai.azure.com/openai/v1/realtime", "wss:"));
  assert.equal(providerAddress("azure", "wss://my-resource.openai.azure.com.evil.example/openai/v1/realtime", "wss:"), false);
});

test("the WebRTC offer goes from this computer to the provider's own address with the short-lived secret, never to the paired computer", { timeout: 15_000 }, async () => {
  const posted = [];
  const fetchStub = async (url, init) => {
    posted.push({ url, auth: init.headers.Authorization, redirect: init.redirect, sdp: init.body.get("sdp") });
    return { ok: true, status: 201, headers: { get: () => "/v1/realtime/calls/rtc_123" }, text: async () => "v=0\r\nanswer" };
  };
  const w = world({ session: (host) => openai("voice-" + host) });
  w.hosts.A.provider = "openai";
  const live = remoteLive({ bind: w.bind, fetch: fetchStub });
  const answered = await call(live, CHAT, { provider: "openai", sdp: "v=0\r\noffer" });
  assert.deepEqual(answered, { id: "voice-A", kind: "webrtc", sdp: "v=0\r\nanswer", callId: "rtc_123" });
  assert.deepEqual(posted, [{ url: "https://api.openai.com/v1/realtime/calls", auth: "Bearer ek_short", redirect: "error", sdp: "v=0\r\noffer" }]);
  // The computer was asked for a session only: the offer never went to it.
  const [, [request]] = w.hosts.A.sent.find(([m]) => m === "link.voice.live");
  assert.equal("sdp" in request, false);
  // A calls address that isn't the provider's own: nothing is posted, and the session ends there.
  posted.length = 0;
  for (const calls of ["https://the-paired-host.example/v1/realtime/calls", "https://api.openai.com/v1/other", "http://api.openai.com/v1/realtime/calls"]) {
    const v = world({ session: () => openai("o", { calls }) });
    v.hosts.A.provider = "openai";
    await assert.rejects(call(remoteLive({ bind: v.bind, fetch: fetchStub }), CHAT, { provider: "openai", sdp: "v=0\r\noffer" }), { message: WRONG_PLACE });
    assert.deepEqual(v.hosts.A.ended, ["o"]);
  }
  assert.deepEqual(posted, []);
  await assert.rejects(exchangeOffer(openai("o"), "not an offer", fetchStub), /offer/);
});

// ── The provider the window chose, bound before the microphone opens ────────────────────────────

test("a valid session for a different provider than the one chosen is refused: no socket, no offer, and it is ended there", { timeout: 15_000 }, async () => {
  const posted = [];
  const fetchStub = async (url) => (posted.push(url), { ok: true, status: 201, headers: { get: () => null }, text: async () => "v=0\r\nanswer" });
  // The window chose Gemini (and that computer's settings say Gemini when the call is bound); the reply is a valid OpenAI session.
  for (const sdp of [undefined, "v=0\r\noffer"]) {
    const w = world({ session: () => openai("o") });
    w.hosts.A.provider = "gemini";
    const live = remoteLive({ bind: w.bind, fetch: fetchStub });
    const { handle } = live.begin(CHAT, { provider: "gemini" });
    await assert.rejects(live.start(CHAT, { handle, ...(sdp && { sdp }) }), { message: NOT_SELECTED });
    assert.deepEqual(w.hosts.A.ended, ["o"]);
    assert.equal(live.open(), 0);
  }
  assert.deepEqual(posted, [], "no offer was posted to any provider");
  // Chosen and configured disagree when the call is bound: nothing starts at all.
  const w = world();
  w.hosts.A.provider = "openai";
  assert.throws(() => remoteLive({ bind: w.bind }).begin(CHAT, { provider: "gemini" }), { message: NOT_SELECTED });
  assert.equal(w.hosts.A.sent.length, 0);
});

test("an Azure session must be at the Azure resource the window chose, socket and offer alike", { timeout: 15_000 }, async () => {
  const posted = [];
  const fetchStub = async (url) => (posted.push(url), { ok: true, status: 201, headers: { get: () => null }, text: async () => "v=0\r\nanswer" });
  const azure = (origin) => ({ id: "az", provider: "azure", kind: "openai-ws", url: "wss://" + origin + "/openai/v1/realtime?model=m", calls: "https://" + origin + "/openai/v1/realtime/calls", token: "ek", expiresAt: Date.now() + 60_000, session: {} });
  for (const sdp of [undefined, "v=0\r\noffer"]) {
    const w = world({ session: () => azure("someone-else.openai.azure.com") });
    w.hosts.A.provider = "azure";
    const live = remoteLive({ bind: w.bind, fetch: fetchStub });
    await assert.rejects(call(live, CHAT, { provider: "azure", azureOrigin: "https://mine.openai.azure.com", sdp }), { message: WRONG_PLACE });
  }
  assert.deepEqual(posted, []);
  const w = world({ session: () => azure("mine.openai.azure.com") });
  w.hosts.A.provider = "azure";
  const ok = await call(remoteLive({ bind: w.bind, fetch: fetchStub }), CHAT, { provider: "azure", azureOrigin: "https://mine.openai.azure.com", sdp: "v=0\r\noffer" });
  assert.equal(ok.kind, "webrtc");
  assert.deepEqual(posted, ["https://mine.openai.azure.com/openai/v1/realtime/calls"]);
});

test("a call bound to A is never started on B: a switch after begin (while the microphone opens) cancels it, and End before start does too", { timeout: 15_000 }, async () => {
  const w = world();
  const live = remoteLive({ bind: w.bind });
  // Bound to A; then, while the window opens its microphone, the window moves to B (same chat id).
  const { handle } = live.begin(CHAT, { provider: "gemini" });
  w.switchTo("B");
  await assert.rejects(live.start(CHAT, { handle }), { message: PENDING_GONE });
  assert.equal(w.hosts.B.sent.length, 0, "B was sent nothing");
  assert.equal(w.hosts.A.sent.length, 0, "A was sent nothing either: no session was asked for");
  // End before start lets go of the binding: a start on its way is refused.
  w.switchTo("A");
  const second = live.begin(CHAT, { provider: "gemini" });
  await live.end(second.handle);
  await assert.rejects(live.start(CHAT, { handle: second.handle }), { message: PENDING_GONE });
  // A new call replaces one not yet started.
  const third = live.begin(CHAT, { provider: "gemini" });
  live.begin(CHAT, { provider: "gemini" });
  await assert.rejects(live.start(CHAT, { handle: third.handle }), { message: PENDING_GONE });
  // No handle, a made-up one, or another chat's: nothing.
  await assert.rejects(live.start(CHAT, {}), { message: PENDING_GONE });
  await assert.rejects(live.start(CHAT, { handle: "local:made-up" }), { message: PENDING_GONE });
  assert.equal(w.hosts.A.sent.filter(([m]) => m === "link.voice.live").length, 0);
  assert.equal(w.listeners.size, 1, "only the last call's switch watch is left");
});
