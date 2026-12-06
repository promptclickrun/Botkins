// A project's own chat on the phone ("project-chat-v1"): who may answer, who the next message goes
// to, the words around it, the project's page without it, and the demo end to end.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { LinkHost } from "../link-host/index.mjs";
import { REMOTE_METHODS } from "../link-host/methods.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { TEAM_METHODS } from "../link-host/team.mjs";
import { archivesWhenLeft } from "../src/features/chat/habits";
import { buildProjectIndex, projectChats } from "../src/features/projects/logic";
import { agentCaption, agentFor, messageAgent, projectAgents, projectChatStatus } from "../src/features/projects/projectChat";
import { type FetchLike, LinkClient, pair } from "../src/link/client";
import type { Bot, ChatSummary, Project } from "../src/link/types";

const real = fetch as unknown as FetchLike;
const folders: string[] = [];
after(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

const bots = [
  { id: "pip", name: "Pip" },
  { id: "scout", name: "Scout", access: { projects: ["p1"] } },
  { id: "patch", name: "Patch" },
  { id: "ghost", name: "Ghost", hidden: true },
] as Bot[];
const chat = (id: string, more: Partial<ChatSummary> = {}): ChatSummary => ({ id, botId: "pip", title: id, time: 1, count: 0, ...more });

test("the agents of a project chat are the bots that can use the project, as on the computer", () => {
  assert.deepEqual(projectAgents(bots, undefined, { id: "p1" }).map((b) => b.id), ["pip", "scout", "patch"]);
  assert.deepEqual(projectAgents(bots, { access: { allBots: false } }, { id: "p1" }).map((b) => b.id), ["scout"]);
  assert.deepEqual(projectAgents(bots, undefined, undefined), []);
});

test("the next message goes to the person's pick, else the last agent, else the chat's bot", () => {
  const agents = projectAgents(bots, undefined, { id: "p1" });
  const room = chat("c", { projectChat: true, projectId: "p1", lastAgent: "scout" });
  assert.equal(agentFor(room, agents, "patch")?.id, "patch");
  assert.equal(agentFor(room, agents)?.id, "scout");
  assert.equal(agentFor({ botId: "pip" }, agents)?.id, "pip");
  // A pick that can't answer any more falls through.
  assert.equal(agentFor(room, agents, "ghost")?.id, "scout");
  assert.equal(agentFor({ botId: "gone" }, agents)?.id, "pip");
  // A model goes only with the agent it was picked for.
  const model = { model: "claude-sonnet-4.5", provider: "claude" };
  assert.deepEqual(messageAgent("scout", { botId: "scout", model }), { botId: "scout", model });
  assert.deepEqual(messageAgent("scout", { botId: "pip", model }), { botId: "scout" });
  assert.deepEqual(messageAgent("scout", undefined), { botId: "scout" });
  assert.equal(messageAgent(undefined, { botId: "pip" }), undefined);
});

test("the words: the caption above a message and the header line", () => {
  assert.equal(agentCaption({ botId: "pip" }, bots), "To Pip");
  assert.equal(agentCaption({ botId: "pip", model: { model: "gpt-5", provider: "codex" } }, bots, [{ id: "gpt-5", name: "GPT-5", provider: "codex" } as never]), "To Pip · GPT-5");
  assert.equal(agentCaption({ botId: "nobody" }, bots), "To Removed bot");
  assert.equal(agentCaption(undefined, bots), "");
  assert.equal(projectChatStatus({ botId: "pip", botIds: ["pip", "scout"] }, bots), "Project chat · Pip, Scout");
  assert.equal(projectChatStatus({ botId: "pip" }, bots), "Project chat · Pip");
});

test("a project's own chat is never archived when left empty, and is not one of its chats", () => {
  const left = { messages: 0, working: false, waiting: 0, draft: "" };
  assert.equal(archivesWhenLeft(chat("plain", { projectId: "p1" }), left), true);
  assert.equal(archivesWhenLeft(chat("own", { projectId: "p1", projectChat: true }), left), false);
  const chats = [chat("own", { projectId: "p1", projectChat: true, time: 9 }), chat("thread", { projectId: "p1", time: 5 })];
  assert.deepEqual(projectChats(chats, "p1").map((c) => c.id), ["thread"]);
  const index = (projectChat: boolean) =>
    buildProjectIndex({
      project: { id: "p1", todos: [] },
      chats,
      live: undefined,
      bots,
      settings: undefined,
      features: { jobs: true, projectChat, artifacts: false, spaces: false, changes: false },
    });
  // With the project chat, jobs move to the end of Work as "Worktree jobs", as on the computer.
  assert.deepEqual(index(false).work.map((row) => row.title), ["Jobs", "To-dos", "Chats"]);
  assert.deepEqual(index(true).work.map((row) => row.title), ["To-dos", "Chats", "Worktree jobs"]);
  assert.equal(index(true).recentChat?.id, "thread");
});

test("the link carries the project chat for the owner alone", () => {
  assert.ok(REMOTE_METHODS.has("projectChat"));
  assert.equal(TEAM_METHODS.projectChat, "owner");
});

test("the demo: one chat per project, the picked agent answers and joins, and the message says who it went to", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "botkins-project-chat-")));
  folders.push(dir);
  const backend = new MockBackend({ speed: 0.01 });
  const link = new LinkHost({ dir, backend, port: 0, extraHosts: ["127.0.0.1"], relay: false });
  await link.setEnabled(true);
  const paired = await pair(real, { hosts: ["127.0.0.1:" + link.port], code: link.startPairing().code }, { name: "Owner phone", platform: "ios" });
  const client = new LinkClient(paired, { fetch: real, onParts() {}, onState() {} });
  t.after(async () => {
    client.stop();
    await link.stop();
  });
  assert.ok(backend.capabilities.includes("project-chat-v1"));
  const project = backend.state.projects[0] as Project;
  const [first, second] = (backend.state.bots as Bot[]).filter((b) => !b.hidden);
  const id = await client.call<string>("projectChat", project.id);
  assert.equal(await client.call<string>("projectChat", project.id), id, "asking again gives the same chat");
  const own = () => (backend.state.chats as (ChatSummary & { messages: { role: string; agent?: unknown; botId?: string; runId?: string }[] })[]).find((c) => c.id === id)!;
  assert.equal(own().projectChat, true);
  assert.equal(own().title, project.name);
  await assert.rejects(client.call("setChatProject", id, null), /stays in its project/);

  const model = { model: "auto", provider: "copilot" };
  await client.call("send", id, "What's next?", { agent: { botId: second.id, model } });
  assert.deepEqual(own().messages.find((m) => m.role === "user")?.agent, { botId: second.id, model });
  assert.equal(own().lastAgent, second.id);
  assert.ok(own().botIds?.includes(first.id) && own().botIds?.includes(second.id), "the agent joined the chat");
  // The reply is the agent's.
  for (let i = 0; i < 200 && !own().messages.some((m) => m.role === "assistant" && !("interim" in m)); i++) await new Promise((r) => setTimeout(r, 25));
  const reply = own().messages.find((m) => m.role === "assistant");
  assert.equal(reply?.botId, second.id);

  // Sending a file in the project chat stores the attachment and surfaces it in the project's artifacts.
  const uploaded = await client.call<{ name: string; path: string }>("link.upload", { name: "brief.txt", data: Buffer.from("Launch brief").toString("base64") });
  await client.call("send", id, "Check the brief", {
    agent: { botId: first.id },
    attachments: [{ name: uploaded.name, path: uploaded.path }],
  });
  const attachedMsg = [...own().messages].reverse().find((m) => m.role === "user") as { attachments?: { name: string; path: string }[] } | undefined;
  assert.equal(attachedMsg?.attachments?.length, 1);
  assert.equal(attachedMsg?.attachments?.[0]?.name, "brief.txt");
  const { items } = await client.call<{ items: { name: string; path: string }[] }>("projectArtifacts", project.id);
  assert.ok(items.some((item) => item.name === "brief.txt" && item.path === uploaded.path), "project chat attachment becomes a project artifact");
});
