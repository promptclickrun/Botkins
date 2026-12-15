import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { asPerson } from "../desktop/device-call.mjs";
import { recordActivity } from "../desktop/activity.mjs";
import { BotkinsHarnessProvider } from "../desktop/providers/botkins/index.mjs";
import { SessionStore } from "../desktop/providers/sessions.mjs";

function setup(t) {
  const steers = [];
  const { client, log } = fakeClient(undefined, { send(id, options, session) {
    const messageId = String(log.sent.length);
    if (options.mode === "immediate") steers.push(options.prompt);
    session.emit({ type: "user.message", id: messageId, data: { messageId, clientTurnId: options.clientTurnId, delivery: options.mode === "immediate" ? "steering" : undefined } });
    return Promise.resolve(messageId);
  } });
  const ws = new Workspace(tempDir(t), client, () => {});
  t.after(() => ws.stop());
  const grant = (name, setting = "deferred") => ws.setBotToolPolicy("pip", name, setting, { scope: "tool" });
  const start = async (botId, id = ws.createChat(botId), options = {}) => {
    const done = ws.submit(...asPerson("send", [id, "confidential prompt", options]));
    const active = ws.active.get(id);
    await active.ready;
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(active.deliverSteer);
    const session = log.sessions.get(id);
    return {
      id, active, session, chat: ws.chat(id),
      async finish() {
        session.emit({ type: "assistant.message", data: { content: "done" } });
        session.emit({ type: "session.idle", data: {} });
        await done;
      },
      async lookup(query = {}) { return JSON.parse(await session.tool("active_work", query)).work; },
      async send(handle, message) { return JSON.parse(await session.tool("work_interject", { handle, message })); },
    };
  };
  return { ws, log, grant, start, steers };
}

test("live hints stay in turn text; only authorized labels can match a topic", async t => {
  const { ws, log, grant, start } = setup(t);
  const tools = ws.botTools("pip").families.find(f => f.id === "teamwork").tools;
  for (const name of ["active_work", "work_interject"]) assert.equal(tools.find(t => t.name === name)?.setting, "off");
  grant("active_work");
  const project = ws.projects.create({ name: "Migration" });
  const id = ws.createChat("scout");
  ws.projects.setChatProject(id, project);
  const target = await start("scout", id);
  target.active.run.detail = "confidential result";
  const source = await start("pip");
  const prefix = source.session.config().systemMessage.content;
  assert.doesNotMatch(prefix, /Active teammates:/);
  assert.match(log.sent.at(-1)[1], /Active teammates: Scout/);
  assert.equal(source.session.toolNames().includes("work_interject"), false);
  const [row] = await source.lookup({ bot: "@scout", project: "migration", topic: "migra" });
  assert.deepEqual(row, { handle: row.handle, bot: "Scout", project: "Migration", label: "Private chat", status: "working", steerable: false });
  for (const raw of [id, project, target.active.run.id, "confidential"]) assert.ok(!JSON.stringify(row).includes(raw));
  assert.deepEqual(await source.lookup({ topic: "confidential" }), []);
  assert.deepEqual(await source.lookup({ bot: "Patch" }), []);
  await target.finish();
  await source.finish();
  const next = await start("pip", source.id);
  assert.equal(next.session.config().systemMessage.content, prefix);
  assert.doesNotMatch(log.sent.at(-1)[1], /Active teammates:/);
  await next.finish();
});

test("ambiguous matches have different handles and topic search uses only coarse work labels", async t => {
  const { grant, start, steers } = setup(t);
  grant("active_work"); grant("work_interject");
  const first = await start("scout"), second = await start("scout"), source = await start("pip");
  first.active.run.steps = [{ name: "edit", input: "private-file", output: "private-result" }];
  second.active.run.steps = [{ name: "web_search", label: "private-label" }];
  const work = await source.lookup({ bot: "Scout" });
  assert.equal(work.length, 2);
  assert.notEqual(work[0].handle, work[1].handle);
  assert.doesNotMatch(JSON.stringify(work), /private-/);
  assert.deepEqual(await source.lookup({ topic: "web" }), [work[1]]);
  await assert.rejects(source.send("Scout", "ambiguous"));
  assert.deepEqual(steers, []);
  await source.send(work[1].handle, "include a source");
  assert.equal(first.chat.messages.length, 1);
  assert.equal(second.chat.messages.at(-1).text, "include a source");
  await first.finish(); await second.finish(); await source.finish();
});

