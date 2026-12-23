// Live voice must say every reply, and never be cut off by the bot's own work: a tool's answer that
// comes while the voice talks waits for it (src/shared/realtimeResponses.ts), the working sound is
// never taken for the person talking over the voice (MicGate.hold), and the reply the bot wrote is
// found on every harness's transcript shape (link/voice-call.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { VoiceDesk } from "../desktop/voicedesk.mjs";

const { ResponseQueue } = await import("../src/shared/realtimeResponses.ts");
const { MicGate, BARGE_IN } = await import("../src/liveInput.ts");
const { WorkingSound, SOUND_MS } = await import("../src/shared/workingSound.ts");

// ── The bot's reply, on each harness's transcript shape ──

const user = (runId) => ({ role: "user", text: "When were the roses watered?", runId, voiceId: "s:request-1" });
const said = (text, runId, extra = {}) => ({ role: "assistant", text, runId, ...extra });
// The shapes below are what each harness left in the chat for the same request, recorded with
// test/voice-harness-repro.mjs against a loopback model (Copilot, Pi and the Botkins harness agree).
const SHAPES = {
  "an update, a tool, then the answer": [user("r1"), said("Let me check the notes.", "r1", { interim: true }), said("Tuesday.", "r1")],
  "the answer, then a tool, and nothing after": [user("r1"), said("Tuesday.", "r1")],
  "the answer, a tool, then a short closing line": [user("r1"), said("Tuesday.", "r1", { interim: true }), said("Noted.", "r1")],
  "several updates and tools, then the answer": [user("r1"), said("Step 1.", "r1", { interim: true }), said("Step 2.", "r1", { interim: true }), said("Tuesday.", "r1")],
  // A harness that streams its last words as an update and ends without a final message.
  "the answer left as an update": [user("r1"), said("Let me check.", "r1", { interim: true }), said("Tuesday.", "r1", { interim: true })],
};

