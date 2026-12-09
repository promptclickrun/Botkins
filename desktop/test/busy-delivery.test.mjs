// Steer, Queue, and Interrupt & Send across settings, workspace.submit, and workspace.sendNow.
import test from "node:test";
import assert from "node:assert/strict";
import { Workspace } from "./starter.mjs";
import { CHAT_BUSY_DELIVERIES, DEFAULT_CHAT_DISPLAY, chatDisplayField, cleanChatDisplay } from "../desktop/link/settings-sync.mjs";
import { tempDir } from "./fake-copilot.mjs";

async function until(label, check, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("Timed out waiting for: " + label);
}

function makeFakeSession() {
  const all = new Set();
  const turns = [];
  const steers = [];
  let aborts = 0;
  let seq = 0;
  const session = {
    on(fn) {
      all.add(fn);
      return () => all.delete(fn);
    },
    emit(event) {
      for (const fn of all) fn(event);
    },
    rpc: { plan: { readSqlTodosWithDependencies: async () => null } },
    async abort() {
      aborts++;
      const cur = turns.at(-1);
      if (cur && !cur.ended) {
        cur.ended = true;
        session.emit({ type: "session.idle", data: { mode: "interactive" } });
      }
    },
    async disconnect() {},
    async send(options) {
      const id = "msg-" + ++seq;
      if (options.mode === "immediate") {
        steers.push(options.prompt);
        session.emit({ type: "user.message", id, data: { messageId: id, delivery: "steering", clientTurnId: options.clientTurnId } });
        return id;
      }
      const turn = { id, prompt: options.prompt, ended: false };
      turns.push(turn);
      session.emit({ type: "user.message", id, data: { messageId: id } });
      return id;
    },
    finishCurrent(text = "Done") {
      const cur = turns.at(-1);
      if (!cur || cur.ended) return;
      cur.ended = true;
      session.emit({ type: "assistant.message", data: { originatingMessageId: cur.id, content: text } });
      session.emit({ type: "session.idle", data: { mode: "interactive" } });
    },
    turns,
    steers,
    get aborts() { return aborts; },
  };
  return session;
}

test("settings-sync chatDisplay.busyDelivery defaults to steer and validates steer | queue | interrupt", () => {
  assert.deepEqual(CHAT_BUSY_DELIVERIES, ["steer", "queue", "interrupt"]);
  assert.equal(DEFAULT_CHAT_DISPLAY.busyDelivery, "steer");
  assert.equal(chatDisplayField({ busyDelivery: "queue" }).busyDelivery, "queue");
  assert.equal(chatDisplayField({ busyDelivery: "interrupt" }).busyDelivery, "interrupt");
  assert.equal(chatDisplayField({ busyDelivery: "steer" }).busyDelivery, "steer");
  assert.throws(() => chatDisplayField({ busyDelivery: "invalid" }), /steer, queue, or interrupt/i);
  assert.deepEqual(cleanChatDisplay({ busyDelivery: "interrupt" }), { busyDelivery: "interrupt" });
  assert.equal(cleanChatDisplay({ busyDelivery: "bogus" }), null);
});

test("workspace.submit honors default busyDelivery (steer/queue/interrupt) and explicit overrides, and sendNow({ mode: 'interrupt' }) interrupts even a steerable turn", async (t) => {
  const dir = tempDir(t);
  const session = makeFakeSession();
  const client = async () => ({
    createSession: async () => session,
    resumeSession: async () => session,
  });
  const ws = new Workspace(dir, client, () => {});
  t.after(() => ws.stop());
  const chatId = ws.createChat("pip");

  // 1. Default setting is "steer": delivery "default" steers live.
  const t1 = ws.submit(chatId, "First turn");
  await until("turn 1 steerable", () => !!ws.active.get(chatId)?.deliverSteer);
  ws.submit(chatId, "Steer default", { delivery: "default" });
  await until("steered message left queue", () => session.steers.length === 1 && !ws.queues.get(chatId));
  assert.deepEqual(session.steers, ["Steer default"]);

  // 2. Explicit delivery: "queue" stays queued even when default is steer and turn is steerable.
  ws.submit(chatId, "Queued explicitly", { delivery: "queue" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(session.steers.length, 1, "queued message did not steer");
  const qItem = ws.queues.get(chatId)?.[0];
  assert.equal(qItem?.text, "Queued explicitly");

  // 3. sendNow with { mode: "interrupt" } interrupts the active steerable turn instead of steering.
  await ws.sendNow(chatId, qItem.id, { mode: "interrupt" });
  await t1;
  await until("turn 2 started after interrupt", () => session.turns.length === 2);
  assert.equal(session.aborts, 1, "active turn was interrupted");
  assert.equal(session.turns[1].prompt, "Queued explicitly");

  // 4. Changing settings.chatDisplay.busyDelivery to "interrupt" makes default delivery interrupt immediately.
  ws.setPreferences({ chatDisplay: { busyDelivery: "interrupt" } });
  await until("turn 2 steerable", () => !!ws.active.get(chatId)?.deliverSteer);
  ws.submit(chatId, "Interrupt by setting", { delivery: "default" });
  await until("turn 3 started by busyDelivery=interrupt", () => session.turns.length === 3);
  assert.equal(session.aborts, 2, "second turn was interrupted by busyDelivery=interrupt");
  assert.equal(session.turns[2].prompt, "Interrupt by setting");

  // 5. Changing settings.chatDisplay.busyDelivery to "queue" makes default delivery queue without steering.
  ws.setPreferences({ chatDisplay: { busyDelivery: "queue" } });
  await until("turn 3 steerable", () => !!ws.active.get(chatId)?.deliverSteer);
  ws.submit(chatId, "Queued by setting", { delivery: "default" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ws.queues.get(chatId)?.[0]?.text, "Queued by setting");
  assert.equal(session.steers.length, 1, "did not steer when busyDelivery=queue");

  // 6. Explicit delivery: "interrupt" overrides busyDelivery="queue" and stops the active turn immediately.
  ws.submit(chatId, "Interrupt override", { delivery: "interrupt" });
  await until("turn 4 started by explicit delivery=interrupt", () => session.turns.length === 4);
  assert.equal(session.aborts, 3, "third turn was interrupted by explicit delivery=interrupt");
  assert.match(session.turns[3].prompt, /Interrupt override[\s\S]*Queued by setting/);

  // Finish cleanly
  session.finishCurrent("Done 4");
  await until("chat idle", () => !ws.active.has(chatId));
});
