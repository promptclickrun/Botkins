// A project's own chat ("project-chat-v1"): one conversation where the person picks the agent, and its
// model, for each message (desktop/projects.mjs, desktop/groups.mjs, Workspace.send's `agent`).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { isGroup, memberSessionId } from "../desktop/groups.mjs";
import { projectAgentChoice } from "../desktop/workspace.mjs";

const models = [
  { id: "auto", name: "Auto" },
  { id: "model-a", name: "Model A", supportedReasoningEfforts: ["low", "high"] },
  { id: "model-b", name: "Model B", supportedReasoningEfforts: ["medium"] },
];

/** A fake Copilot client: each bot answers with its name. Records prompts and session configs by session id. */
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-project-chat-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = { sent: [], attachments: [], configs: new Map(), created: [] };
  let ws;
  const make = (id, config) => {
    log.configs.set(id, config);
    const handlers = new Set();
    const session = {
      sessionId: id,
      rpc: { model: { switchTo: async (args) => ({ modelId: args.modelId }) } },
      on: (fn) => (handlers.add(fn), () => handlers.delete(fn)),
      emit: (event) => handlers.forEach((fn) => fn(event)),
      abort: async () => {},
      disconnect: async () => {},
      async send({ prompt, attachments }) {
        log.sent.push([id, prompt]);
        log.attachments.push([id, attachments ?? []]);
        const messageId = id + ":" + log.sent.length;
        const name = ws.state.bots.find((b) => id.endsWith("-" + b.id))?.name ?? "Someone";
        session.emit({ type: "user.message", id: messageId, data: { messageId } });
        session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: name + " here." } });
        session.emit({ type: "session.idle", data: { mode: "interactive" } });
        return messageId;
      },
    };
    return session;
  };
  const client = async () => ({
    createSession: async (config) => (log.created.push(config.sessionId), make(config.sessionId, config)),
    resumeSession: async (id, config) => make(id, config),
    deleteSession: async () => {},
    listModels: async () => models,
  });
  ws = new Workspace(join(dir, "data"), client, () => {});
  return { ws, log, dir };
}

test("a project has one chat of its own, made once, that is a group with no folder", (t) => {
  const { ws } = setup(t);
  const project = { id: ws.projects.create({ name: "Site" }) };
  const id = ws.projects.projectChat(project.id);
  assert.equal(ws.projects.projectChat(project.id), id, "asking again gives the same chat");
  const chat = ws.chat(id);
  assert.equal(chat.projectChat, true);
  assert.equal(chat.projectId, project.id);
  assert.equal(chat.title, "Site");
  assert.deepEqual(chat.botIds, ["pip"]);
  assert.ok(isGroup(chat), "one member is enough: it is a group underneath");
  assert.equal(ws.projects.folderFor(chat), null);
  assert.throws(() => ws.projects.setChatProject(id, null), /stays in its project/);
  chat.archived = true;
  assert.equal(ws.projects.projectChat(project.id), id, "an archived one comes back");
  assert.equal(chat.archived, undefined);
});

test("each message goes to the agent picked for it, who catches up on what the others said", async (t) => {
  const { ws, log } = setup(t);
  const project = { id: ws.projects.create({ name: "Site" }) };
  const id = ws.projects.projectChat(project.id, "pip");
  await ws.send(id, "Plan the launch", { agent: { botId: "pip" } });
  await ws.send(id, "Check the plan", { agent: { botId: "scout" } });
  const chat = ws.chat(id);
  assert.deepEqual(
    chat.messages.map((m) => [m.role, m.botId ?? m.agent?.botId ?? null, m.text]),
    [
      ["user", "pip", "Plan the launch"],
      ["assistant", "pip", "Pip here."],
      ["user", "scout", "Check the plan"],
      ["assistant", "scout", "Scout here."],
    ],
  );
  assert.deepEqual(chat.botIds, ["pip", "scout"], "a new agent becomes a member");
  assert.equal(chat.lastAgent, "scout");
  assert.deepEqual(ws.state.runs.map((r) => r.speakers), [["scout"], ["pip"]], "one agent answers each message, never all");
  // Scout reads the whole conversation before answering, labeled by speaker.
  const scoutPrompt = log.sent.find(([session]) => session === memberSessionId(chat, "scout"))[1];
  assert.match(scoutPrompt, /Person: Plan the launch\n\nPip: Pip here\.\n\nPerson: Check the plan/);
  // The project chat's own instructions name the project.
  assert.match(log.configs.get(memberSessionId(chat, "scout")).systemMessage.content, /project chat of the project "Site"/);

  // With no agent picked, the agent of the last message answers.
  await ws.send(id, "And then?");
  assert.equal(chat.messages.at(-1).botId, "scout");
});

