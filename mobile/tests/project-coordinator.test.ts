// A project's Coordinator on the phone ("project-coordinator-v1"): the coordinator answers by default, on its own
// model, the project page's Brief and Coordinator rows, the link's calls, and the demo end to end (the setting, the
// Brief, a thread and its result card in the project chat).
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { LinkHost } from "../link-host/index.mjs";
import { coordinatorArgs, REMOTE_METHODS } from "../link-host/methods.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { TEAM_METHODS } from "../link-host/team.mjs";
import { cardBadge, threadMatches } from "../src/features/projects/coordinator";
import { buildProjectIndex } from "../src/features/projects/logic";
import { agentFor, coordinatorModel } from "../src/features/projects/projectChat";
import { type FetchLike, LinkClient, pair } from "../src/link/client";
import type { Bot, ChatSummary, Project, ProjectBrief, ProjectThreadStatus } from "../src/link/types";

const real = fetch as unknown as FetchLike;
const folders: string[] = [];
after(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

const agents = [{ id: "pip" }, { id: "scout" }];

test("the coordinator answers when nobody is picked, before the last agent", () => {
  const room = { botId: "pip", lastAgent: "pip" };
  assert.equal(agentFor(room, agents, undefined, "scout")?.id, "scout");
  assert.equal(agentFor(room, agents, "pip", "scout")?.id, "pip", "the person's pick comes first");
  assert.equal(agentFor(room, agents, undefined, "gone")?.id, "pip", "a coordinator who can't answer is skipped");
});

test("the coordinator's model and thinking, when the person picks none", () => {
  const base = { model: "auto", provider: "copilot" };
  assert.equal(coordinatorModel(undefined, "pip", base), undefined);
  assert.equal(coordinatorModel({ botId: "scout", thinking: "high" }, "pip", base), undefined, "only for the coordinator");
  assert.deepEqual(coordinatorModel({ botId: "pip", thinking: "high" }, "pip", base), { ...base, reasoningEffort: "high" });
  assert.deepEqual(coordinatorModel({ botId: "pip", model: { model: "m" } }, "pip", base), { model: "m" });
  assert.equal(coordinatorModel({ botId: "pip" }, "pip", base), undefined, "nothing set: the bot's own");
});

test("the project page leads Work with the Brief and has a Coordinator row in Settings", () => {
  const project = { id: "p1", todos: [], brief: { text: "# Ship v2\nDetails" }, coordinator: { botId: "pip" } } as unknown as Project;
  const index = buildProjectIndex({ project, chats: [], live: {} as never, bots: [{ id: "pip", name: "Pip" }] as Bot[], settings: undefined, features: { jobs: true, projectChat: true, coordinator: true, artifacts: false, spaces: false, changes: false } });
  assert.deepEqual(index.work[0], { key: "brief", group: "work", title: "Brief", subtitle: "Ship v2" });
  assert.equal(index.work.find((row) => row.key === "jobs")?.title, "Worktree threads");
  assert.deepEqual(index.settings[0], { key: "coordinator", group: "settings", title: "Coordinator", subtitle: "Pip" });
  const older = buildProjectIndex({ project, chats: [], live: {} as never, bots: [], settings: undefined, features: { jobs: true, projectChat: true, artifacts: false, spaces: false, changes: false } });
  assert.ok(!older.work.some((row) => row.key === "brief") && !older.settings.some((row) => row.key === "coordinator"), "an older computer has neither");
});

test("shared words and filters, as on the computer", () => {
  assert.deepEqual(cardBadge({ kind: "thread", state: "failed" }), { label: "Failed", tone: "negative" });
  assert.ok(threadMatches({ id: "a", thread: { by: "coordinator" } }, "coordinator", new Set()));
  assert.ok(!threadMatches({ id: "a", thread: { by: "coordinator" } }, "mine", new Set()));
});

test("the link carries the coordinator's calls for the owner alone, cut to their shape", () => {
  for (const method of ["setProjectCoordinator", "projectBrief", "setProjectBrief", "projectThreadStatus", "startProjectThread"]) {
    assert.ok(REMOTE_METHODS.has(method), method);
    assert.equal((TEAM_METHODS as Record<string, string>)[method], "owner", method);
  }
  assert.deepEqual(coordinatorArgs("startProjectThread", ["p", { botId: "b", prompt: "go", junk: 1 }]), ["p", { botId: "b", prompt: "go" }]);
});

test("the demo: the coordinator answers, keeps a Brief, and a thread's result comes back as a card", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "botkins-coordinator-")));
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
  assert.ok(backend.capabilities.includes("project-coordinator-v1"));
  const project = backend.state.projects.find((p: Project) => !p.folder) ?? backend.state.projects[0];
  const [, second] = (backend.state.bots as Bot[]).filter((b) => !b.hidden);
  assert.deepEqual(await client.call("setProjectCoordinator", project.id, { botId: second.id, thinking: "high" }), { botId: second.id, thinking: "high" });
  const id = await client.call<string>("projectChat", project.id);
  type Room = ChatSummary & { messages: { role: string; agent?: { botId: string }; botId?: string; projectCard?: { kind: string; state: string; chatId?: string; history?: { state: string }[] } }[] };
  const own = () => (backend.state.chats as Room[]).find((c) => c.id === id)!;
  await client.call("send", id, "What's next?");
  assert.equal(own().messages.find((m) => m.role === "user")?.agent?.botId, second.id, "the coordinator answers when nobody is picked");

  const brief = await client.call<ProjectBrief>("setProjectBrief", project.id, "# Goals\nShip it");
  assert.equal(brief.text, "# Goals\nShip it");
  assert.equal((await client.call<ProjectBrief>("projectBrief", project.id)).updatedBy, "person");

  const started = await client.call<{ chatId: string; where: string }>("startProjectThread", project.id, { botId: second.id, prompt: "Research the market", where: "chat", title: "Market" });
  assert.equal(started.where, "chat");
  for (let i = 0; i < 400 && !own().messages.some((m) => m.projectCard?.state === "finished"); i++) await new Promise((r) => setTimeout(r, 25));
  const cards = own().messages.filter((m) => m.projectCard).map((m) => [m.projectCard!.kind, m.projectCard!.state, m.projectCard!.chatId]);
  // One live card per thread: "started" then "finished" is one card, moved to the end, with both in its trail.
  assert.deepEqual(cards, [["thread", "finished", started.chatId]]);
  assert.deepEqual(own().messages.find((m) => m.projectCard)!.projectCard!.history?.map((e) => e.state), ["started", "finished"]);
  const status = await client.call<ProjectThreadStatus>("projectThreadStatus", project.id);
  assert.ok(status.threads.some((thread) => thread.chatId === started.chatId && thread.title === "Market"));
  assert.equal(await client.call("setProjectCoordinator", project.id, null), null);
});