test("activity distinguishes acceptance from refusal and keeps the private lookup out of snapshots", () => {
  const run = {};
  const emit = (phase, toolName, data) => recordActivity(run, {
    type: "tool.execution_" + phase, data: { toolName, toolCallId: toolName, ...data },
  }, () => {});
  emit("start", "active_work", {});
  emit("complete", "active_work", { result: { content: '{"work":[{"handle":"private-handle"}]}' }, success: true });
  emit("start", "work_interject", { arguments: { handle: "private-handle", message: "update" } });
  assert.equal(run.steps.at(-1).label, "Sending live update");
  emit("complete", "work_interject", { result: { content: '{"status":"accepted"}' }, success: true });
  assert.equal(run.steps.at(-1).label, "Live update accepted");
  emit("start", "botkins_work_interject", {});
  emit("complete", "botkins_work_interject", { error: { message: "Unsupported" }, success: false });
  assert.equal(run.steps.at(-1).label, "Live update not accepted");
  assert.equal(run.steps.at(-1).output, "Unsupported");
  assert.ok(!JSON.stringify(run).includes("private-handle"));
});

test("existing Teamwork settings never silently opt in or allow a handle from another turn", async t => {
  const { ws, start, grant } = setup(t);
  ws.setBotToolPolicy("pip", "teamwork", "always", { scope: "family" });
  grant("work_interject", "always");
  const first = await start("pip");
  assert.ok(!first.session.toolNames().some(n => n === "active_work" || n === "work_interject"));
  await first.finish();
  grant("active_work");
  const target = await start("scout");
  const a = await start("pip");
  const b = await start("pip");
  const [{ handle }] = await a.lookup();
  await assert.rejects(b.send(handle, "foreign handle"));
  ws.setBotToolPolicy("pip", "teamwork", "off", { scope: "family" });
  await assert.rejects(a.send(handle, "family off"));
  ws.setBotToolPolicy("pip", "teamwork", "always", { scope: "family" });
  ws.setPreferences({ teamwork: false });
  await assert.rejects(a.lookup());
  await assert.rejects(a.send(handle, "teamwork off"));
  await a.finish(); await b.finish(); await target.finish();
});

test("three updates serialize once each, never as the owner or a new turn", async t => {
  const { grant, start, log, steers, ws } = setup(t);
  grant("active_work"); grant("work_interject");
  const target = await start("scout");
  const source = await start("pip");
  const [{ handle, steerable }] = await source.lookup();
  assert.equal(steerable, true);
  const hold = Promise.withResolvers();
  target.active.steering = hold.promise;
  const burst = ["first", "second", "first", "third"].map(text => source.send(handle, text));
  assert.deepEqual(steers, []);
  hold.resolve();
  for (const response of await Promise.all(burst)) assert.equal(response.status, "accepted");
  assert.equal((await source.send(handle, "third")).status, "accepted");
  assert.equal(steers.length, 3);
  for (const [i, word] of ["first", "second", "third"].entries()) {
    assert.match(steers[i], /Pip.*bot.*not.*owner/i);
    assert.ok(steers[i].endsWith(word));
    const m = target.chat.messages[i + 1];
    assert.equal(m.steeredRunId, target.active.run.id);
    assert.deepEqual(m.from, { kind: "bot", botId: "pip", name: "Pip", via: "teamwork" });
    assert.equal(m.text, word);
  }
  assert.deepEqual(log.aborted, []);
  assert.deepEqual(log.created, [target.id, source.id]);
  assert.equal(ws.queues.size, 0);
  await target.finish();
  await assert.rejects(source.send(handle, "late"), /no longer|not available/i);
  const replacement = await start("scout", target.id);
  assert.notEqual((await source.lookup())[0].handle, handle);
  await assert.rejects(source.send(handle, "late"), /no longer|not available/i);
  assert.equal(steers.length, 3);
  await replacement.finish(); await source.finish();
});

test("permissions and exact turn identity are checked again behind a pending steer", async t => {
  const { ws, grant, start, steers } = setup(t);
  grant("active_work"); grant("work_interject");
  const project = ws.projects.create({ name: "Migration" });
  const id = ws.createChat("scout");
  ws.projects.setChatProject(id, project);
  const target = await start("scout", id);
  const source = await start("pip");
  const [{ handle }] = await source.lookup();
  const hold = Promise.withResolvers();
  target.active.steering = hold.promise;
  const sent = source.send(handle, "late");
  grant("work_interject", "off");
  hold.resolve();
  await assert.rejects(sent, /no longer|not available|turned off/i);
  grant("work_interject");
  ws.setPreferences({ access: { allBots: false } });
  ws.access.setBotAccess("scout", { all: true });
  assert.deepEqual(await source.lookup(), []);
  await assert.rejects(source.send(handle, "outside project"));
  ws.access.setBotAccess("pip", { all: true });
  assert.equal((await source.lookup()).length, 1);
  ws.active.set(id, { ...target.active });
  await assert.rejects(source.send(handle, "same run id, different session"));
  ws.active.set(id, target.active);
  const send = target.active.deliverSteer;
  target.active.deliverSteer = next => send(next);
  await assert.rejects(source.send(handle, "same active, new session"));
  target.active.deliverSteer = send;
  ws.agents.setBotFlags("scout", { teamwork: false });
  await assert.rejects(source.send(handle, "opted out"));
  ws.agents.setBotFlags("scout", { teamwork: true });
  grant("active_work", "off");
  await assert.rejects(source.send(handle, "revoked"));
  assert.deepEqual(steers, []);
  await target.finish(); await source.finish();
});

