// A chat's model switch as a "<previous> → <selected>" divider (desktop/model-switch.mjs): each trigger makes
// exactly one, the cases that change nothing make none, both sides are always named, and the dividers stay in
// order across a restart. The sticky-parent switch of Botkins Router has its own labels.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { routerChoice } from "../desktop/router.mjs";
import { mainTranscript } from "../desktop/canvas.mjs";
import { modelSwitchLabels, modelSwitchMessage, sameChoice } from "../desktop/model-switch.mjs";

const KEY = "sk-or-secret-0123456789";
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function settle(ws) {
  for (let i = 0; i < 40; i++) {
    await tick();
    await Promise.all([...ws.active.values()].map((task) => task.done?.catch(() => {})));
  }
}
const catalog = [
  { id: "small-1", name: "Small", supportedReasoningEfforts: ["low", "medium", "high"] },
  { id: "mid-1", name: "Mid", supportedReasoningEfforts: ["low", "medium", "high"] },
  { id: "big-1", name: "Big", supportedReasoningEfforts: ["medium", "high"] },
];
const pool = [
  { provider: "copilot", model: "small-1", tier: "fast" },
  { provider: "copilot", model: "mid-1", tier: "balanced" },
  { provider: "copilot", model: "big-1", tier: "frontier" },
];

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-model-switch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const make = (id, config) => {
    const handlers = new Set();
    const session = {
      sessionId: id,
      rpc: { model: { switchTo: async (args) => ({ modelId: args.modelId }) } },
      on: (fn) => (handlers.add(fn), () => handlers.delete(fn)),
      emit: (event) => handlers.forEach((fn) => fn(event)),
      abort: async () => {},
      disconnect: async () => {},
      switchModel: async () => {},
      async send() {
        const messageId = id + ":" + Math.random();
        session.emit({ type: "user.message", id: messageId, data: { messageId } });
        session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: "answer from " + config?.model } });
        session.emit({ type: "session.idle", data: { mode: "interactive" } });
        return messageId;
      },
    };
    return session;
  };
  const client = async () => ({
    createSession: async (config) => make(config.sessionId, config),
    resumeSession: async (id, config) => make(id, config),
    deleteSession: async () => {},
    listModels: async () => catalog,
  });
  const open = () => {
    const ws = new Workspace(join(dir, "data"), client, () => {});
    ws.state.settings.model = { model: "mid-1", provider: "copilot" };
    ws.coordinator.fetch = async () => ({ ok: true, status: 200, json: async () => ({ answers: { tier: { fast: 0.2, balanced: 0.7, frontier: 0.1 } } }) });
    ws.coordinator.decisionEndpoint = () => ({ url: "https://openrouter.ai/api/alpha/decisions", headers: { authorization: "Bearer " + KEY }, secrets: [KEY] });
    return ws;
  };
  return { open };
}
const dividers = (ws, chatId) => ws.chat(chatId).messages.filter((m) => m.modelSwitch);
const lines = (ws, chatId) => dividers(ws, chatId).map((m) => m.text);
/** A chat with one finished turn, so it has a history to divide. */
async function chatWithHistory(ws) {
  const id = ws.createChat("pip");
  await ws.send(id, "hello");
  await settle(ws);
  return id;
}

test("labels: both sides always named, effort on both only when it changes, Router levels shown", () => {
  const cat = catalog.map((m) => ({ ...m, provider: "copilot" }));
  assert.deepEqual(modelSwitchLabels({ model: "small-1", provider: "copilot" }, { model: "big-1", provider: "copilot" }, cat), { from: "Small", to: "Big" });
  assert.deepEqual(modelSwitchLabels({ model: "mid-1", reasoningEffort: "low" }, { model: "big-1", reasoningEffort: "xhigh" }, cat), { from: "Mid · Low", to: "Big · Extra high" });
  assert.deepEqual(modelSwitchLabels({ model: "mid-1" }, { model: "mid-1", reasoningEffort: "high" }, cat), { from: "Mid · Default", to: "Mid · High" });
  assert.deepEqual(modelSwitchLabels(routerChoice("lite"), routerChoice("balanced"), cat), { from: "Botkins Router · Lite", to: "Botkins Router · Balanced" });
  assert.deepEqual(modelSwitchLabels({ model: "mid-1", reasoningEffort: "low" }, routerChoice("ultra"), cat), { from: "Mid", to: "Botkins Router · Ultra" });
  // A model the catalog doesn't know still has a readable name: never blank or "unknown".
  assert.deepEqual(modelSwitchLabels({ model: "claude-opus-5-5" }, { model: "gpt-6.2-sol" }, []), { from: "Claude Opus 5.5", to: "GPT-6.2 Sol" });
  assert.equal(modelSwitchMessage({ model: "mid-1", reasoningEffort: "low" }, { model: "mid-1", reasoningEffort: "low" }), null, "same model and effort: no divider");
  assert.equal(modelSwitchMessage(undefined, { model: "mid-1" }), null, "no previous model: no divider");
  assert.ok(sameChoice({ model: "mid-1" }, { model: "mid-1", provider: "copilot" }));
});