test("the model picked for one message reaches that agent's session and no other turn", async (t) => {
  const { ws, log } = setup(t);
  const project = { id: ws.projects.create({ name: "Site" }) };
  const id = ws.projects.projectChat(project.id, "pip");
  await ws.send(id, "Think hard", { agent: { botId: "pip", model: { model: "model-a", reasoningEffort: "high" } } });
  const session = memberSessionId(ws.chat(id), "pip");
  assert.equal(log.configs.get(session).model, "model-a");
  assert.equal(log.configs.get(session).inference?.reasoningEffort, "high");
  assert.deepEqual(ws.chat(id).messages[0].agent, { botId: "pip", model: { model: "model-a", reasoningEffort: "high" } });
  assert.equal(ws.chat(id).model, undefined, "the chat itself keeps no model");

  // A model that isn't in the catalog fails that agent's turn, and says why.
  await ws.send(id, "Again", { agent: { botId: "pip", model: { model: "nope" } } });
  assert.equal(ws.state.runs[0].status, "Needs you");
});

test("an agent without access to the project can't be picked", async (t) => {
  const { ws } = setup(t);
  const project = { id: ws.projects.create({ name: "Site" }) };
  const id = ws.projects.projectChat(project.id, "pip");
  ws.state.settings.access = { allBots: false };
  for (const bot of ws.state.bots) bot.access = { all: bot.id === "pip", projects: [] };
  assert.throws(() => ws.send(id, "Hello", { agent: { botId: "scout" } }));
  assert.deepEqual(ws.chat(id).botIds, ["pip"]);
  assert.equal(ws.chat(id).messages.length, 0);
});

test("removing the project keeps its chat as an ordinary chat", (t) => {
  const { ws } = setup(t);
  const project = { id: ws.projects.create({ name: "Site" }) };
  const id = ws.projects.projectChat(project.id);
  ws.projects.remove(project.id);
  assert.equal(ws.chat(id).projectChat, undefined);
  assert.equal(ws.chat(id).projectId, undefined);
});

test("projectAgentChoice keeps only an agent id and a model choice", () => {
  assert.equal(projectAgentChoice(undefined), undefined);
  assert.deepEqual(projectAgentChoice({ botId: "pip", model: { model: "m", reasoningEffort: "high", extra: 1 }, other: 2 }), { botId: "pip", model: { model: "m", reasoningEffort: "high" } });
  assert.throws(() => projectAgentChoice({ botId: "" }));
  assert.throws(() => projectAgentChoice({ botId: "pip", model: "m" }));
});

