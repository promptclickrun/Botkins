// A workspace written by Botkins 0.17.99, the last release before Face (fixtures/release-0.17.99.json), opened by this
// version: the same bots, channels, routine, held flow, open question, tasks and models, with nothing run or answered twice.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Workspace } from "../desktop/workspace.mjs";
import { readWorkspaceState } from "../desktop/workspace-sqlite.mjs";
import { attentionOf } from "../src/face/attention.ts";
import { projectAttention } from "../src/projectWorkspaceLogic.ts";
import { channelList, findChannel } from "../src/shared/channel.ts";

const fixture = new URL("fixtures/release-0.17.99.json", import.meta.url);
const was = JSON.parse(readFileSync(fixture, "utf8"));
const copy = (value) => JSON.parse(JSON.stringify(value));
const pick = (list, ...fields) => Object.fromEntries(list.map((item) => [item.id, fields.map((field) => item[field] ?? null)]));

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "botkins-release-data-"));
  const dir = join(root, "data");
  mkdirSync(dir);
  cpSync(fixture, join(dir, "workspace.json"));
  const sessions = [];
  const none = async () => { sessions.push(1); throw new Error("no model"); };
  const client = async () => ({ createSession: none, resumeSession: none, deleteSession: async () => {}, listModels: async () => [] });
  const opened = [];
  const open = () => {
    const ws = new Workspace(dir, client, () => {});
    opened.push(ws);
    return ws;
  };
  t.after(() => {
    for (const ws of opened) ws.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { dir, open, sessions };
}

test("the last release's data opens in Face as it was, and what waits is where Face shows it", (t) => {
  const { dir, open, sessions } = setup(t);
  const ws = open();
  ws.flushSave();
  const now = readWorkspaceState(dir);
  for (const [list, ...fields] of [
    ["bots", "name", "role", "model"], ["projects", "name", "description", "todos"], ["chats", "title", "botId", "botIds", "projectId", "model", "messages", "topicChannel"],
    ["tasks", "title", "status", "botId", "projectId", "chatId", "todoId"], ["workflows", "name", "nodes", "edges"], ["workflowRuns", "status", "workflowId", "pendingApproval"],
  ]) assert.deepEqual(copy(pick(now[list], ...fields)), copy(pick(was[list], ...fields)), list);
  const routines = (state) => state.chats.flatMap((chat) => (chat.schedules ?? []).map(({ id, name, prompt, cadence, enabled }) => ({ chat: chat.id, id, name, prompt, cadence, enabled })));
  assert.equal(routines(was).length, 1);
  assert.deepEqual(copy(routines(now)), copy(routines(was)));
  assert.equal(sessions.length, 0, "opening it starts nothing");

  const state = { ...now, requests: ws.interactions.snapshot(), streams: {} };
  const channels = channelList(now.projects, now.chats, now.bots);
  assert.deepEqual(channels.map((channel) => channel.title).sort(), ["Atlas", "Launch week"], "a project and a topic channel, once each");
  assert.equal(findChannel(was.projects[0].id, now.projects, now.chats, now.bots).title, "Atlas", "an old project link");
  const { all } = attentionOf(state, now.bots);
  assert.deepEqual(all.map((item) => item.workflow?.pendingApproval.label), ["Push the release?"]);
  // A question its turn stopped waiting for stays open in its own chat, as before Face.
  assert.deepEqual(state.requests.map((request) => [request.id, request.chatId, request.detached]), [["q1", was.detachedQuestions[0].chatId, true]]);
  assert.deepEqual(projectAttention(state, was.projects[0].id), []);
});

test("the held flow and the open question are answered once, also after another start", async (t) => {
  const { open } = setup(t);
  const [run] = was.workflowRuns, [question] = was.detachedQuestions;
  const ws = open();
  await ws.workflows.respondApproval(run.id, run.pendingApproval.nodeId, "approved", "Go");
  await assert.rejects(async () => ws.workflows.respondApproval(run.id, run.pendingApproval.nodeId, "approved", "Go"), /not waiting/);
  ws.interactions.respond(question.id, { action: "answer", value: "Friday" });
  assert.throws(() => ws.interactions.respond(question.id, { action: "answer", value: "Friday" }), /already closed/);
  ws.flushSave();
  const again = open();
  assert.equal(again.workflows.getRun(run.id).pendingApproval ?? null, null);
  assert.deepEqual(again.interactions.snapshot(), []);
  assert.equal(again.chat(question.chatId).messages.filter((message) => message.role === "user" && /Friday/.test(message.text)).length, 1);
});

test("no task is lost with its channel or its bot, and each chat keeps its own model", async (t) => {
  const { open } = setup(t);
  const ws = open();
  const [bot] = was.bots, own = was.chats.find((chat) => chat.model);
  assert.deepEqual([ws.modelScope(ws.chat(own.id)), ws.chosenModel(ws.chat(own.id)).model], ["chat", own.model.model]);
  const inherits = ws.state.chats.find((chat) => chat.botId === bot.id && !chat.model && !chat.topicChannel);
  assert.deepEqual([ws.modelScope(inherits), ws.chosenModel(inherits).model], ["bot", bot.model.model]);
  const ids = () => ws.state.tasks.map((task) => task.id).sort();
  const before = ids();
  assert.ok(before.length);
  await ws.projects.remove(was.projects[0].id);
  assert.deepEqual(ids(), before);
  for (const task of ws.state.tasks) assert.ok(!task.projectId, "it no longer names a channel that is gone");
});
