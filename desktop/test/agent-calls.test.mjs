// Agent calls in a chat: every bot that another bot or the person called (an @mention, a project
// chat's pick or routing, a teammate ask, a task handed to another bot) is a row in the chat's
// Workers notch (desktop/child-work.mjs), and two dividers in the chat history
// (src/shared/agentCalls.ts): "Alfie called Glory" where it was sent, "Glory responded" where it answered.
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir, tick } from "./fake-copilot.mjs";
import { childWorkList } from "../desktop/child-work.mjs";
import { beginCall, endCall } from "../desktop/groups.mjs";
import { callDividers, dividerSlot, incomingCallLine, sharedChat } from "../src/shared/agentCalls.ts";
import { workingCount } from "../src/shared/childWork.ts";
import { baseParts } from "../desktop/link/parts.mjs";

function setup(t, reply = async () => ({ data: { content: "ok" } })) {
  const fake = fakeClient(reply);
  const ws = new Workspace(join(tempDir(t), "data"), fake.client, () => {});
  return { ws, ...fake };
}
const bots = [
  { id: "alfie", name: "Alfie" },
  { id: "glory", name: "Glory" },
  { id: "scout", name: "Scout" },
];

test("an @mention in a group chat is a call: one notch row per called bot, with its model and steps", async (t) => {
  const { ws } = setup(t);
  const chatId = ws.createGroupChat(["pip", "scout"]);
  await ws.send(chatId, "@Scout check the build");
  await tick(20);
  const run = ws.state.runs.find((r) => r.chatId === chatId);
  assert.equal(run.calls?.length, 1, "only the named bot was called");
  assert.equal(run.calls[0].botId, "scout");
  assert.equal(run.calls[0].via, "mention");
  assert.equal(run.calls[0].status, "done");
  assert.ok(run.calls[0].finished >= run.calls[0].started);

  const rows = childWorkList(ws).filter((row) => row.chatId === chatId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "agent");
  assert.equal(rows[0].workerBotId, "scout");
  assert.equal(rows[0].status, "done");
  assert.equal(typeof rows[0].steps, "number");
  const open = ws.childWorkDetail(chatId, rows[0].id);
  assert.equal(open.id, rows[0].id, "Open finds the exact call");
  assert.equal(open.prompt, "@Scout check the build");
  assert.ok(Array.isArray(open.log));

  // A second mention in the same chat is a second row, never merged with the first.
  await ws.send(chatId, "@Scout and the tests");
  await tick(20);
  const again = childWorkList(ws).filter((row) => row.chatId === chatId && row.kind === "agent");
  assert.equal(again.length, 2, "two calls of the same kind are two rows");
  assert.notEqual(again[0].id, again[1].id);
});

test("a group turn without a mention calls nobody: every member answers in turn as before", async (t) => {
  const { ws } = setup(t);
  const chatId = ws.createGroupChat(["pip", "scout"]);
  await ws.send(chatId, "Hello both");
  await tick(20);
  const run = ws.state.runs.find((r) => r.chatId === chatId);
  assert.equal(run.calls, undefined);
  assert.equal(childWorkList(ws).filter((row) => row.chatId === chatId).length, 0);
});

test("call rows never leak into another chat, and Open from another chat finds nothing", async (t) => {
  const { ws } = setup(t);
  const a = ws.createGroupChat(["pip", "scout"]);
  const b = ws.createGroupChat(["pip", "scout"]);
  await ws.send(a, "@Scout look");
  await tick(20);
  const rows = childWorkList(ws);
  assert.equal(rows.filter((row) => row.chatId === b).length, 0);
  const [row] = rows.filter((r) => r.chatId === a);
  assert.equal(ws.childWorkDetail(b, row.id), null);
});