test("the model picker makes one divider; picking the same model and effort makes none", async (t) => {
  const ws = setup(t).open();
  const id = await chatWithHistory(ws);
  await ws.setModel("chat", id, { model: "big-1", provider: "copilot", reasoningEffort: "high" });
  assert.deepEqual(lines(ws, id), ["Mid · Default → Big · High"]);
  assert.equal(dividers(ws, id)[0].modelSwitch.cause, "picker");
  await ws.setModel("chat", id, { model: "big-1", provider: "copilot", reasoningEffort: "high" });
  assert.equal(dividers(ws, id).length, 1, "the same choice again is no switch");
  // It is never part of what a model reads.
  assert.doesNotMatch(mainTranscript(ws.chat(id), "Pip"), /→/);
});

test("/model makes one divider", async (t) => {
  const ws = setup(t).open();
  const id = await chatWithHistory(ws);
  await ws.applyModelCommand({ switchModel: async () => {} }, ws.chat(id), { model: "small-1", provider: "copilot" });
  assert.deepEqual(lines(ws, id), ["Mid → Small"]);
  assert.equal(dividers(ws, id)[0].modelSwitch.cause, "command");
});

test("a Router level change shows both levels", async (t) => {
  const ws = setup(t).open();
  await ws.setRouter({ enabled: true, pool });
  const id = await chatWithHistory(ws);
  await ws.setModel("chat", id, routerChoice("lite"));
  await ws.setModel("chat", id, routerChoice("balanced"));
  assert.deepEqual(lines(ws, id), ["Mid → Botkins Router · Lite", "Botkins Router · Lite → Botkins Router · Balanced"]);
  await ws.applyModelCommand(null, ws.chat(id), { model: "router", reasoningEffort: "ultra" });
  assert.equal(lines(ws, id).at(-1), "Botkins Router · Balanced → Botkins Router · Ultra");
});

test("a bot default edit leaves inherited and explicit chats alone across restart", async (t) => {
  const { open } = setup(t);
  const ws = open();
  const plain = await chatWithHistory(ws);
  const empty = ws.createChat("pip");
  const own = await chatWithHistory(ws);
  await ws.setModel("chat", own, { model: "small-1", provider: "copilot" });
  const before = dividers(ws, own).length;
  await ws.setModel("bot", "pip", { model: "big-1", provider: "copilot" });
  assert.deepEqual(lines(ws, plain), []);
  assert.equal(ws.snapshot().chats.find(c => c.id === plain).model.model, "mid-1");
  assert.equal(ws.chosenModel(ws.chat(empty)).model, "mid-1");
  assert.equal(dividers(ws, own).length, before, "a chat with its own model keeps it: no divider");
  ws.flushSave();
  const again = open();
  assert.equal(again.chosenModel(again.chat(plain)).model, "mid-1");
  assert.equal(again.chosenModel(again.chat(again.createChat("pip"))).model, "big-1");
  await again.setModel("chat", plain, null);
  assert.deepEqual(lines(again, plain), ["Mid → Big"]);
});

test("editing effort during a reply retains the current and next turn's choice", async (t) => {
  const ws = setup(t).open();
  const choice = { model: "mid-1", provider: "copilot", reasoningEffort: "low" };
  await ws.setModel("bot", "pip", choice);
  const id = ws.createChat("pip");
  const opened = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const open = ws.openSession.bind(ws);
  ws.openSession = async (...args) => {
    const session = await open(...args);
    opened.resolve();
    await resume.promise;
    return session;
  };
  const sending = ws.send(id, "first");
  await opened.promise;
  try {
    await ws.setModel("bot", "pip", { ...choice, reasoningEffort: "high" });
    assert.ok(ws.active.has(id));
    assert.deepEqual(ws.effectiveModel(ws.chat(id)), choice);
    assert.deepEqual(lines(ws, id), []);
  } finally {
    resume.resolve();
    await sending;
    await settle(ws);
  }
  await ws.send(id, "next");
  await settle(ws);
  assert.deepEqual(ws.effectiveModel(ws.chat(id)), choice);
  assert.equal(ws.effectiveModel(ws.chat(ws.createChat("pip"))).reasoningEffort, "high");
});

