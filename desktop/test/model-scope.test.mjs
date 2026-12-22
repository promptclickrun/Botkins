// Where a chat's model comes from (Face spec page 29): its own choice, then its bot's, then the global default.
// Clearing a choice removes it, a change during a reply starts with the next message, and a channel runs on
// its own choice or its Lead's default.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { modelSwitchNote, modelSwitchSpoken } from "../src/shared/modelSwitch.ts";
import { authorize } from "../desktop/link/team.mjs";

const catalog = ["small-1", "mid-1", "big-1"].map((id) => ({ id, name: id, supportedReasoningEfforts: ["low", "medium", "high"] }));
const pick = (model, reasoningEffort) => ({ model, provider: "copilot", ...(reasoningEffort && { reasoningEffort }) });
const tick = () => new Promise((resolve) => setImmediate(resolve));

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-model-scope-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sent = [], steered = [];
  const gate = { on: false, waiting: [] };
  const make = (id, config) => {
    let model = config?.model;
    const handlers = new Set();
    const emit = (event) => handlers.forEach((fn) => fn(event));
    const session = {
      sessionId: id,
      rpc: { model: { switchTo: async (args) => { model = args.modelId; return { modelId: model }; } } },
      on: (fn) => (handlers.add(fn), () => handlers.delete(fn)),
      emit, abort: async () => {}, disconnect: async () => {},
      setModel: async (next) => { model = next; },
      switchModel: async (next) => { model = next?.model ?? next; },
      async send(options) {
        if (options?.mode === "immediate") { steered.push(options.prompt); return "steer"; }
        const messageId = id + ":" + sent.length;
        const ran = model;
        sent.push({ id, model: ran });
        emit({ type: "user.message", id: messageId, data: { messageId } });
        if (gate.on) await new Promise((resolve) => gate.waiting.push(resolve));
        emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: "answer" } });
        emit({ type: "session.idle", data: { mode: "interactive" } });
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
  const ws = new Workspace(join(dir, "data"), client, () => {});
  ws.state.settings.model = pick("small-1");
  const until = async (done) => { for (let i = 0; i < 2000 && !done(); i++) await tick(); assert.ok(done(), "timed out"); };
  const idle = (id) => until(() => !ws.active.has(id) && !ws.queues.get(id)?.length);
  return { ws, sent, steered, gate, until, idle, running: (id) => ws.effectiveModel(ws.chat(id)).model };
}
const receipts = (ws, id) => ws.chat(id).messages.filter((m) => m.modelSwitch);

test("a chat's own choice wins, then its bot's, then the global one, and clearing removes the choice", async (t) => {
  const { ws, running } = setup(t);
  const id = ws.createChat("pip");
  assert.equal(running(id), "small-1");
  await ws.setModel("bot", "pip", pick("mid-1"));
  const fresh = ws.createChat("pip");
  assert.equal(running(fresh), "mid-1", "a new chat takes the bot's default");
  await ws.setModel("chat", fresh, pick("big-1", "high"));
  assert.equal(running(fresh), "big-1");

  await ws.setModel("chat", fresh, null);
  assert.equal(Object.hasOwn(ws.chat(fresh), "model"), false, "nothing is copied in its place");
  assert.equal(running(fresh), "mid-1");
  await ws.setModel("bot", "pip", null);
  assert.equal(Object.hasOwn(ws.bot("pip"), "model"), false);
  const last = ws.createChat("pip");
  assert.equal(running(last), "small-1");
  await ws.setModel("global", null, pick("big-1"));
  assert.equal(running(last), "big-1", "an inherited value follows its source");
});

test("a chat says when its model is one it kept, and clearing it follows the bot again", async (t) => {
  const { ws, running } = setup(t);
  await ws.setModel("bot", "pip", pick("mid-1"));
  const id = ws.createChat("pip");
  await ws.send(id, "hello");
  await ws.setModel("bot", "pip", pick("big-1"));
  const row = () => ws.snapshot().chats.find((c) => c.id === id);
  assert.equal(row().model.model, "mid-1");
  assert.equal(row().modelKept, true);
  await ws.setModel("chat", id, null);
  assert.equal(row().modelKept, undefined);
  assert.equal(running(id), "big-1");
});