test("Stop on a running call stops that turn, and the row then reads stopped", async (t) => {
  const gate = Promise.withResolvers();
  const { ws } = setup(t, async () => ({ data: { content: await gate.promise } }));
  const chatId = ws.createGroupChat(["pip", "scout"]);
  const sent = ws.send(chatId, "@Scout think hard");
  await tick(20);
  const [row] = childWorkList(ws).filter((r) => r.chatId === chatId);
  assert.equal(row.status, "running");
  assert.equal(row.stoppable, true);
  const stopping = ws.stopHelper(chatId, row.id);
  gate.resolve("late");
  await stopping;
  await sent;
  await tick(20);
  const [after] = childWorkList(ws).filter((r) => r.chatId === chatId);
  assert.equal(after.id, row.id);
  assert.equal(after.status, "stopped");
  await assert.rejects(ws.stopHelper(chatId, row.id), /already answered|isn't working/);
});

test("beginCall is idempotent per run and bot, and endCall never rewrites an ended call", () => {
  const run = { id: "r1" };
  const first = beginCall(run, { id: "glory" }, { via: "mention", fromName: "Colt" }, 10);
  assert.equal(beginCall(run, { id: "glory" }, { via: "mention" }, 20), first, "a retried turn finds the same running call");
  endCall(first, "done", 30);
  endCall(first, "stopped", 40);
  assert.equal(first.status, "done");
  assert.equal(first.finished, 30);
  assert.equal(beginCall(run, { id: "glory" }, { via: "mention" }, 50), undefined, "an ended call is never begun again");
  assert.equal(run.calls.length, 1);
});

test("a task handoff leaves Workers in Later and comes back once when queued again", async (t) => {
  const { ws } = setup(t, async (_id, _options, session) => {
    await session.tool("task_create", { title: "Ship the patch", bot: "Scout", status: "later" });
    return { data: { content: "Saved for later" } };
  });
  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Hand this to Scout for later");
  const run = ws.state.runs[0];
  const [handoff] = run.taskHandoffs;
  const { taskId } = handoff;
  const task = ws.tasks.get(taskId);
  const rows = () => ws.snapshot().childWork;
  const dividers = () => callDividers(run, ws.state.bots).map(({ edge, live }) => [edge, live]);
  assert.deepEqual(dividers(), [["called", false]], "the handoff stays in chat history without a live mark");
  assert.deepEqual(rows(), []);
  assert.equal(ws.childWorkDetail(chatId, handoff.id), null);

  ws.tasks.move(taskId, "ready");
  assert.deepEqual(dividers(), [["called", true]]);
  const [row] = rows();
  assert.equal(row.kind, "task");
  assert.equal(row.label, "Ship the patch");
  assert.equal(row.taskId, taskId);
  assert.equal(row.status, "running");
  const detail = ws.childWorkDetail(chatId, handoff.id);
  assert.equal(detail.prompt, "Ship the patch");

  ws.tasks.move(taskId, "later");
  const parked = ws.snapshot();
  assert.equal(workingCount(parked.childWork), 0);
  assert.deepEqual(baseParts(parked, {}).childWork, [], "the phone receives an empty list");
  assert.equal(task.history.at(-1).to, "later");
  assert.equal(handoff.finished, undefined);
  await assert.rejects(ws.stopHelper(chatId, handoff.id), /isn't working/);

  ws.tasks.move(taskId, "ready");
  assert.deepEqual(rows().map((r) => [r.id, r.status]), [[handoff.id, "running"]]);
  ws.tasks.move(taskId, "done");
  assert.equal(rows()[0].status, "done");
  assert.ok(handoff.finished, "the task's end is recorded once, for its divider");
  const first = handoff.finished;
  ws.tasks.syncHandoffs(task);
  assert.equal(handoff.finished, first, "a later sync keeps the first end");
  ws.tasks.move(taskId, "later");
  assert.deepEqual(rows(), [], "a cached finished row also stays off the list");
});

test("a follow-up that parks its own handoff stays stoppable until the turn ends", async (t) => {
  let handoff, during;
  const { ws } = setup(t, async (_id, { prompt }, session) => {
    if (prompt.includes("Hand this off")) {
      await session.tool("task_create", { title: "Draft notes", bot: "Scout", status: "ready", pipeline: "none", review: "person" });
    } else if (prompt.includes("Park this task")) {
      await session.tool("task_update", { id: handoff.taskId, status: "later" });
      during = { lane: ws.tasks.get(handoff.taskId).status, rows: ws.snapshot().childWork, detail: ws.childWorkDetail(origin, handoff.id) };
    }
    return { data: { content: "Done." } };
  });
  t.after(() => ws.close());
  const origin = ws.createChat("pip");
  await ws.send(origin, "Hand this off to Scout");
  [handoff] = ws.state.runs[0].taskHandoffs;
  const task = ws.tasks.get(handoff.taskId);
  ws.tasks.start(task.id);
  await Promise.all(ws.locks.values());
  assert.equal(task.status, "review");

  await ws.send(task.chatId, "Park this task");
  assert.equal(during.lane, "later");
  assert.deepEqual(during.rows.map((row) => [row.id, row.status, row.stoppable]), [[handoff.id, "running", true]]);
  assert.equal(during.detail.id, handoff.id);
  assert.equal(during.detail.stoppable, true);
  assert.equal(task.status, "later");
  assert.deepEqual(ws.snapshot().childWork, []);
  assert.equal(ws.childWorkDetail(origin, handoff.id), null);
});

test("nested Router pre-work never gets a row of its own beside an agent call", (t) => {
  const { ws } = setup(t);
  const chatId = ws.createChat("pip");
  ws.state.runs.unshift({
    id: "r-n",
    chatId,
    time: Date.now(),
    status: "Working",
    agents: [
      { id: "tm-1", childWork: true, name: "Scout", status: "Running", started: Date.now() },
      { id: "draft-1", name: "Draft", parentAgentId: "tm-1", status: "Running", started: Date.now() },
    ],
    teamwork: [{ id: "tm-1", botId: "scout", fromBotId: "pip", message: "Check", status: "working", started: Date.now() }],
  });
  const rows = childWorkList(ws).filter((r) => r.chatId === chatId);
  assert.deepEqual(rows.map((r) => r.id), ["tm-1"]);
});

test("callDividers: one 'called' and one 'responded' per finished call, in order, the same after a reload", () => {
  const run = {
    id: "r1",
    botId: "alfie",
    calls: [{ id: "c1", botId: "glory", fromBotId: "alfie", via: "routed", status: "done", started: 100, finished: 400 }],
    teamwork: [
      { id: "a1", botId: "scout", fromBotId: "alfie", status: "answered", started: 200, finished: 300 },
      { id: "a2", botId: "glory", fromBotId: "alfie", status: "working", started: 250 },
    ],
  };
  const once = callDividers(run, bots);
  assert.deepEqual(once.map((d) => d.text), ["Alfie called Glory", "Alfie called Scout", "Alfie called Glory", "Scout responded", "Glory responded"]);
  assert.deepEqual(once.map((d) => d.at), [100, 200, 250, 300, 400]);
  assert.equal(once.filter((d) => d.callId === "a2").length, 1, "a call still working has its 'called' divider only");
  assert.equal(new Set(once.map((d) => d.id)).size, once.length, "each divider has its own id");
  // A reload or reconnect brings the same run as JSON: the same dividers in the same order, none twice.
  const reloaded = callDividers(JSON.parse(JSON.stringify(run)), bots);
  assert.deepEqual(reloaded, once);
});

test("callDividers words: a person's call, a stopped or failed call, a remote teammate, a task", () => {
  const dividers = callDividers(
    {
      id: "r2",
      calls: [{ id: "m1", botId: "glory", fromName: "Colt", via: "mention", status: "stopped", started: 1, finished: 2 }],
      teamwork: [
        { id: "x", botId: "proj", fromBotId: "alfie", status: "failed", started: 3, finished: 4, remote: { botName: "Proj" } },
        // A node_exec tool call is in the activity feed, not a divider.
        { id: "n", botId: "node:system.run", fromBotId: "alfie", status: "answered", started: 3, finished: 4, remote: { botName: "system.run" } },
      ],
      taskHandoffs: [{ id: "t", botId: "scout", fromBotId: "alfie", status: "archived", started: 5, finished: 6 }],
    },
    bots,
  );
  assert.deepEqual(dividers.map((d) => d.text), ["Colt called Glory", "Glory stopped", "Alfie called Proj", "Proj failed", "Alfie called Scout", "Scout stopped"]);
  // An older record with no end time: the end divider follows its start and never moves on reload.
  const legacy = callDividers({ id: "r3", teamwork: [{ id: "old", botId: "glory", fromBotId: "alfie", status: "answered", started: 9 }] }, bots);
  assert.deepEqual(legacy.map((d) => [d.text, d.at]), [["Alfie called Glory", 9], ["Glory responded", 9]]);
});

test("dividerSlot puts a divider after other dividers at the same moment and before the work it started", () => {
  const events = [{ at: 1, kind: "step" }, { at: 5, kind: "handoff" }, { at: 5, kind: "step" }, { at: 9, kind: "reply" }];
  assert.equal(dividerSlot(events, 5), 2);
  assert.equal(dividerSlot(events, 10), 4);
  assert.equal(dividerSlot(events, 0), 0);
});

test("incomingCallLine names who called this chat's bot", () => {
  assert.equal(incomingCallLine({ botId: "alfie", name: "Alfie" }, "glory", bots), "Alfie called Glory");
  assert.equal(incomingCallLine({ botId: "x", name: "Proj", hostName: "Mac Studio" }, "glory", bots), "Proj on Mac Studio called Glory");
  assert.equal(incomingCallLine({ kind: "bot", botId: "alfie" }, "glory", bots, "run-1"), "Live update from Alfie");
});

test("desktop keeps work and call dividers in the transcript and opens delegated threads from the rail", async () => {
  const { readFileSync } = await import("node:fs");
  const view = readFileSync(new URL("../src/ChatView.tsx", import.meta.url), "utf8");
  assert.equal(/AgentMessageRail|IncomingAgentRail|buildTurnDispatches/.test(view), false, "no agent rail in ChatView");
  assert.match(view, /callDividers\(run, state\.bots, "You", shown\)/, "agent calls are dividers, except in shared chats");
  assert.match(view, /<ChatDivider key=\{"call-"/, "drawn with the shared ChatDivider");
  assert.doesNotMatch(view, /<WorkerLedger\b/);
  assert.match(view, /const teammate = teammateThreads\(chatWorkers\)/, "only this chat's delegated work supplies a shortcut");
  assert.match(view, /<ComposerDockContext\.Provider value=\{[^]*?<ContextRail[^]*?own=\{teammate \? \[\{ [^}]*openWorker\(teammate\.id \?\? AGENTS_LIST\) \}\] : \[\]\}/,
    "one thread opens directly, several open the list and ordinary work adds nothing");
  assert.match(view, /<LiveSegment[^]*?<Ripple /);
  const route = readFileSync(new URL("../src/TurnRoute.tsx", import.meta.url), "utf8");
  assert.match(route, /export function HandoffDivider[^]*<ChatDivider /, "model handoffs share the same divider");
});

/** The workspace's dividers for one chat, as both apps draw them, plus each call's row and reply. */
function callView(ws, chatId) {
  const runs = ws.state.runs.filter((r) => r.chatId === chatId);
  const dividers = runs.flatMap((run) => callDividers(run, ws.state.bots, "You").map((d) => d.id + "|" + d.text));
  const rows = childWorkList(ws).filter((row) => row.chatId === chatId).map((row) => row.id + "|" + row.kind + "|" + row.workerBotId + "|" + row.status).sort();
  return { dividers, rows };
}

test("an ordinary project chat turn is a call to its own agent: one row, one called/responded pair, the same after a reload", async (t) => {
  const dir = tempDir(t);
  const fake = fakeClient(async (id) => ({ data: { content: "Reply from " + id.split("-").at(-1) } }));
  const ws = new Workspace(join(dir, "data"), fake.client, () => {});
  const projectId = ws.projects.create({ name: "Site" });
  const chatId = ws.projects.projectChat(projectId, "pip");
  await ws.send(chatId, "What is next on the site?");
  await tick(20);

  const run = ws.state.runs.find((r) => r.chatId === chatId);
  assert.equal(run.agent, undefined, "no agent was picked: the chat's own answered");
  assert.deepEqual(run.calls.map((c) => [c.id, c.botId, c.via, c.status]), [[run.id + ":call:pip", "pip", "project", "done"]]);
  const reply = ws.chat(chatId).messages.filter((m) => m.role === "assistant");
  assert.equal(reply.length, 1);
  assert.equal(reply[0].botId, "pip");
  assert.equal(reply[0].text, "Reply from pip");

  const before = callView(ws, chatId);
  assert.deepEqual(before.rows, [run.id + ":call:pip|agent|pip|done"]);
  assert.deepEqual(before.dividers, [run.id + ":call:pip:called|You called Pip", run.id + ":call:pip:ended|Pip responded"]);
  assert.equal(ws.childWorkDetail(chatId, run.id + ":call:pip").result, "Reply from pip");

  // The agent the person picks for a message is a call too, from the same path.
  ws.save?.();
  ws.close();
  const again = new Workspace(join(dir, "data"), fake.client, () => {});
  t.after(() => again.close());
  assert.deepEqual(callView(again, chatId), before, "a reload shows the same row and the same one pair of dividers");
  assert.equal(again.chat(chatId).messages.filter((m) => m.role === "assistant")[0].text, "Reply from pip");
});

test("a group message that @mentions every member calls each of them; a message naming nobody calls nobody", async (t) => {
  const dir = tempDir(t);
  const fake = fakeClient(async (id) => ({ data: { content: "Reply from " + id.split("-").at(-1) } }));
  const ws = new Workspace(join(dir, "data"), fake.client, () => {});
  const chatId = ws.createGroupChat(["pip", "scout"]);
  await ws.send(chatId, "@Pip @Scout both of you, please");
  await tick(20);
  const run = ws.state.runs.find((r) => r.chatId === chatId);
  assert.deepEqual(run.speakers, ["pip", "scout"]);
  assert.deepEqual(run.calls.map((c) => [c.id, c.botId, c.via, c.status]), [
    [run.id + ":call:pip", "pip", "mention", "done"],
    [run.id + ":call:scout", "scout", "mention", "done"],
  ]);
  const replies = ws.chat(chatId).messages.filter((m) => m.role === "assistant").map((m) => [m.botId, m.text]);
  assert.deepEqual(replies, [["pip", "Reply from pip"], ["scout", "Reply from scout"]]);

  const before = callView(ws, chatId);
  assert.deepEqual(before.rows, [run.id + ":call:pip|agent|pip|done", run.id + ":call:scout|agent|scout|done"]);
  for (const [id, name] of [["pip", "Pip"], ["scout", "Scout"]]) {
    assert.equal(before.dividers.filter((d) => d.endsWith("|You called " + name)).length, 1, name + " called once");
    assert.equal(before.dividers.filter((d) => d.endsWith("|" + name + " responded")).length, 1, name + " responded once");
    assert.ok(before.dividers.indexOf(run.id + ":call:" + id + ":called|You called " + name) < before.dividers.indexOf(run.id + ":call:" + id + ":ended|" + name + " responded"));
  }

  // "@everyone" names them all as well; a message with no mention keeps the plain group turn.
  await ws.send(chatId, "Thanks both");
  await tick(20);
  const plain = ws.state.runs.find((r) => r.chatId === chatId && r.id !== run.id);
  assert.deepEqual(plain.speakers, ["pip", "scout"]);
  assert.equal(plain.calls, undefined, "no mention, no call");

  ws.close();
  const again = new Workspace(join(dir, "data"), fake.client, () => {});
  t.after(() => again.close());
  assert.deepEqual(callView(again, chatId), before, "a reload keeps the two rows and one pair per speaker");
});

test("a call's model shows on its row while the bot works, and stays when the turn fails", async (t) => {
  const gate = Promise.withResolvers();
  const fake = fakeClient(async () => ({ data: { content: await gate.promise } }), { current: () => ({ modelId: "model-x", reasoningEffort: "high" }) });
  const ws = new Workspace(join(tempDir(t), "data"), fake.client, () => {});
  const chatId = ws.createGroupChat(["pip", "scout"]);
  const sent = ws.send(chatId, "@Scout think");
  await tick(30);
  const running = childWorkList(ws).find((r) => r.chatId === chatId);
  assert.equal(running.status, "running");
  assert.match(running.model, /model-x$/, "the model is on the row before the reply");
  assert.equal(running.reasoningEffort, "high");
  gate.reject(Object.assign(new Error("boom"), { code: "PROVIDER_ERROR" }));
  await sent;
  await tick(30);
  const failed = childWorkList(ws).find((r) => r.id === running.id);
  assert.equal(failed.status, "failed");
  assert.match(failed.model, /model-x$/, "a failed call keeps the model it ran on");
  assert.equal(failed.reasoningEffort, "high");
});

test("in a shared chat no line says who called whom; a failed or stopped bot without a reply still has one, by name", () => {
  const run = {
    id: "s", botId: "alfie",
    calls: [
      { id: "c1", botId: "glory", via: "mention", status: "done", started: 1, finished: 5 },
      { id: "c2", botId: "scout", via: "mention", status: "failed", started: 2, finished: 6 },
    ],
    teamwork: [{ id: "a1", botId: "glory", fromBotId: "alfie", status: "stopped", started: 3, finished: 4 }],
  };
  assert.deepEqual(callDividers(run, bots, "You", new Set()).map((d) => d.text), ["Glory stopped", "Scout failed"]);
  // Already shown by a reply, or by the failure said under the turn: nothing more.
  assert.deepEqual(callDividers(run, bots, "You", new Set(["glory", "scout"])), []);
  // A one-bot chat is as it was.
  assert.equal(callDividers(run, bots).length, 6);
  assert.deepEqual(
    [{ botIds: ["a", "b"] }, { botIds: ["a"], topicChannel: {} }, { projectChat: true }, { thread: { by: "person" } }, { botIds: ["a"] }, {}].map(sharedChat),
    [true, true, true, true, false, false],
  );
});