test("opening or creating a chat makes no divider, even when its model is set before the first message", async (t) => {
  const ws = setup(t).open();
  const id = ws.createChat("pip");
  await ws.setModel("chat", id, { model: "big-1", provider: "copilot" });
  assert.equal(dividers(ws, id).length, 0);
  ws.chat(id);
  assert.equal(dividers(ws, id).length, 0);
});

test("Router: a first pick and a kept sticky parent make no divider; a sticky-parent switch names both real models", async (t) => {
  const ws = setup(t).open();
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  await ws.setRouter({ enabled: true, pool });
  const id = ws.createChat("pip");
  await ws.setModel("chat", id, routerChoice("balanced"));
  await ws.send(id, "first");
  await settle(ws);
  await ws.send(id, "second");
  await settle(ws);
  assert.equal(dividers(ws, id).length, 0, "the router's own picks are not shown as switches");
  // The sticky model leaves the pool: the next turn moves the parent, and the person sees it.
  const was = ws.chat(id).router.choice;
  await ws.setRouter({ pool: pool.filter((e) => e.model !== was.model).concat([{ provider: "copilot", model: "small-1", tier: "balanced" }]).filter((e, i, all) => all.findIndex((x) => x.model === e.model) === i) });
  await ws.send(id, "third");
  await settle(ws);
  const [line] = dividers(ws, id);
  assert.ok(line, "a sticky-parent switch is shown");
  assert.equal(line.modelSwitch.cause, "router");
  assert.equal(line.modelSwitch.from.model, was.model);
  assert.notEqual(line.modelSwitch.to.model, was.model);
  assert.doesNotMatch(line.text, /Botkins Router/, "real parent models on both sides, not the Router's label");
  // It sits just before the message that ran on the new model.
  const messages = ws.chat(id).messages;
  const at = messages.indexOf(line);
  assert.equal(messages[at + 1].role, "user");
  assert.equal(messages[at + 1].text, "third");
});

test("A → B → C: two dividers in order, the same after a restart", async (t) => {
  const { open } = setup(t);
  const ws = open();
  const id = await chatWithHistory(ws);
  await ws.setModel("chat", id, { model: "small-1", provider: "copilot" });
  await ws.setModel("chat", id, { model: "big-1", provider: "copilot" });
  assert.deepEqual(lines(ws, id), ["Mid → Small", "Small → Big"]);
  const order = ws.chat(id).messages.map((m) => m.text);
  ws.flushSave();
  const again = open();
  assert.deepEqual(lines(again, id), ["Mid → Small", "Small → Big"]);
  assert.deepEqual(again.chat(id).messages.map((m) => m.text), order);
});

test("an explicit pick in a Project or group chat records one divider; a bot default leaves them alone", async (t) => {
  const { open } = setup(t);
  const ws = open();
  const id = await chatWithHistory(ws);
  Object.assign(ws.chat(id), { projectChat: true, projectId: "p1", botIds: ["pip", "scout"] });
  await ws.setModel("chat", id, { model: "small-1", provider: "copilot" });
  assert.deepEqual(lines(ws, id), ["Mid → Small"], "exactly one divider for the chat-level change");
  await ws.setModel("chat", id, { model: "small-1", provider: "copilot" });
  assert.equal(dividers(ws, id).length, 1, "the same model again: no divider");
  ws.flushSave();
  assert.deepEqual(lines(open(), id), ["Mid → Small"], "kept after a reload");
  // A group chat with no model of its own is not moved by one bot's default.
  const group = await chatWithHistory(ws);
  Object.assign(ws.chat(group), { botIds: ["pip", "scout"] });
  await ws.setModel("bot", "pip", { model: "big-1", provider: "copilot" });
  assert.equal(dividers(ws, group).length, 0);
  // A Project chat with no messages yet has nothing to divide.
  const empty = ws.createChat("pip");
  Object.assign(ws.chat(empty), { projectChat: true, projectId: "p1" });
  await ws.setModel("chat", empty, { model: "big-1", provider: "copilot" });
  assert.equal(dividers(ws, empty).length, 0);
});