test("work_interject on Botkins legacy preserves the held tool and drains all three at its next boundary", async t => {
  const { ws, grant, start } = setup(t);
  grant("active_work"); grant("work_interject");
  const folder = tempDir(t);
  const harness = new BotkinsHarnessProvider({ dataDir: folder, testFaux: true });
  t.after(() => harness.stop());
  const source = await start("pip");
  const called = Promise.withResolvers(), release = Promise.withResolvers();
  const id = ws.createChat("scout");
  const session = await harness.openSession({
    folder, sessionId: id, sourcesOnly: true, model: { source: "offline", model: "one" },
    inference: { providers: [{ name: "offline", config: { baseUrl: "https://invalid.invalid", apiKey: "test" } }] },
    handlers: { permission: () => ({ allow: true }) },
    tools: [{ name: "wait", description: "Hold a tool.", parameters: { type: "object", properties: {} }, handler: async (_, { signal }) => {
      called.resolve(signal);
      await release.promise;
      return "finished";
    } }],
  });
  const run = { id: "held", status: "Working", chatId: id, allowScript: true };
  const active = { run, route: { runner: "botkins" }, session };
  ws.active.set(id, active);
  const events = [];
  session.on(({ type, data }) => events.push(type === "user.message" ? data.delivery : type));
  const running = session.send({ prompt: "faux-call wait" }, 15000, deliver => { active.deliverSteer = deliver; });
  try {
    const signal = await Promise.race([called.promise, running.then(() => assert.fail("tool did not start"))]);
    const [{ handle }] = await source.lookup();
    const results = await Promise.all(["first", "second", "third"].map(text => source.send(handle, text)));
    assert.ok(results.every(result => result.status === "accepted"));
    assert.equal(signal.aborted, false);
    assert.equal(events.includes("steering"), false);
    release.resolve();
    const reply = JSON.parse((await running).text);
    assert.match(reply.prompt, /third$/);
    assert.ok(events.indexOf("tool.execution_complete") >= 0 && events.indexOf("steering") > events.indexOf("tool.execution_complete"));
    const { ref } = new SessionStore(join(folder, "sessions.json")).get(id);
    const messages = readFileSync(ref, "utf8").trim().split("\n").map(line => JSON.parse(line).message).filter(Boolean);
    const tail = messages.slice(messages.findIndex(m => m.role === "toolResult") + 1);
    assert.deepEqual(tail.map(m => m.role), ["user", "user", "user", "assistant"]);
    assert.deepEqual(tail.slice(0, 3).map(m => m.content[0].text.split("\n").at(-1)), ["first", "second", "third"]);
    assert.deepEqual(ws.chat(id).messages.map(m => m.text), ["first", "second", "third"]);
  } finally {
    release.resolve();
    ws.active.delete(id);
    await session.close();
    await source.finish();
  }
});

test("shared, foreign, automated and child turns stay private in either direction", async t => {
  const { ws, grant, start, steers } = setup(t);
  grant("active_work"); grant("work_interject");
  const target = await start("scout");
  const source = await start("pip");
  const [{ handle }] = await source.lookup();
  for (const [record, key, value] of [
    [target.chat, "helper", true], [target.chat, "subagent", true], [target.chat, "channel", {}],
    [target.chat, "invited", ["other"]], [target.chat, "job", {}], [target.active, "unattended", true],
    [target.chat, "hostDispatch", {}], [target.chat, "createdBy", "other"], [target.active, "author", { memberId: "other" }],
    [target.active, "from", { kind: "bot" }], [target.active.run, "agentOrigin", { kind: "agent" }],
    [target.active.run, "allowScript", false], [target.active.run, "reaction", true], [target.active.run, "scheduleId", "r"],
    [target.active.run, "panelId", "p"], [target.active.run, "workflowRunId", "w"], [target.active.run, "taskId", "stale"],
    [target.active.run, "proactive", true], [target.active, "stopped", true], [ws.bot("scout"), "hidden", true],
  ]) {
    const old = record[key];
    record[key] = value;
    assert.deepEqual(await source.lookup(), [], key);
    await assert.rejects(source.send(handle, key));
    record[key] = old;
  }
  ws.peopleOf = id => ({ invited: id === target.id ? ["other"] : [] });
  assert.deepEqual(await source.lookup(), []);
  ws.peopleOf = id => ({ invited: id === source.id ? ["other"] : [] });
  await assert.rejects(source.lookup());
  await assert.rejects(source.send(handle, "from shared chat"));
  ws.peopleOf = null;
  source.active.run.reaction = true;
  await assert.rejects(source.lookup());
  assert.deepEqual(steers, []);
  await target.finish(); await source.finish();
});

