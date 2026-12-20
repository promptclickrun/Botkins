import assert from "node:assert/strict";
import test from "node:test";
import { fakeClient, tempDir, tick } from "./fake-copilot.mjs";
import { until } from "./quiet-turns.mjs";
import { Workspace } from "./starter.mjs";

const origin = { kind: "agent", agentId: "agent_" + "a".repeat(32), name: "Visitor", via: "external" };
const sender = { kind: "bot", botId: "pip", name: "Pip", chatId: "source", via: "teamwork" };
const externalTurns = [{ from: origin }, { from: sender, agentOrigin: origin }, { from: sender, runOrigin: origin }];

function setup(t) {
  const dir = tempDir(t);
  const { client, log } = fakeClient();
  const open = () => new Workspace(dir, client, () => {});
  let ws = open();
  t.after(() => ws.close());
  return { ws, log, restart: () => { ws.close(); return (ws = open()); } };
}

test("child work inherits the external limit across nesting, restart and late delivery, not as the display sender", (t) => {
  const { ws, restart } = setup(t);
  const chat = ws.chat(ws.createChat("pip"));
  const run = { id: "parent", chatId: chat.id };
  const child = ws.childWork.begin(chat, run, { from: origin }, "child", "Teammate", "Scout");
  assert.deepEqual(child.agentOrigin, origin);
  assert.notEqual(child.from?.kind, "agent");
  const nested = ws.childWork.begin(chat, run, child, "nested", "Subagent", "Draft");
  assert.deepEqual(nested.agentOrigin, origin);
  const resumed = restart();
  const restored = resumed.chat(chat.id);
  assert.deepEqual(restored.childWork.map((item) => item.agentOrigin), [origin, origin]);
  const turns = [];
  resumed.reactionTurn = async (_id, _prompt, options) => { turns.push(options); };
  resumed.childWork.recover();
  assert.deepEqual(turns[0].agentOrigin, origin);
  assert.deepEqual(turns[0].child.agentOrigin, origin);
  assert.equal(turns[0].from, undefined);
});

test("local teammate and subagent sessions keep the origin while the teammate transcript names the asking bot", async (t) => {
  const { ws, log } = setup(t);
  const chat = ws.chat(ws.createChat("pip"));
  const bot = ws.bot("pip");
  const run = { id: "parent", chatId: chat.id };
  const task = { run, from: sender, agentOrigin: origin };
  ws.active.set(chat.id, task);
  const opened = [];
  const open = ws.openSession.bind(ws);
  ws.openSession = (view, helper, run, child) => {
    opened.push(child.agentOrigin);
    return open(view, helper, run, child);
  };
  await ws.teamwork.ask(chat, bot, run, task, { teammate: "Scout", message: "Look up tides" });
  await ws.subagents.runTool(chat, bot, run, task, { task: "Summarize tides" });
  await tick();
  assert.deepEqual(opened, [origin, origin]);
  assert.deepEqual(chat.helpers.scout.messages[0].from, { ...sender, chatId: chat.id });
  assert.deepEqual(run.teamwork[0].from, chat.helpers.scout.messages[0].from);
  assert.equal(log.sent.length, 2);
  for (const [, prompt] of log.sent) assert.match(prompt, /Visitor, an external agent/);
});

test("a routed worker keeps the external restriction but only shares the role with its model", async (t) => {
  const { ws, log } = setup(t);
  const chat = ws.chat(ws.createChat("pip"));
  const run = { id: "parent", chatId: chat.id, agentOrigin: origin };
  const task = { run, from: sender };
  ws.active.set(chat.id, task);
  const result = await ws.subagents.runWorker(chat, ws.bot("pip"), run, task, {
    body: "Draft", routerWorker: true, readonly: true, policy: ws.state.settings.orchestrationRules,
  });
  assert.equal(result.status, "Done", result.error);
  await tick();
  const [[, prompt]] = log.sent;
  assert.match(prompt, /external agent/i);
  assert.doesNotMatch(prompt, /Visitor|agent_aaaa/);
});

test("external requests cannot discover or call peers, even via a retained tool or a host argument on a local ask", async (t) => {
  const { ws } = setup(t);
  const chat = ws.chat(ws.createChat("pip"));
  const bot = ws.bot("pip");
  const run = { id: "parent", chatId: chat.id };
  const task = { run };
  ws.active.set(chat.id, task);
  let calls = 0;
  ws.teamworkPeers = { available: () => true, hosts: async () => { calls++; return []; } };
  const tools = () => ws.teamwork.tools(bot, chat, run, task);
  const owner = new Map(tools().map((tool) => [tool.name, tool]));
  for (const { from, agentOrigin, runOrigin } of externalTurns) {
    Object.assign(task, { from, agentOrigin });
    run.agentOrigin = runOrigin;
    const local = tools();
    assert.deepEqual(local.map((tool) => tool.name), ["ask_teammate"]);
    assert.equal(local[0].parameters.properties.host, undefined);
    assert.doesNotMatch(ws.teamwork.brief(bot, chat), /list_host_teammates|list_node_hosts/);
    const args = { host: "elsewhere", teammate: "Scout", message: "Hello", project: "demo" };
    await assert.rejects(local[0].handler(args), /external agent/i);
    for (const name of ["list_host_teammates", "list_node_hosts", "list_node_files", "node_stat_file"]) {
      await assert.rejects(owner.get(name).handler(args), /external agent/i);
    }
  }
  assert.equal(calls, 0);
});