test("a change during a reply starts with the next message, says so, and is never steered into the reply", async (t) => {
  const { ws, sent, steered, gate, until, idle } = setup(t);
  const id = ws.createChat("pip");
  await ws.send(id, "first");
  gate.on = true;
  const turn = ws.send(id, "second");
  await until(() => gate.waiting.length === 1);
  await ws.setModel("chat", id, pick("big-1", "high"));

  assert.equal(ws.effectiveModel(ws.chat(id)).model, "small-1", "the reply under way keeps its model");
  assert.equal(ws.snapshot().steerable[id], false);
  const [line] = receipts(ws, id);
  assert.deepEqual([line.modelSwitch.from.model, line.modelSwitch.to.model, line.modelSwitch.scope, line.modelSwitch.next], ["small-1", "big-1", "chat", true]);
  assert.equal(modelSwitchNote(line), "This chat · Starts with your next message");
  assert.match(modelSwitchSpoken(line), /Starts with your next message/);

  ws.submit(id, "third", { delivery: "steer" });
  gate.on = false;
  gate.waiting.splice(0).forEach((go) => go());
  await turn;
  await idle(id);
  assert.deepEqual(steered, []);
  assert.deepEqual(sent.map((s) => s.model), ["small-1", "small-1", "big-1"]);
  assert.equal(ws.chat(id).turnModel, undefined, "nothing is left behind");
  assert.equal(receipts(ws, id).length, 1);
});

test("a global change during a reply waits too, and only touches chats that inherit it", async (t) => {
  const { ws, sent, gate, until, idle } = setup(t);
  const follows = ws.createChat("pip"), own = ws.createChat("scout");
  await ws.setModel("chat", own, pick("mid-1"));
  gate.on = true;
  const turns = [ws.send(follows, "go"), ws.send(own, "go")];
  await until(() => gate.waiting.length === 2);
  const before = receipts(ws, own).length;
  await ws.setModel("global", null, pick("big-1"));
  assert.equal(ws.effectiveModel(ws.chat(follows)).model, "small-1");
  assert.equal(receipts(ws, follows).at(-1).modelSwitch.scope, "global");
  assert.equal(receipts(ws, own).length, before);
  gate.on = false;
  gate.waiting.splice(0).forEach((go) => go());
  await Promise.all(turns);
  await ws.send(follows, "again");
  await idle(follows);
  assert.equal(sent.at(-1).model, "big-1");
});

test("a channel runs on its own choice, otherwise its Lead's default", async (t) => {
  const { ws, sent, running } = setup(t);
  await ws.setModel("bot", "pip", pick("mid-1"));
  await ws.setModel("bot", "scout", pick("big-1"));
  const id = ws.createTopicChannel(["pip", "scout"], "Plans");
  const models = async (text) => { const from = sent.length; await ws.send(id, text); return sent.slice(from).map((s) => s.model); };
  assert.equal(running(id), "mid-1");
  assert.deepEqual(await models("@Pip hello"), ["mid-1"]);
  assert.deepEqual(await models("@Scout hello"), ["mid-1"], "the Lead's default, not the specialist's");
  await ws.setModel("chat", id, pick("small-1"));
  assert.deepEqual(await models("@Scout again"), ["small-1"]);
  await ws.setModel("chat", id, null);
  assert.deepEqual(await models("@Scout once more"), ["mid-1"]);
  assert.equal(receipts(ws, id).at(-1).modelSwitch.scope, "lead");
  assert.equal(ws.bot("scout").model.model, "big-1", "the specialist's own default is untouched");
});

test("someone without permission can't change a chat's, a bot's or the global model", () => {
  const role = (agents) => ({ id: "r", name: "Role", perms: { agents, chats: ["create"], today: [], people: [], files: [] } });
  const team = (agents) => ({ roles: [role(agents)], members: [{ id: "ana", roleId: "r", name: "Ana" }], groups: [] });
  const ana = { kind: "member", memberId: "ana" };
  const lookups = { chat: [{ id: "c", botId: "pip", createdBy: "sam" }], bot: [{ id: "pip" }] };
  for (const args of [["chat", "c", {}], ["bot", "pip", {}], ["global", null, {}]]) {
    assert.equal(typeof authorize(ana, team(["chat"]), "setModel", args, lookups), "string", args[0]);
  }
});