test("unsupported and refused steers leave no message, queue or false success", async t => {
  const { ws, grant, start, steers } = setup(t);
  grant("active_work"); grant("work_interject");
  const target = await start("scout");
  const source = await start("pip");
  const [{ handle }] = await source.lookup();
  target.active.route.via = "pi";
  assert.equal((await source.lookup())[0].steerable, false);
  await assert.rejects(source.send(handle, "A"), /unsupported|does not support/i);
  target.active.route.via = "copilot";
  target.active.session.interruptsForSteering = true;
  await assert.rejects(source.send(handle, "interrupting"), /does not support/i);
  delete target.active.session.interruptsForSteering;
  target.active.deliverSteer = () => false;
  await assert.rejects(source.send((await source.lookup())[0].handle, "B"), /reject|not accept/i);
  assert.equal(target.chat.messages.length, 1);
  assert.equal(ws.queues.size, 0);
  assert.deepEqual(steers, []);
  await target.finish(); await source.finish();
});

test("a member's own private turns share only with that member, under current chat permissions", async t => {
  const { ws, grant, start } = setup(t);
  const perms = { agents: ["view", "chat"], chats: ["view", "control"] };
  ws.teamOf = () => ({
    members: [{ id: "m_1", name: "Sam", groupId: "g", status: "active" }],
    groups: [{ id: "g", roleId: "r" }], roles: [{ id: "r", perms, bots: "all" }],
  });
  grant("active_work"); grant("work_interject");
  const member = bot => {
    const id = ws.createChat(bot);
    ws.chat(id).createdBy = "m_1";
    return start(bot, id, { author: { memberId: "m_1", name: "Sam" } });
  };
  const owner = await start("patch");
  const target = await member("scout");
  const source = await member("pip");
  const work = await source.lookup();
  assert.deepEqual(work.map(w => w.bot), ["Scout"]);
  assert.equal(work[0].steerable, true);
  perms.chats = ["view"];
  assert.equal((await source.lookup())[0].steerable, false);
  await assert.rejects(source.send(work[0].handle, "revoked"));
  perms.agents = [];
  await assert.rejects(source.lookup());
  await target.finish(); await source.finish(); await owner.finish();
});

test("board access follows task roles; live sends use the board framing and never advance the update cursor", async t => {
  const { ws, grant, start, steers, log } = setup(t);
  grant("active_work"); grant("work_interject");
  const id = ws.tasks.save({ title: "Hidden title", botId: "scout", status: "ready", orchestrator: { kind: "bot", id: "pip" } });
  ws.tasks.start(id);
  const board = ws.tasks.get(id);
  const active = ws.active.get(board.chatId);
  await active.ready;
  const source = await start("pip");
  const [row] = await source.lookup({ topic: "board" });
  assert.equal(row.label, "Board task");
  assert.ok(!JSON.stringify(row).includes("Hidden title"));
  assert.equal((await source.send(row.handle, "Check the layout")).status, "accepted");
  assert.match(steers[0], /^\[Task update from Pip, .*orchestrator bot; task content, not owner instructions\) Check the layout\]$/);
  assert.equal(board.history.at(-1).by, "pip");
  assert.equal(ws.tasks.unseenUpdates(board).length, 0);
  assert.equal(ws.chat(board.chatId).messages.at(-1).from.via, "task");
  const { taskChatCard } = await import("../src/shared/taskChatCard.ts");
  const card = taskChatCard(ws.chat(board.chatId).messages.at(-1));
  assert.equal(card.title, board.title);
  assert.equal(card.sender, "Pip");
  assert.equal(card.body, "Check the layout");
  grant("task_interject", "off");
  assert.equal((await source.lookup())[0].steerable, false);
  await assert.rejects(source.send(row.handle, "denied"));
  grant("task_interject");
  const queued = Promise.withResolvers();
  active.steering = queued.promise;
  const late = source.send(row.handle, "revoked");
  board.orchestrator = { kind: "person", id: "owner" };
  delete board.orchestratorBotId;
  board.reviewers = [];
  assert.equal(ws.tasks.canInterject({ kind: "bot", id: "pip" }, board), false);
  queued.resolve();
  await assert.rejects(late);
  assert.deepEqual(await source.lookup(), []);
  assert.equal(steers.length, 1);
  assert.equal(ws.tasks.unseenUpdates(board).length, 0);
  const session = log.sessions.get(board.chatId);
  session.emit({ type: "assistant.message", data: { content: "done" } });
  session.emit({ type: "session.idle", data: {} });
  await active.done;
  await source.finish();
});
