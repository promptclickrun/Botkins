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

function busyWorkspace(t) {
  const dir = tempDir(t);
  const session = makeFakeSession();
  const client = async () => ({
    createSession: async () => session,
    resumeSession: async () => session,
    listModels: async () => [
      { id: "auto", name: "Auto" },
      { id: "model-a", name: "Model A", supportedReasoningEfforts: ["low", "high"] },
    ],
  });
  const ws = new Workspace(dir, client, () => {});
  t.after(() => ws.close());
  return { ws, session };
}

test("project chat steers the current speaker on startup, by override, and from the queue", async (t) => {
  const { ws, session } = busyWorkspace(t);
  const id = ws.projects.projectChat(ws.projects.create({ name: "Site" }), "pip");
  const agent = { botId: "scout" };
  const done = ws.submit(id, "Plan the launch", { agent });
  const task = ws.active.get(id);
  ws.submit(id, "Use green", { agent, delivery: "default", clientMessageId: "early" });
  await until("project reply", () => session.turns.length === 1);
  await task.steering;
  assert.equal(ws.snapshot().steerable[id], true);
  assert.deepEqual(session.steers, ["Use green"]);
  assert.equal(ws.queues.has(id), false);

  ws.setPreferences({ chatDisplay: { busyDelivery: "queue" } });
  ws.submit(id, "Make it small", { agent, delivery: "default" });
  ws.submit(id, "Keep the date", { delivery: "steer" });
  await task.steering;
  const [queued] = ws.snapshot().queued[id];
  assert.equal(queued.text, "Make it small");
  assert.ok(!queued.steerFailed);
  assert.deepEqual(session.steers, ["Use green", "Keep the date"]);
  await ws.sendNow(id, queued.id);
  assert.deepEqual(session.steers, ["Use green", "Keep the date", "Make it small"]);
  assert.equal(session.aborts, 0);
  assert.equal(ws.queues.has(id), false);
  const steered = ws.chat(id).messages.slice(1);
  assert.deepEqual(steered.map(m => m.steeredRunId), [task.run.id, task.run.id, task.run.id]);
  assert.equal(steered[0].clientMessageId, "early");
  assert.deepEqual(steered[0].agent, agent);
  session.finishCurrent();
  await done;
  assert.equal(ws.state.runs.length, 1);
  assert.equal(task.run.status, "Completed");
  assert.equal(ws.chat(id).messages.at(-1).botId, "scout");
});

test("project queue keeps different picks separate and interrupt starts the requested turn", async (t) => {
  const { ws, session } = busyWorkspace(t);
  const id = ws.projects.projectChat(ws.projects.create({ name: "Site" }), "pip");
  const agent = { botId: "pip", model: { model: "model-a", reasoningEffort: "high" } };
  const lower = { botId: "pip", model: { model: "model-a", reasoningEffort: "low" } };
  const scout = { botId: "scout" };
  const done = ws.submit(id, "Start", { agent });
  await until("project reply", () => session.turns.length === 1);
  ws.submit(id, "Wait", { agent, delivery: "queue" });
  ws.submit(id, "Check it", { agent: scout, delivery: "steer" });
  ws.submit(id, "Summarize", { agent: lower, delivery: "default" });
  ws.submit(id, "Correct it", { agent, delivery: "steer" });
  ws.submit(id, "Keep going", { agent: { botId: "pip" }, delivery: "steer" });
  await ws.active.get(id).steering;
  assert.deepEqual(session.steers, ["Correct it", "Keep going"]);
  assert.deepEqual(ws.snapshot().queued[id].map(q => [q.text, !!q.steerFailed]), [
    ["Wait", false], ["Check it", true], ["Summarize", true],
  ]);
  assert.equal(session.aborts, 0);
  ws.submit(id, "Do this first", { agent: scout, delivery: "interrupt" });
  await done;
  assert.equal(session.aborts, 1);
  for (const [index, pick] of [scout, agent, scout, lower].entries()) {
    await until("queued reply " + index, () => session.turns.length === index + 2);
    const next = ws.active.get(id);
    assert.deepEqual(next.run.agent, pick);
    session.finishCurrent();
    await next.done;
  }
  assert.equal(ws.queues.has(id), false);
  assert.deepEqual(ws.chat(id).messages.filter(m => m.role === "user" && !m.steeredRunId).map(m => m.text),
    ["Start", "Do this first", "Wait", "Check it", "Summarize"]);
});

test("resetting effort or source queues a project message, while an ordinary follow-up steers", async (t) => {
  const { ws, session } = busyWorkspace(t);
  const id = ws.projects.projectChat(ws.projects.create({ name: "Site" }), "pip");
  const model = { model: "model-a", provider: "copilot", source: "work", reasoningEffort: "high" };
  t.mock.method(ws, "models", async () => [
    { id: "model-a", provider: "copilot", available: true, efforts: ["high"] },
    { id: "model-a", provider: "copilot", source: "work", available: true, efforts: ["high"] },
  ]);
  const done = ws.submit(id, "Start", { agent: { botId: "pip", model } });
  await until("project reply", () => session.turns.length === 1);
  const send = (text, pick) => ws.submit(id, text, { delivery: "steer", agent: { botId: "pip", model: pick } });
  send("Reset effort", { ...model, reasoningEffort: undefined });
  send("Reset source", { ...model, source: undefined });
  send("Same pick", model);
  send("No new pick");
  await ws.active.get(id).steering;
  assert.deepEqual(session.steers, ["Same pick", "No new pick"]);
  const queued = ws.snapshot().queued[id];
  assert.deepEqual(queued.map(q => [q.text, q.steerFailed]), [["Reset effort", true], ["Reset source", true]]);
  session.finishCurrent();
  await done;
  for (const [index, expected] of [["work", undefined], [undefined, "high"]].entries()) {
    await until("reset reply " + index, () => session.turns.length === index + 2);
    const next = ws.active.get(id);
    assert.deepEqual([next.route.choice.source, next.route.choice.reasoningEffort], expected);
    session.finishCurrent();
    await next.done;
  }
  assert.equal(ws.queues.has(id), false);
});

test("ordinary group chats still queue even with one named speaker", async (t) => {
  const { ws, session } = busyWorkspace(t);
  const id = ws.createGroupChat(["pip", "scout"]);
  const done = ws.submit(id, "@Pip start");
  await until("group reply", () => session.turns.length === 1);
  ws.submit(id, "@Pip later", { delivery: "steer" });
  assert.equal(ws.snapshot().steerable[id], false);
  const [queued] = ws.snapshot().queued[id];
  assert.equal(queued.text, "@Pip later");
  ws.unqueue(id, queued.id);
  session.finishCurrent();
  await done;
});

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
  const { ws, session } = busyWorkspace(t);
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