/** A workspace whose turns end by hand: the bot replies in the shape a test gives. */
function workspace() {
  const chat = { id: "chat-1", botId: "bot-1", messages: [] };
  const turns = [];
  const ws = {
    active: new Map(),
    events: new EventEmitter(),
    interactions: { snapshot: () => [] },
    state: { bots: [{ id: "bot-1", name: "Pip" }], chats: [chat], runs: [] },
    chat: () => chat,
    submit(chatId, text, { voiceId } = {}) {
      const run = { id: "run-" + (ws.state.runs.length + 1), chatId, status: "Working", detail: "" };
      ws.state.runs.unshift(run);
      chat.messages.push({ role: "user", text, runId: run.id, voiceId });
      let finish;
      const done = new Promise((resolve) => (finish = resolve));
      ws.active.set(chatId, { done });
      turns.push({
        run,
        end(messages, status = "Completed", detail = "") {
          for (const m of messages) chat.messages.push({ role: "assistant", runId: run.id, ...m });
          Object.assign(run, { status, detail });
          ws.active.delete(chatId);
          ws.events.emit("turn", { chat, run });
          finish();
        },
      });
      return done;
    },
    /** A subagent the turn started finishes later, and the bot answers in a turn of its own. */
    childTurn(parentRunId, text, extra = {}) {
      const run = { id: "child-" + parentRunId, chatId: chat.id, status: "Completed", reaction: true, childOf: parentRunId, ...extra };
      ws.state.runs.unshift(run);
      if (text) chat.messages.push({ role: "assistant", text, runId: run.id });
      ws.events.emit("turn", { chat, run });
    },
  };
  return { ws, chat, turns };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

for (const [name, messages] of Object.entries(SHAPES)) {
  test("the voice gets the bot's reply: " + name, async () => {
    const { ws, chat, turns } = workspace();
    const desk = new VoiceDesk({ voice: () => null, workspace: () => ws });
    desk.noteSession("s1", { chatId: "chat-1" });
    const answer = desk.liveTool("s1", "ask_bot", { request: "When were the roses watered?" });
    await tick();
    // The voice's own line, and another turn's reply, are never taken for it.
    chat.messages.push({ role: "assistant", text: "It was Friday.", voiceId: "s:assistant-1" }, { role: "assistant", text: "Other chat turn.", runId: "r2" });
    turns[0].end(messages.slice(1).map(({ text, interim }) => ({ text, ...(interim && { interim }) })));
    assert.equal(await answer, messages.findLast((m) => m.role === "assistant" && !m.interim)?.text ?? "Tuesday.");
  });
}

test("a reply the harness left as an update is still said, not 'the bot didn't answer'", async () => {
  const { ws, turns } = workspace();
  const desk = new VoiceDesk({ voice: () => null, workspace: () => ws });
  desk.noteSession("s1", { chatId: "chat-1" });
  const answer = desk.liveTool("s1", "ask_bot", { request: "When?" });
  await tick();
  turns[0].end([{ text: "Let me check.", interim: true }, { text: "On **Tuesday**.", interim: true }]);
  assert.equal(await answer, "On Tuesday.");
});

test("a failed turn says why, not the update it gave on its way", async () => {
  const { ws, turns } = workspace();
  const desk = new VoiceDesk({ voice: () => null, workspace: () => ws });
  desk.noteSession("s1", { chatId: "chat-1" });
  const answer = desk.liveTool("s1", "ask_bot", { request: "When?" });
  await tick();
  turns[0].end([{ text: "Let me check.", interim: true }], "Needs you", "The model is unavailable.");
  assert.equal(await answer, "Pip couldn't finish that: The model is unavailable.");
});

test("a subagent's result that the bot answers after the turn is said too, once, and only for this request", async () => {
  const { ws, turns } = workspace();
  const told = [];
  const desk = new VoiceDesk({ voice: () => null, workspace: () => ws, say: async (id, text) => (told.push([id, text]), true) });
  desk.noteSession("s1", { chatId: "chat-1" });
  const answer = desk.liveTool("s1", "ask_bot", { request: "Count the seedlings." });
  await tick();
  turns[0].end([{ text: "I asked Scout to count them." }]);
  assert.equal(await answer, "I asked Scout to count them.");
  ws.childTurn("run-1", "Scout counted **42** seedlings.");
  ws.childTurn("run-other", "Not for this voice.");
  ws.childTurn("run-1-silent", "", { noOutput: true, silent: true, childOf: "run-1" });
  await tick();
  assert.equal(told.length, 1, JSON.stringify(told));
  assert.equal(told[0][0], "s1");
  assert.match(told[0][1], /Scout counted 42 seedlings\./);
  // After the session ends, nothing more is said.
  desk.forget("s1");
  ws.childTurn("run-1", "Late again.");
  await tick();
  assert.equal(told.length, 1);
  assert.equal(ws.events.listenerCount("turn"), 0, "the session stops listening when it ends");
});

// ── A tool's answer never cuts the voice off ──

function realtime({ audible = () => false } = {}) {
  const sent = [];
  const queue = new ResponseQueue((event) => sent.push(event), audible);
  const types = () => sent.map((event) => event.type);
  return { queue, sent, types };
}
const output = (id) => ({ type: "conversation.item.create", item: { type: "function_call_output", call_id: id, output: "Tuesday." } });

test("a tool's answer that comes while the voice talks is queued, not sent over it", () => {
  const { queue, types } = realtime();
  // The voice says "checking that now" and calls ask_bot in the same response; it still plays.
  queue.event({ type: "response.created" });
  queue.event({ type: "output_audio_buffer.started" });
  queue.respond([output("call_1")]);
  assert.deepEqual(types(), ["conversation.item.create"], "the answer goes into the conversation, the voice isn't asked yet");
  queue.event({ type: "response.done" });
  assert.deepEqual(types(), ["conversation.item.create"], "the response ended, but its sound still plays");
  queue.event({ type: "output_audio_buffer.stopped" });
  assert.deepEqual(types(), ["conversation.item.create", "response.create"], "asked once the voice is quiet");
  assert.equal(queue.pending, false);
});

test("an answer and a later message that come together get one response, after the voice", () => {
  const { queue, types } = realtime();
  queue.event({ type: "response.created" });
  queue.respond([output("call_1")]);
  queue.respond([{ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: "Pip has now answered." }] } }]);
  queue.event({ type: "response.done" });
  assert.deepEqual(types(), ["conversation.item.create", "conversation.item.create", "response.create"]);
  // That response plays; nothing else is asked for meanwhile.
  queue.event({ type: "response.created" });
  queue.event({ type: "response.done" });
  assert.equal(types().filter((t) => t === "response.create").length, 1);
});

test("a quiet voice is asked at once, and a refused response.create is asked again after the one under way", () => {
  const { queue, types } = realtime();
  queue.respond([output("call_1")]);
  assert.deepEqual(types(), ["conversation.item.create", "response.create"]);
  // The provider had just started a response of its own: ours is refused, not dropped.
  queue.event({ type: "error", error: { code: "conversation_already_has_active_response", message: "Conversation already has an active response" } });
  assert.equal(queue.pending, true);
  queue.event({ type: "response.done" });
  assert.deepEqual(types(), ["conversation.item.create", "response.create", "response.create"]);
});