function projectFixture(t) {
  const fixture = setup(t);
  const { ws } = fixture;
  const id = ws.projects.create({ name: "Sample" });
  ws.coordinator.set(id, { botId: "pip" });
  const chat = ws.chat(ws.projects.projectChat(id));
  const sent = [];
  ws.submit = (chatId, text, options) => { sent.push({ chatId, text, options }); };
  return { ...fixture, id, chat, sent };
}

test("direct project prompts keep the display marker; inherited limits survive both thread paths and job restart", async (t) => {
  const { ws, restart, id, sent } = projectFixture(t);
  const expected = new Map();
  for (const context of [{ from: origin }, { agentOrigin: origin }]) {
    for (const where of ["chat", "checkout"]) {
      const { chatId } = await ws.coordinator.startThread(id, { botId: "scout", prompt: "Read", where }, context);
      expected.set(chatId, context.from);
      assert.equal(sent.at(-1).chatId, chatId);
      assert.deepEqual(sent.at(-1).options.agentOrigin, origin);
      assert.deepEqual(sent.at(-1).options.from, context.from);
    }
    const [jobId] = await ws.jobs.start(id, { botIds: ["scout"], prompt: "Check", where: "checkout", ...context });
    expected.set(jobId, context.from);
    assert.deepEqual(sent.at(-1).options.agentOrigin, origin);
    assert.deepEqual(sent.at(-1).options.from, context.from);
    ws.chat(jobId).job.setup = "running";
  }
  ws.save();
  const resumed = restart();
  resumed.submit = ws.submit;
  for (const [chatId, from] of expected) {
    const { thread, job } = resumed.chat(chatId);
    if (thread) assert.deepEqual(thread.agentOrigin, origin);
    if (job) assert.deepEqual(job.agentOrigin, origin);
    if (!thread) {
      resumed.jobs.startTurn(chatId);
      assert.equal(sent.at(-1).chatId, chatId);
      assert.deepEqual(sent.at(-1).options.agentOrigin, origin);
      assert.deepEqual(sent.at(-1).options.from, from);
    }
  }
});

test("external coordinator tools only start plain chats, never setup or Brief edits", async (t) => {
  const { ws, id, chat, sent } = projectFixture(t);
  ws.projects.get(id).folder = ws.dir;
  let setupCalls = 0;
  ws.jobs.setupOf = async () => { setupCalls++; throw new Error("Unexpected setup"); };
  const run = { id: "turn", coordinatorWake: 2 };
  const task = { run };
  ws.active.set(chat.id, task);
  const tools = () => new Map(ws.coordinator.tools(ws.bot("pip"), chat, run, task).map((tool) => [tool.name, tool]));
  const ownerTools = tools();
  for (const { from, agentOrigin, runOrigin } of externalTurns) {
    Object.assign(task, { from, agentOrigin });
    run.agentOrigin = runOrigin;
    const allowed = tools();
    assert.deepEqual([...allowed.keys()], ["thread_start", "thread_status"]);
    await assert.rejects(ownerTools.get("brief_update").handler({ text: "Edited" }), /external agent/i);
    const start = allowed.get("thread_start");
    assert.deepEqual(start.parameters.properties.where.enum, ["chat"]);
    const args = { bot: "scout", prompt: "Read" };
    for (const where of ["worktree", "checkout"]) await assert.rejects(start.handler({ ...args, where }), /chat/i);
    const result = JSON.parse(await start.handler(args));
    assert.equal(result.where, "chat");
    assert.deepEqual(sent.at(-1).options.agentOrigin, origin);
    assert.deepEqual(ws.chat(result.chatId).thread.agentOrigin, origin);
    assert.equal(ws.chat(result.chatId).thread.depth, 2);
  }
  assert.equal(sent.length, externalTurns.length);
  assert.equal(setupCalls, 0);
  assert.equal(ws.coordinator.brief(id).text, "");
});

function recordWakes(ws) {
  const wakes = [];
  ws.reactionTurn = async (_id, _prompt, options) => { wakes.push(options); };
  return wakes;
}

const start = (ws, id, context) => ws.coordinator.startThread(id, { botId: "scout", prompt: "Read", where: "chat" }, context);
const finish = (ws, thread) => ws.coordinator.turnEnded(ws.chat(thread.chatId), { id: "reply", status: "Completed" });

