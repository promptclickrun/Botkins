import assert from "node:assert/strict";
import test from "node:test";
import type { AgentRequest, BotTask, ChatSummary, Project } from "../src/link/types";
import { studioCrew, studioWork } from "../src/features/projects/studio";

const project: Project = {
  id: "p", name: "House", createdAt: 1, lastUsed: 9,
  todos: [{ id: "paint", text: "Paint the door", done: false, createdAt: 2 }],
};
const chat = (id: string, extra: Partial<ChatSummary> = {}): ChatSummary => ({
  id, projectId: project.id, title: id, time: 5, count: 2, botId: "bot", ...extra,
});
const request = (chatId: string, id = chatId): AgentRequest => ({
  id, chatId, botId: "bot", title: "Choose a color", kind: "question",
});

test("Studio keeps distinct decisions in one chat and excludes unrelated or archived threads", () => {
  const chats = [chat("own", { projectChat: true }), chat("a"), chat("b", { time: 6 }), chat("old", { archived: true }), chat("other", { projectId: "q" })];
  const requests = [request("a", "first"), request("own"), request("a", "next"), request("old"), request("other"), request("missing"), { ...request("b"), nodeJob: true as const }];
  const model = studioWork(project, chats, [], requests, true);
  assert.deepEqual(model.waiting.map(({ request }) => request.id), ["first", "own", "next"]);
  assert.deepEqual(model.threads.map((c) => c.id), ["b", "a"]);
  assert.deepEqual(studioWork(project, chats, [], requests.slice(1), false).waiting.map(({ request }) => request.id), ["next"]);
});

test("Studio matches a plan item only via its task, keeping execution, orchestration and review addresses distinct", () => {
  const task: BotTask = {
    id: "task", title: "Pick paint", body: "", botId: "bot", projectId: "p", todoId: "paint", status: "working",
    priority: "normal", createdAt: 1, updatedAt: 4, createdBy: "person", chatId: "run", orchestrationChatId: "plan", reviewChatId: "review",
  };
  const tasks = [task, { ...task, id: "old", status: "archived" as const, chatId: "stale" }, { ...task, id: "other", projectId: "q", chatId: "other" }];
  const chats = ["run", "plan", "review", "stale", "other"].map((id) => chat(id, { projectId: undefined }));
  chats.push(chat("unrelated"));
  const requests = chats.map((c) => request(c.id));
  const model = studioWork(project, chats, tasks, requests, true);
  assert.deepEqual(model.waiting.map(({ request, todo }) => [request.chatId, todo?.id]), [
    ["run", "paint"], ["plan", "paint"], ["review", "paint"], ["unrelated", undefined],
  ]);
  assert.deepEqual(model.tasks.map((t) => t.id), ["task"]);
  assert.equal(studioWork(project, [chat("run", { projectId: "q" })], tasks, requests, true).waiting.length, 0);
});

test("The crew leads with the coordinator and recent participants, never unrelated, hidden or inaccessible bots", () => {
  const bots = ["other", "first", "hidden", "third", "lead", "removed", "fourth"].map((id) => ({
    id, name: id, hidden: id === "hidden", access: { all: id !== "removed", projects: [] },
  }));
  const chats = [chat("a", { botIds: ["hidden", "removed", "third", "fourth"] }), chat("b", { botId: "first", time: 10 })];
  const work = studioWork(project, chats, [], [], true);
  const crew = studioCrew({ ...project, coordinator: { botId: "lead" } }, bots, { access: { allBots: false } }, work);
  assert.deepEqual(crew.map((bot) => bot.id), ["lead", "first", "third"]);
});