test("while the person talks the answer waits, and their own response takes it in", () => {
  const { queue, types } = realtime();
  queue.event({ type: "input_audio_buffer.speech_started" });
  queue.respond([output("call_1")]);
  assert.deepEqual(types(), ["conversation.item.create"]);
  queue.event({ type: "input_audio_buffer.speech_stopped" });
  queue.event({ type: "input_audio_buffer.committed" });
  assert.deepEqual(types(), ["conversation.item.create"], "the provider answers the person itself");
  // The provider's turn detection answers the person, and that response sees the tool's answer.
  queue.event({ type: "response.created" });
  queue.event({ type: "response.done" });
  assert.deepEqual(types(), ["conversation.item.create"], "no second response for the same answer");
});

test("a WebSocket voice that still plays on the app's own player is waited out", () => {
  let playing = true;
  const { queue, types } = realtime({ audible: () => playing });
  queue.respond([output("call_1")]);
  assert.deepEqual(types(), ["conversation.item.create"]);
  playing = false;
  queue.poll();
  assert.deepEqual(types(), ["conversation.item.create", "response.create"]);
});

test("barge-in by the person still stops the voice, and the answer then waits for them", () => {
  const { queue, types } = realtime();
  queue.event({ type: "response.created" });
  queue.event({ type: "output_audio_buffer.started" });
  queue.respond([output("call_1")]);
  queue.event({ type: "input_audio_buffer.speech_started" });
  queue.cut();
  assert.deepEqual(types(), ["conversation.item.create"], "not asked while the person speaks");
  queue.event({ type: "input_audio_buffer.committed" });
  queue.event({ type: "response.created" });
  queue.event({ type: "response.done" });
  assert.deepEqual(types(), ["conversation.item.create"], "the response to the person takes the answer in");
  // Their input was only noise and cleared: what was owed is asked for then.
  queue.respond([output("call_2")]);
  queue.event({ type: "input_audio_buffer.speech_started" });
  queue.event({ type: "input_audio_buffer.cleared" });
  assert.equal(types().at(-1), "response.create");
});

// ── The working sound is not the person ──

test("the working sound suppresses quiet echo, and sustained loud speech still barges in", () => {
  let now = 0;
  const gate = new MicGate("conversation", () => now);
  const played = [];
  const clock = { setTimeout: (fn, ms) => played.push({ fn, at: now + ms }), clearTimeout: () => {} };
  const sound = new WorkingSound({ play: () => {}, fadeOut: () => {} }, clock);
  sound.onSound((ms) => gate.hold(ms));
  // Quiet chime/tick bleed stays gated and never reaches the provider.
  gate.hold(SOUND_MS.chime);
  for (let i = 0; i < BARGE_IN.frames * 2; i++) {
    const frame = gate.frame("CHIME", 0.08);
    assert.equal(frame.barge, false, "quiet chime echo is not a barge-in");
    assert.deepEqual(frame.send, [], "chime echo is not sent to the provider");
    now += 40;
  }
  // If the person speaks over the working sound, barge-in fires and cut() clears the hold immediately.
  let barged = null;
  for (let i = 0; i < BARGE_IN.frames; i++) {
    barged = gate.frame("HEY" + i, 0.9);
    now += 40;
  }
  assert.equal(barged.barge, true, "sustained user speech barges in while working sound holds the mic");
  assert.equal(barged.send.length, BARGE_IN.frames);
  gate.cut();
  assert.equal(gate.open(), true, "cut() immediately reopens the mic even before the hold window ends");
  assert.deepEqual(gate.frame("HELLO", 0.3).send, ["HELLO"]);
});

test("WorkingSound tells its listeners each sound's length as it plays", async () => {
  let now = 0;
  let timers = [];
  const clock = { setTimeout: (fn, ms) => (timers.push({ fn, at: now + ms }), timers.at(-1)), clearTimeout: (t) => (timers = timers.filter((x) => x !== t)) };
  const heard = [];
  const sound = new WorkingSound({ play: () => {}, fadeOut: () => {} }, clock);
  const off = sound.onSound((ms) => heard.push(ms));
  sound.start("normal");
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    timers.sort((a, b) => a.at - b.at);
    const next = timers.shift();
    now = next.at;
    next.fn();
    await new Promise((resolve) => setImmediate(resolve));
  }
  // The grace window, then the chime, then a tick and another.
  assert.deepEqual(heard, [SOUND_MS.chime, SOUND_MS.tick, SOUND_MS.tick]);
  off();
  // The fade's timer is on the hand-run clock: stopping is checked, not waited out.
  void sound.stop();
  assert.equal(sound.active, false);
});