test("a team member can only pick an agent their role may use in a project chat", async () => {
  const { authorize } = await import("../desktop/link/team.mjs");
  const team = {
    roles: [{ id: "r", name: "Member", perms: { agents: ["view", "chat"], today: [], skills: [], mcp: [], plugins: [], settings: [] }, bots: ["b1"] }],
    groups: [{ id: "g", name: "Group", roleId: "r" }],
    members: [{ id: "m_a", name: "Ana", groupId: "g" }],
    chats: { pc: ["m_a"] },
    views: {},
  };
  const ana = { kind: "member", memberId: "m_a", name: "Ana", groupId: "g" };
  const lookups = { chat: () => ({ id: "pc", botId: "b1", projectChat: true, createdBy: "owner" }), bot: (id) => ({ id }) };
  assert.equal(authorize(ana, team, "send", ["pc", "hi", { agent: { botId: "b1" } }], lookups), "");
  assert.match(authorize(ana, team, "send", ["pc", "hi", { agent: { botId: "b2" } }], lookups), /isn't available/);
});

test("project chats accept attachments, pass them to answering agents, and add them to project artifacts", async (t) => {
  const { ws, log, dir } = setup(t);
  const project = { id: ws.projects.create({ name: "Site" }) };
  const id = ws.projects.projectChat(project.id, "pip");
  const spec = join(dir, "spec.md");
  const mockup = join(dir, "mockup.png");
  writeFileSync(spec, "# Launch Spec\n");
  writeFileSync(mockup, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  // 1. Send with an attachment to Pip.
  await ws.send(id, "Review this spec", {
    agent: { botId: "pip" },
    attachments: [{ name: "spec.md", path: spec }],
  });
  const chat = ws.chat(id);
  assert.equal(chat.messages[0].attachments?.length, 1);
  assert.equal(chat.messages[0].attachments[0].path, spec);

  // Pip's session receives both the prompt mentioning the attachment and the SDK attachment itself.
  const pipSession = memberSessionId(chat, "pip");
  const pipPrompt = log.sent.find(([s]) => s === pipSession)[1];
  assert.match(pipPrompt, /\[Attached: spec\.md \(/);
  const pipAtts = log.attachments.find(([s]) => s === pipSession)[1];
  assert.equal(pipAtts.length, 1);
  assert.equal(pipAtts[0].path, spec);

  // The attachment is automatically recorded and added to the project's Files/Artifacts list.
  let projectArts = ws.projects.artifacts(project.id).items;
  assert.equal(projectArts.length, 1);
  assert.equal(projectArts[0].name, "spec.md");
  assert.equal(projectArts[0].source, "upload");

  // 2. Next message goes to Scout with a second attachment. Scout catches up on both unseen attachments.
  await ws.send(id, "Check this mockup too", {
    agent: { botId: "scout" },
    attachments: [{ name: "mockup.png", path: mockup }],
  });
  const scoutSession = memberSessionId(chat, "scout");
  const scoutAtts = log.attachments.find(([s]) => s === scoutSession)[1];
  assert.deepEqual(
    scoutAtts.map((a) => a.path).sort(),
    [mockup, spec].sort(),
    "Scout sees both the earlier unseen attachment and the new one",
  );
  // Both attachments appear once each in the project's Artifacts section (newest first), without duplicates.
  projectArts = ws.projects.artifacts(project.id).items;
  assert.deepEqual(
    projectArts.map((a) => a.name),
    ["mockup.png", "spec.md"],
  );

  // Re-sending the same file doesn't create duplicate entries in the project's Artifacts list.
  await ws.send(id, "Look at spec again", {
    agent: { botId: "pip" },
    attachments: [{ name: "spec.md", path: spec }],
  });
  projectArts = ws.projects.artifacts(project.id).items;
  assert.deepEqual(
    projectArts.map((a) => a.name),
    ["spec.md", "mockup.png"],
  );
});

test("project chats allow file mentions while ordinary group chats still refuse attachments", async (t) => {
  const { ws, log, dir } = setup(t);
  const folder = join(dir, "repo");
  mkdirSync(folder, { recursive: true });
  const readme = join(folder, "README.md");
  writeFileSync(readme, "Hello project");
  const projectId = ws.projects.create({ name: "Repo", folder });
  const id = ws.projects.projectChat(projectId, "pip");

  await ws.send(id, "Summarize #README.md", {
    agent: { botId: "pip" },
    mentions: [{ kind: "file", path: readme }],
  });
  const pipSession = memberSessionId(ws.chat(id), "pip");
  const pipAtts = log.attachments.find(([s]) => s === pipSession)[1];
  assert.equal(pipAtts.length, 1);
  assert.equal(realpathSync(pipAtts[0].path), realpathSync(readme));

  // Ordinary multi-bot group chats still reject attachments.
  const groupId = ws.createGroupChat(["pip", "scout"]);
  assert.throws(
    () => ws.send(groupId, "Here", { attachments: [{ name: "README.md", path: readme }] }),
    /Group chats take text only/,
  );
});