test("threads restored after restart share one delayed wake at their deepest level and retain external limits", async (t) => {
  const { ws, id, chat, restart } = projectFixture(t);
  const first = await start(ws, id, { from: origin });
  const second = await start(ws, id, { by: "coordinator", agentOrigin: origin, wake: { depth: 2 } });
  const resumed = restart();
  const wakes = recordWakes(resumed);
  resumed.active.set(chat.id, { run: { id: "busy" } });
  finish(resumed, first);
  finish(resumed, second);
  await tick();
  assert.equal(wakes.length, 0);
  resumed.active.delete(chat.id);
  resumed.coordinator.turnEnded(resumed.chat(chat.id), { id: "busy" });
  await tick();
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].coordinatorWake, 3);
  assert.deepEqual(wakes[0].agentOrigin, origin);
  assert.equal(wakes[0].from, undefined, "a result card isn't a direct message");
});

test("different agents' results never wake together, even when a later owner task finishes after restart", async (t) => {
  const { ws, id, chat, restart } = projectFixture(t);
  const first = await start(ws, id, { from: origin });
  const second = await start(ws, id, { agentOrigin: { ...origin, agentId: "agent_" + "b".repeat(32) } });
  const wakes = recordWakes(ws);
  finish(ws, first);
  finish(ws, second);
  await tick();
  assert.equal(wakes.length, 0);
  const resumed = restart();
  const later = recordWakes(resumed);
  resumed.coordinator.taskMoved({ id: "local", title: "Local", projectId: id }, "done");
  await tick();
  assert.equal(later.length, 0);
  assert.equal(resumed.chat(chat.id).messages.filter((m) => m.projectCard).length, 3, "cards are left for a person");
});

test("an external result arriving while an owner wake is gated cannot ride the earlier decision", async (t) => {
  const { ws, id } = projectFixture(t);
  ws.coordinator.set(id, { botId: "pip", routing: { gateWakes: true, model: { provider: "openrouter", model: "test" } } });
  const gate = Promise.withResolvers();
  ws.coordinator.ask = () => gate.promise;
  const wakes = recordWakes(ws);
  ws.coordinator.taskMoved({ id: "local", title: "Local", projectId: id }, "done");
  await tick();
  assert.equal(ws.coordinator.gating.has(id), true);
  finish(ws, await start(ws, id, { from: origin }));
  gate.resolve({ answers: { needs_coordinator: { p: 1 } } });
  await tick();
  await tick();
  assert.equal(ws.coordinator.gating.has(id), false);
  assert.equal(ws.coordinator.pending.has(id), false);
  assert.equal(wakes.length, 0);
});

test("a card arriving while the coordinator opens its session cannot enter a wake from a different sender", async (t) => {
  const { ws, id, chat, log } = projectFixture(t);
  const opening = Promise.withResolvers();
  const release = Promise.withResolvers();
  const open = ws.openSession.bind(ws);
  ws.openSession = async (...args) => {
    opening.resolve();
    await release.promise;
    return open(...args);
  };
  ws.coordinator.taskMoved({ id: "local", title: "Local", projectId: id }, "done");
  await opening.promise;
  const wake = ws.active.get(chat.id);
  finish(ws, await start(ws, id, { from: origin }));
  release.resolve();
  await wake.done;
  await tick();
  assert.equal(log.sent.length, 0);
});

test("a real external thread wakes a restricted coordinator and its old cards are not replayed in an owner wake", async (t) => {
  const { ws, log } = setup(t);
  const id = ws.projects.create({ name: "Sample" });
  ws.coordinator.set(id, { botId: "pip" });
  const chat = ws.chat(ws.projects.projectChat(id));
  const { chatId } = await start(ws, id, { from: origin });
  await until(() => ws.state.runs.some((r) => r.coordinatorWake && r.status === "Completed"), "external coordinator wake");
  const wake = ws.state.runs.find((r) => r.coordinatorWake);
  assert.deepEqual(wake.agentOrigin, origin);
  assert.deepEqual(ws.chat(chatId).messages[0].from, origin);
  const [sessionId, prompt] = log.sent.at(-1);
  assert.match(prompt, /Thread finished: Read/);
  assert.ok(!log.sessions.get(sessionId).toolNames().includes("brief_update"));
  ws.coordinator.taskMoved({ id: "local", title: "Local", projectId: id }, "done");
  await tick();
  await ws.active.get(chat.id)?.done;
  assert.equal(log.sent.length, 3, "the separate owner result still wakes its coordinator");
  const [ownerSession, ownerPrompt] = log.sent.at(-1);
  assert.match(ownerPrompt, /Task done: Local/);
  assert.doesNotMatch(ownerPrompt, /Thread finished: Read/);
  assert.ok(log.sessions.get(ownerSession).toolNames().includes("brief_update"));
});
