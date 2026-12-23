// A live voice call started while the bot works, against the real workspace: its turns, busy setting, queue and
// transcript, with a stand-in for the model. The rules alone are in voice-call.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { Workspace } from "./starter.mjs";
import { VoiceDesk } from "../desktop/voicedesk.mjs";
import { tempDir } from "./fake-copilot.mjs";

async function until(label, check, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const found = check();
    if (found) return found;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("Timed out waiting for: " + label);
}

/** The model's session: turns end when the test says so. `steers: false` refuses a correction, as some providers do. */
function fakeSession({ steers: canSteer = true } = {}) {
  const all = new Set();
  const turns = [];
  const steers = [];
  let seq = 0;
  let aborts = 0;
  const session = {
    on: (fn) => (all.add(fn), () => all.delete(fn)),
    emit: (event) => all.forEach((fn) => fn(event)),
    rpc: { plan: { readSqlTodosWithDependencies: async () => null } },
    async abort() {
      aborts++;
      const turn = turns.at(-1);
      if (turn && !turn.ended) {
        turn.ended = true;
        session.emit({ type: "session.idle", data: { mode: "interactive" } });
      }
    },
    async disconnect() {},
    async send(options) {
      const id = "msg-" + ++seq;
      if (options.mode === "immediate") {
        if (!canSteer) throw new Error("This model can't take a message while it works.");
        steers.push(options.prompt);
        session.emit({ type: "user.message", id, data: { messageId: id, delivery: "steering", clientTurnId: options.clientTurnId } });
        return id;
      }
      turns.push({ id, prompt: options.prompt, ended: false });
      session.emit({ type: "user.message", id, data: { messageId: id } });
      return id;
    },
    reply(text) {
      const turn = turns.at(-1);
      turn.ended = true;
      session.emit({ type: "assistant.message", data: { originatingMessageId: turn.id, content: text } });
      session.emit({ type: "session.idle", data: { mode: "interactive" } });
    },
    turns,
    steers,
    get aborts() {
      return aborts;
    },
  };
  return session;
}

/** Pip works on "Count the seedlings", and then a call starts. */
async function callMidTurn(t, { steers, busyDelivery, delivery } = {}) {
  const session = fakeSession({ steers });
  const client = async () => ({ createSession: async () => session, resumeSession: async () => session, listModels: async () => [{ id: "auto", name: "Auto" }] });
  const ws = new Workspace(tempDir(t), client, () => {});
  t.after(() => ws.close());
  const chatId = ws.createChat("pip");
  if (busyDelivery) ws.setPreferences({ chatDisplay: { busyDelivery } });
  void ws.submit(chatId, "Count the seedlings");
  await until("the turn", () => session.turns.length === 1 && ws.active.get(chatId)?.deliverSteer);
  const told = [];
  const live = [];
  const voice = { settings: () => ({}), live: async (input) => (live.push(input), { id: "live-1", kind: "webrtc", sdp: "v=0", provider: "gemini" }), endLive() {} };
  const desk = new VoiceDesk({ voice: () => voice, workspace: () => ws, say: async (id, text, about) => (told.push({ text, ...about }), true), handoffMs: 3000 });
  if (delivery) desk.noteSession("live-1", { chatId, delivery });
  else await desk.startLive(chatId, { sdp: "v=0" });
  const ask = (request) => desk.liveTool("live-1", "ask_bot", { request });
  return { ws, session, chatId, desk, told, live, ask, runs: () => ws.state.runs.filter((run) => run.chatId === chatId) };
}
const spoken = (c) => c.ws.chat(c.chatId).messages.filter((m) => m.role === "user").map((m) => m.text);

test("a call started mid-turn knows the work, answers how it goes without a turn, and says the result once", async (t) => {
  const c = await callMidTurn(t);
  assert.match(c.live[0].instructions, /When this call began: .* is working on this request: "Count the seedlings"/);
  assert.match(await c.desk.liveTool("live-1", "bot_status", {}), /working on this request: "Count the seedlings"/);
  assert.match(await c.ask("How is it going?"), /working on this request: "Count the seedlings"/);
  assert.equal(c.session.turns.length, 1);
  assert.deepEqual(c.session.steers, []);
  assert.deepEqual(spoken(c), ["Count the seedlings"], "a question about progress is not a message");
  c.session.reply("There are **42**.");
  await until("the result", () => c.told.length);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(c.told.length, 1);
  assert.match(c.told[0].text, /finished the work that was under way\..*There are 42\.$/);
  assert.equal(c.told[0].runId, c.runs()[0].id);
  // The voice reads it: the written reply stays the only one.
  c.desk.heard("live-1", "Forty two seedlings.", true, { role: "assistant", item: "o1", runId: c.told[0].runId });
  const replies = c.ws.chat(c.chatId).messages.filter((m) => m.role === "assistant" && !m.interim);
  assert.deepEqual(replies.map((m) => m.text), ["There are **42**."]);
});

test("steer: a correction goes into the running turn, and the voice is told it was taken", async (t) => {
  const c = await callMidTurn(t);
  c.desk.heard("live-1", "Only count the red ones", true, { item: "u1" });
  const answer = await c.ask("Only count the red ones");
  assert.match(answer, /took that in now, as part of the work under way/);
  assert.deepEqual(c.session.steers, ["Only count the red ones"]);
  assert.equal(c.session.aborts, 0);
  assert.deepEqual(spoken(c), ["Count the seedlings", "Only count the red ones"], "once, in order");
  c.session.reply("Nine red ones.");
  await until("the result", () => c.told.length);
  assert.equal(c.told.length, 1);
  assert.match(c.told[0].text, /Nine red ones\.$/);
});

test("queue: a correction waits, the voice says so, and both answers are said in order", async (t) => {
  const c = await callMidTurn(t, { busyDelivery: "queue" });
  assert.match(await c.ask("Only count the red ones"), /^That waits its turn/);
  assert.deepEqual(c.session.steers, []);
  assert.match(await c.desk.liveTool("live-1", "bot_status", {}), /One message waits for its turn\./);
  c.session.reply("There are 42.");
  await until("the next turn", () => c.session.turns.length === 2);
  c.session.reply("Nine red ones.");
  await until("both", () => c.told.length === 2);
  assert.match(c.told[0].text, /There are 42\.$/);
  assert.match(c.told[1].text, /has now answered the request from a moment ago\..*Nine red ones\.$/);
  assert.deepEqual(spoken(c), ["Count the seedlings", "Only count the red ones"]);
});

test("interrupt: the turn is stopped, and the new words are worked on", async (t) => {
  const c = await callMidTurn(t, { busyDelivery: "interrupt" });
  const answer = c.ask("Only count the red ones");
  await until("the new turn", () => c.session.turns.length === 2);
  assert.equal(c.session.aborts, 1);
  c.session.reply("Nine red ones.");
  assert.equal(await answer, "Nine red ones.");
  assert.ok(!c.told.some(({ text }) => text.includes("Nine")), "said once");
});

test("a model that can't take a message mid-turn: it waits, and the voice says so", async (t) => {
  const c = await callMidTurn(t, { steers: false });
  assert.match(await c.ask("Only count the red ones"), /^That waits its turn/);
  assert.equal(c.ws.queues.get(c.chatId).length, 1);
});

test("a phone's ChatGPT voice goes by the phone's own busy setting, not the computer's", async (t) => {
  const c = await callMidTurn(t, { busyDelivery: "steer", delivery: "queue" });
  assert.match(await c.ask("Only count the red ones"), /^That waits its turn/);
  assert.deepEqual(c.session.steers, []);
});

test("hanging up mid-turn stops nothing, and a new call follows the same turn", async (t) => {
  const c = await callMidTurn(t);
  c.desk.endLive("live-1");
  assert.equal(c.session.aborts, 0);
  assert.ok(c.ws.active.has(c.chatId));
  await c.desk.startLive(c.chatId, { sdp: "v=0" });
  assert.match(c.live[1].instructions, /When this call began: .*Count the seedlings/);
  c.session.reply("There are 42.");
  await until("the result", () => c.told.length);
  assert.equal(c.told.length, 1, "by the call that is open, once");
  const listening = c.ws.events.listenerCount("turn");
  c.desk.endLive("live-1");
  assert.equal(c.ws.events.listenerCount("turn"), listening - 1);
});

test("shared chat: a member's call is told of the owner's approval without its words, and can't stop the turn without that permission", async (t) => {
  const c = await callMidTurn(t);
  const ws = c.ws;
  ws.inChat = () => true;
  ws.interactions.snapshot = () => [{ id: "a1", chatId: c.chatId, kind: "permission", title: "Pay 12 dollars" }];
  c.desk.noteSession("codex-9", { chatId: c.chatId, author: { memberId: "ana", name: "Ana" } });
  const answer = await c.desk.liveTool("codex-9", "bot_status", {});
  assert.match(answer, /waiting for the owner's approval/);
  assert.doesNotMatch(answer, /12 dollars/);
  assert.match(await c.desk.liveTool("codex-9", "stop_bot", {}), /wasn't stopped/);
  assert.equal(c.session.aborts, 0);
  // Left the chat: the call hears nothing more of it.
  ws.inChat = () => false;
  assert.equal(c.desk.snapshot(c.chatId, { memberId: "ana" }), null);
  await assert.rejects(c.desk.liveTool("codex-9", "bot_status", {}), /no longer shared/);
});

test("stop_bot ends the turn as the Stop button does", async (t) => {
  const c = await callMidTurn(t);
  assert.match(await c.desk.liveTool("live-1", "stop_bot", {}), /stopped\.$/);
  assert.equal(c.session.aborts, 1);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(c.told, []);
});
