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
  const log = { sent: [], attachments: [], configs: new Map(), created: [], compacted: [] };
  let ws;
  const make = (id, config) => {
    log.configs.set(id, config);
    const handlers = new Set();
    const session = {
      sessionId: id,
      rpc: {
        model: { switchTo: async (args) => ({ modelId: args.modelId }) },
        history: {
          compact: async (args) => {
            log.compacted.push([id, args]);
            session.emit({ type: "session.compaction_complete", data: {} });
            return { success: true };
          },
        },
      },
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

test("each agent gets a compact notebook once per private project session, outside the instructions", async (t) => {
  const { ws, log } = setup(t);
  t.after(() => ws.close());
  const project = ws.projects.create({ name: "Site" });
  const id = ws.projects.projectChat(project, "pip");
  ws.notes.saveForOwner(project, { kind: "decision", text: "Use blue because the map is printed." });
  for (let i = 0; i < 30; i++) ws.notes.saveForOwner(project, { kind: "finding", text: "Finding " + i });
  for (const botId of ["pip", "pip", "scout"]) await ws.send(id, "Check the plan", { agent: { botId } });
  for (const [session, prompt] of [log.sent[0], log.sent[2]]) {
    assert.match(prompt, /Use blue because the map is printed/);
    assert.doesNotMatch(prompt, /Finding 12/);
    assert.doesNotMatch(log.configs.get(session).systemMessage.content, /Use blue/);
  }
  assert.doesNotMatch(log.sent[1][1], /Use blue/);
  ws.setBotToolPolicy("patch", "note_list", "off");
  await ws.send(id, "Check the plan", { agent: { botId: "patch" } });
  assert.doesNotMatch(log.sent.at(-1)[1], /Use blue/);
  ws.setBotToolPolicy("patch", "note_list", "always");
  ws.chatPeople = () => ({ createdBy: "owner", invited: ["guest"] });
  await ws.send(id, "Check the plan", { agent: { botId: "patch" } });
  assert.doesNotMatch(log.sent.at(-1)[1], /Use blue/);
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

test("opening Studio before adding a project folder still allows file mentions", async (t) => {
  const { ws, log, dir } = setup(t);
  const folder = join(dir, "repo");
  mkdirSync(folder, { recursive: true });
  const readme = join(folder, "README.md");
  writeFileSync(readme, "Hello project");
  const projectId = ws.projects.create({ name: "Repo" });
  const id = ws.projects.projectChat(projectId, "pip");
  ws.projects.editFolder(projectId, "add", folder);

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

test("/compact in a project chat compacts the active bot's session instead of sending /compact as a prompt", async (t) => {
  const { ws, log } = setup(t);
  const projectId = ws.projects.create({ name: "Site" });
  const id = ws.projects.projectChat(projectId, "pip");

  // Before any turn, /compact fails cleanly without creating or messaging a session or adding a bubble.
  await ws.send(id, "/compact", { agent: { botId: "pip" } });
  assert.equal(log.sent.length, 0, "/compact never forwards to send()");
  assert.equal(log.compacted.length, 0, "unestablished member has nothing to compact");
  assert.equal(ws.chat(id).messages.length, 0, "no /compact or command bubble is added");
  assert.equal(ws.snapshot().compactions[id]?.status, "failed");

  // After a real turn, /compact compacts Pip's session out-of-band without adding chat bubbles or runs.
  await ws.send(id, "Plan the launch", { agent: { botId: "pip" } });
  const sentBefore = log.sent.length;
  const msgsBefore = ws.chat(id).messages.length;
  const runsBefore = ws.state.runs.length;
  await ws.compact(id);
  const chat = ws.chat(id);
  const pipSession = memberSessionId(chat, "pip");
  assert.equal(log.sent.length, sentBefore, "/compact must not send '/compact' as a model prompt");
  assert.equal(log.compacted.length, 1);
  assert.equal(log.compacted[0][0], pipSession);
  assert.equal(chat.messages.length, msgsBefore, "compacting adds zero bubbles");
  assert.equal(ws.state.runs.length, runsBefore, "compacting adds zero visible runs");
  assert.equal(ws.snapshot().compactions[id]?.status, "compacted");

  // The next real turn does not replay any /compact command message to Pip.
  await ws.send(id, "Continue", { agent: { botId: "pip" } });
  const lastPrompt = log.sent.at(-1)[1];
  assert.doesNotMatch(lastPrompt, /\/compact/);
  assert.match(lastPrompt, /Continue/);
});

test("/compact in a multi-bot group chat compacts each established member session without forwarding the slash command", async (t) => {
  const { ws, log } = setup(t);
  const groupId = ws.createGroupChat(["pip", "scout"]);

  await ws.send(groupId, "Hello team");
  const sentBefore = log.sent.length;
  const msgsBefore = ws.chat(groupId).messages.length;
  await ws.send(groupId, "/compact");
  const chat = ws.chat(groupId);
  assert.equal(log.sent.length, sentBefore, "/compact must not be sent as a prompt in a group chat");
  assert.deepEqual(
    log.compacted.map(([sid]) => sid).sort(),
    [memberSessionId(chat, "pip"), memberSessionId(chat, "scout")].sort(),
  );
  assert.equal(chat.messages.length, msgsBefore, "group compaction adds zero bubbles");
  assert.equal(ws.snapshot().compactions[groupId]?.status, "compacted");

  // @Mentioning a single bot with /compact compacts only that bot with zero bubbles.
  log.compacted.length = 0;
  await ws.send(groupId, "/compact @Scout");
  assert.equal(log.sent.length, sentBefore);
  assert.deepEqual(log.compacted.map(([sid]) => sid), [memberSessionId(chat, "scout")]);
  assert.equal(chat.messages.length, msgsBefore);
  assert.equal(ws.snapshot().compactions[groupId]?.status, "compacted");
});

// ── Botkins Router in project and group chats ────────────────────────────────────────────────────────────────────────
// Before this, Workspace.turn routed only one-bot chats (`!isGroup(chat)`), so every speaker in a project chat set to
// the router ran on a static pool fallback with no decision call, no pattern, no workers and no trace.

const ROUTER_POOL = [
  { provider: "copilot", model: "model-a", tier: "balanced" },
  { provider: "copilot", model: "model-b", tier: "frontier" },
  { provider: "copilot", model: "model-v", tier: "balanced" },
];
const visionModels = [
  { id: "auto", name: "Auto" },
  { id: "model-a", name: "Model A", supportedReasoningEfforts: ["low", "medium", "high"], capabilities: { supports: { vision: false, tool_calls: true } } },
  { id: "model-b", name: "Model B", supportedReasoningEfforts: ["medium", "high"], capabilities: { supports: { vision: true, tool_calls: true } } },
  { id: "model-v", name: "Model V", supportedReasoningEfforts: ["low", "medium", "high"], capabilities: { supports: { vision: true, tool_calls: true } } },
];
/** Decision answers: "easy" stays Single on the balanced parent, "hard" Cascades up to frontier. */
const decideFor = (body) => {
  if (body.questions.accept) return { answers: { accept: { noul: 0.1 } }, usage: { input_tokens: 40 } };
  const hard = /hard/.test(JSON.stringify(body.state));
  const p = hard ? { fast: 0.02, balanced: 0.18, frontier: 0.8 } : { fast: 0.1, balanced: 0.8, frontier: 0.1 };
  return {
    answers: {
      tier: { type: "choice", choice: hard ? "frontier" : "balanced", probabilities: p },
      // "hard" is long, verifiable coding work, so the v2.1 workflow gate lets it Cascade.
      reasoning: { noul: 0.2 }, code: { noul: hard ? 0.8 : 0.2 }, debugging: { noul: 0.1 }, tools: { noul: hard ? 0.85 : 0.2 }, complexity: { noul: hard ? 0.6 : 0.1 },
    },
    usage: { input_tokens: 120, output_tokens: 4 },
  };
};
const routerTick = () => new Promise((resolve) => setImmediate(resolve));
async function routerSettle(ws) {
  for (let i = 0; i < 60; i++) {
    await routerTick();
    await Promise.all([...ws.active.values()].map((task) => task.done?.catch(() => {})));
  }
}
/** A workspace with the router on, a stubbed decision model, and a log of every send (session, model, prompt, attachments, readonly). */
async function routerSetup(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-project-router-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = { sent: [], compacted: [] };
  const make = (id, config) => {
    const handlers = new Set();
    const session = {
      sessionId: id,
      rpc: {
        model: { switchTo: async (args) => ({ modelId: args.modelId }) },
        history: { compact: async () => (log.compacted.push(id), session.emit({ type: "session.compaction_complete", data: {} }), { success: true }) },
      },
      on: (fn) => (handlers.add(fn), () => handlers.delete(fn)),
      emit: (event) => handlers.forEach((fn) => fn(event)),
      abort: async () => {},
      disconnect: async () => {},
      async send({ prompt, attachments }) {
        const worker = /Subagent: Router/.test(prompt);
        const leg = /strict reviewer scoring|independent code critic/.test(prompt);
        log.sent.push({ id, cwd: config.workingDirectory, model: config?.model, effort: config?.reasoningEffort, prompt, attachments: attachments ?? [], worker, leg, tools: (config?.tools?.definitions ?? config?.tools ?? []).map?.((x) => x.name) ?? [] });
        const messageId = id + ":" + log.sent.length;
        session.emit({ type: "user.message", id: messageId, data: { messageId } });
        session.emit({ type: "assistant.usage", data: { model: config?.model, inputTokens: 1000, outputTokens: 100 } });
        session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: leg ? "SCORE: 2\nneeds work" : worker ? "worker draft on " + config?.model : "answer on " + config?.model } });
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
    listModels: async () => visionModels,
  });
  const ws = new Workspace(join(dir, "data"), client, () => {});
  ws.state.settings.model = { model: "model-a", provider: "copilot" };
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  const calls = [];
  ws.coordinator.decisionEndpoint = () => ({ url: "https://openrouter.ai/api/alpha/decisions", headers: {}, secrets: [] });
  ws.coordinator.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    return { ok: true, status: 200, json: async () => decideFor(body) };
  };
  await ws.setRouter({ enabled: true, pool: ROUTER_POOL });
  const { routerChoice } = await import("../desktop/router.mjs");
  return { ws, log, calls, dir, routerChoice };
}
test('review: a project speaker repair works in the speaker folder, after its turn', async t => {
  const {ws,log,dir,routerChoice} = await routerSetup(t); const folder=join(dir,'project-repo'); mkdirSync(folder);
  const id=ws.projects.projectChat(ws.projects.create({name:'Repo',folder}), 'pip'); await ws.setModel('chat',id,routerChoice());
  await ws.send(id,'hard: plan the work'); await routerSettle(ws);
  const parent=log.sent.find(x=>!x.worker&&!x.leg); const workers=log.sent.filter(x=>x.worker); assert.ok(parent.cwd?.endsWith('/files/pip'));
  assert.ok(log.sent.indexOf(parent) === 0, 'the speaker works first');
  assert.ok(workers.length <= 1, 'at most one repair'); assert.deepEqual(workers.map(x=>x.cwd),workers.map(()=>parent.cwd));
});
test('review: switched speaker catches up using vision', async t => {
 const {ws,log,dir,routerChoice}=await routerSetup(t); const id=ws.projects.projectChat(ws.projects.create({name:'Site'}),'pip'); await ws.setModel('chat',id,routerChoice()); const picture=join(dir,'shot.png'); writeFileSync(picture,Buffer.from([137,80,78,71,13,10,26,10]));
 await ws.send(id,'easy: record this picture',{agent:{botId:'pip'},attachments:[picture]}); await ws.send(id,'easy: describe it',{agent:{botId:'scout'}}); const scout=log.sent.at(-1); assert.ok(scout.id.endsWith('scout')); assert.equal(scout.attachments[0].path,picture); assert.equal(scout.model,'model-v');
});
test('review: a retried routed speaker turn routes once and still runs its legs after the turn',async t=>{
 const {ws,log,calls,routerChoice}=await routerSetup(t); const id=ws.projects.projectChat(ws.projects.create({name:'Site'}),'pip'); await ws.setModel('chat',id,routerChoice()); const send=ws.sendTurn.bind(ws); let first=true; ws.sendTurn=(...args)=>{if(first){first=false; throw new Error('session is disconnected')} return send(...args)};
 await ws.send(id,'hard: plan the work'); await routerSettle(ws); assert.equal(ws.state.runs[0].status,'Completed'); assert.equal(routerCalls(calls).length,1); assert.ok(log.sent.filter(x=>x.leg).length>=1,'the judge ran after the retried turn'); assert.doesNotMatch(log.sent.find(x=>!x.worker&&!x.leg).prompt,/worker draft on/);
});
test('review: coordinator preserves Router level with thinking override', async t=>{
 const {ws,routerChoice}=await routerSetup(t); const project=ws.projects.create({name:'Site'}); await ws.setModel('bot','pip',routerChoice('ultra')); const id=ws.projects.projectChat(project,'pip'); await ws.setModel('bot','pip',routerChoice('lite')); ws.coordinator.set(project,{botId:'pip',thinking:'high'}); await ws.send(id,'easy: plan'); assert.equal(ws.state.runs[0].router.level,'ultra');
});
test('review: downstream work follows current speaker level', async t=>{
 const {ws,routerChoice}=await routerSetup(t); await ws.setModel('bot','pip',routerChoice('lite')); await ws.setModel('bot','scout',routerChoice('ultra')); const id=ws.createGroupChat(['pip','scout'],'Pair'); const member=ws.memberTurn.bind(ws); const levels=[]; ws.memberTurn=async (...args)=>{const [chat,bot,,run]=args; const plan=await ws.router.planDispatch(run,{kind:'subagent',body:'easy: plan',explicit:{selection:{model:'model-a',provider:'copilot'}}}); levels.push([bot.id,plan?.policy?.level]); return member(...args)}; await ws.send(id,'easy: plan'); await routerSettle(ws); assert.deepEqual(levels,[['pip','lite'],['scout','ultra']]);
});
test('review: later fresh speaker still routes after retry',async t=>{
 const {ws,routerChoice}=await routerSetup(t); const id=ws.createGroupChat(['pip','scout'],'Pair'); await ws.setModel('chat',id,routerChoice()); const send=ws.sendTurn.bind(ws); let first=true; ws.sendTurn=(...args)=>{if(first){first=false; throw new Error('session is disconnected')} return send(...args)}; await ws.send(id,'easy: plan'); await routerSettle(ws); assert.equal(ws.state.runs[0].status,'Completed'); assert.deepEqual(ws.chat(id).messages.filter(m=>m.role==='assistant').map(m=>m.botId),['pip','scout']); assert.deepEqual(ws.state.runs[0].routers.map(r=>r.botId),['pip','scout']);
});
test('review: concrete chat model overrides workspace Router',async t=>{
 const {ws,log,calls,routerChoice}=await routerSetup(t); const id=ws.projects.projectChat(ws.projects.create({name:'Site'}),'pip'); await ws.setModel('global',null,routerChoice()); await ws.setModel('chat',id,{provider:'copilot',model:'model-b'}); await ws.send(id,'easy: plan'); await routerSettle(ws); assert.deepEqual([routerCalls(calls).length,log.sent.at(-1).model],[0,'model-b']);
});
const routerCalls = (calls) => calls.filter((c) => !c.questions.accept && c.questions.tier);

test("a project coordinator on the router gets one decision, a sticky pick and a trace; a fixed-model agent gets none", async (t) => {
  const { ws, log, calls, routerChoice } = await routerSetup(t);
  const projectId = ws.projects.create({ name: "Site" });
  const id = ws.projects.projectChat(projectId, "pip");
  ws.projects.projectAgent(ws.chat(id), "scout");
  ws.coordinator.set(projectId, { botId: "pip", model: routerChoice("balanced") });

  await ws.send(id, "easy: plan the launch");
  await routerSettle(ws);
  const chat = ws.chat(id);
  const first = ws.state.runs.find((r) => r.chatId === id);
  assert.equal(routerCalls(calls).length, 1, "exactly one router decision for the coordinator");
  assert.ok(first.router, "the run has a router trace");
  assert.equal(first.router.botId, "pip");
  assert.equal(first.router.pattern, "single");
  assert.equal(first.router.parent.model, "model-a", "the balanced parent was picked");
  assert.equal(chat.members.pip.router.choice.model, "model-a", "the sticky pick is the speaker's own");
  assert.equal(chat.router, undefined, "the chat-level sticky slot is left alone");
  const reply = chat.messages.find((m) => m.role === "assistant" && m.runId === first.id);
  assert.equal(reply.botId, "pip");
  assert.equal(reply.router?.parent?.model, "model-a", "the reply carries its own trace");
  assert.equal(log.sent.at(-1).model, "model-a");

  // The person picks Scout with a concrete model for this message: no router decision at all.
  const before = routerCalls(calls).length;
  await ws.send(id, "easy: check the plan", { agent: { botId: "scout", model: { model: "model-b", provider: "copilot" } } });
  await routerSettle(ws);
  const second = ws.state.runs.find((r) => r.chatId === id); // newest first
  assert.equal(routerCalls(calls).length, before, "a fixed-model speaker gets no decision call");
  assert.equal(second.router, undefined);
  assert.equal(log.sent.at(-1).model, "model-b");
});

test("two routed speakers in one group turn each keep their own decision, model, pattern and trace", async (t) => {
  const { ws, log, calls, routerChoice } = await routerSetup(t);
  const id = ws.createGroupChat(["pip", "scout"], "Pair");
  await ws.setModel("chat", id, routerChoice("balanced"));
  await ws.send(id, "easy for pip, hard for scout");
  await routerSettle(ws);
  const run = ws.state.runs.find((r) => r.chatId === id);
  assert.equal(run.status, "Completed");
  assert.equal(routerCalls(calls).length, 2, "one decision per routed speaker");
  assert.deepEqual(run.routers.map((r) => r.botId), ["pip", "scout"]);
  const chat = ws.chat(id);
  const replies = chat.messages.filter((m) => m.role === "assistant" && m.runId === run.id);
  assert.equal(replies.length, 2);
  for (const reply of replies) {
    const own = run.routers.find((r) => r.botId === reply.botId);
    assert.ok(reply.router, reply.botId + " keeps a trace");
    assert.equal(reply.router.pattern, own.pattern);
    assert.deepEqual(reply.router.parent, own.parent, reply.botId + "'s trace is its own");
  }
  assert.ok(chat.members.pip.router && chat.members.scout.router, "each speaker has its own sticky pick");
  // Neither speaker's worker note reaches the other: a speaker prompt holds at most one Router note.
  for (const sent of log.sent.filter((s) => !s.worker)) assert.ok((sent.prompt.match(/\[Botkins Router:/g) ?? []).length <= 1);
});

test("a project speaker routes exactly like a direct chat: same model, pattern and legs, and attachments reach it", async (t) => {
  const run = async (project) => {
    const { ws, log, calls, dir, routerChoice } = await routerSetup(t);
    const picture = join(dir, "screen.png");
    const spec = join(dir, "spec.md");
    writeFileSync(picture, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    writeFileSync(spec, "# Spec\n");
    let id;
    if (project) {
      const projectId = ws.projects.create({ name: "Site" });
      id = ws.projects.projectChat(projectId, "pip");
      await ws.setModel("chat", id, routerChoice("balanced"));
      await ws.send(id, "hard: fix the bug in this screenshot", { agent: { botId: "pip" }, attachments: [picture, { name: "spec.md", path: spec }] });
    } else {
      id = ws.createChat("pip");
      await ws.setModel("chat", id, routerChoice("balanced"));
      await ws.send(id, "hard: fix the bug in this screenshot", { attachments: [picture, { name: "spec.md", path: spec }] });
    }
    await routerSettle(ws);
    const r = ws.state.runs.find((x) => x.chatId === id);
    const parent = log.sent.find((s) => !s.worker && !s.leg);
    const workers = log.sent.filter((s) => s.worker);
    return { r, parent, workers, decisions: routerCalls(calls).length, picture, spec };
  };
  const direct = await run(false);
  const project = await run(true);
  assert.equal(direct.decisions, 1);
  assert.equal(project.decisions, 1, "one decision for the project speaker");
  assert.equal(project.r.router.pattern, direct.r.router.pattern);
  assert.equal(project.r.router.pattern, "cascade", "the stubbed hard turn cascades");
  assert.deepEqual(project.r.router.parent, direct.r.router.parent, "same parent model and effort");
  assert.equal(project.parent.model, direct.parent.model);
  assert.deepEqual(project.workers.map((w) => w.model), direct.workers.map((w) => w.model), "same worker sequence");
  assert.deepEqual(project.r.router.workers.map((w) => [w.model, w.role]), direct.r.router.workers.map((w) => [w.model, w.role]));
  assert.doesNotMatch(project.parent.prompt, /\[Botkins Router: cascade/, "no pre-turn worker note: the speaker is the root");
  // A picture needs vision: the text-only balanced model is passed over for the vision one.
  assert.equal(project.parent.model, "model-v");
  const paths = (s) => s.attachments.map((a) => a.path).sort();
  assert.deepEqual(paths(project.parent), [project.picture, project.spec].sort(), "the image and the file both reach the project speaker's model");
  assert.ok(project.workers.every((w) => /do not start over/.test(w.prompt)), "a worker is only ever the repair after the turn");
});

test("/compact in a routed project chat compacts without a router decision, a worker or a conversational turn", async (t) => {
  const { ws, log, calls, routerChoice } = await routerSetup(t);
  const projectId = ws.projects.create({ name: "Site" });
  const id = ws.projects.projectChat(projectId, "pip");
  await ws.setModel("chat", id, routerChoice("balanced"));
  await ws.send(id, "easy: plan the launch", { agent: { botId: "pip" } });
  await routerSettle(ws);
  const decided = calls.length;
  const sent = log.sent.length;
  const msgsBefore = ws.chat(id).messages.length;
  const runsBefore = ws.state.runs.length;
  await ws.send(id, "/compact", { agent: { botId: "pip" } });
  await routerSettle(ws);
  assert.equal(calls.length, decided, "no decision call");
  assert.equal(log.sent.length, sent, "no prompt and no worker");
  assert.equal(log.compacted.length, 1, "the session was compacted");
  assert.equal(ws.chat(id).messages.length, msgsBefore, "no /compact or command bubble added");
  assert.equal(ws.state.runs.length, runsBefore, "no visible run added");
  assert.equal(ws.snapshot().compactions[id]?.status, "compacted");
});

test("a routed group or Project speaker's sticky switch: one divider naming that speaker's real models, kept on its own record", async (t) => {
  const { ws, routerChoice } = await routerSetup(t);
  const id = ws.createGroupChat(["pip", "scout"], "Pair");
  await ws.setModel("chat", id, routerChoice("balanced"));
  await ws.send(id, "easy for pip and scout");
  await routerSettle(ws);
  const chat = ws.chat(id);
  const dividers = () => chat.messages.filter((m) => m.modelSwitch?.cause === "router");
  assert.equal(dividers().length, 0, "first picks make no divider");
  assert.ok(chat.members.pip.routerShown && chat.members.scout.routerShown, "each speaker keeps what was shown on its own record");
  assert.equal(chat.routerShown, undefined, "never on the chat itself");
  // Pip's sticky model leaves the pool; scout keeps its own.
  const was = chat.members.pip.router.choice;
  const scoutWas = chat.members.scout.router.choice;
  await ws.setRouter({ pool: ROUTER_POOL.filter((e) => e.model !== was.model) });
  await ws.send(id, "easy again for pip and scout");
  await routerSettle(ws);
  const lines = dividers();
  const pipLines = lines.filter((m) => m.botId === "pip");
  assert.equal(pipLines.length, 1, "exactly one divider for pip's switch");
  assert.equal(pipLines[0].modelSwitch.from.model, was.model);
  assert.notEqual(pipLines[0].modelSwitch.to.model, was.model);
  assert.doesNotMatch(pipLines[0].text, /Botkins Router/, "real parent models, not the Router label");
  if (scoutWas.model !== was.model) assert.equal(lines.filter((m) => m.botId === "scout").length, 0, "scout's own sticky model didn't move");
  // It comes after the person's message and just ahead of pip's own reply in that turn.
  const ask = chat.messages.findIndex((m) => m.role === "user" && m.text === "easy again for pip and scout");
  const runId = chat.messages[ask].runId;
  const at = chat.messages.indexOf(pipLines[0]);
  const pipReply = chat.messages.findIndex((m) => m.role === "assistant" && m.runId === runId && m.botId === "pip");
  assert.ok(ask < at && at === pipReply - 1, "person's message, then the divider, then pip's reply");
  // Each speaker that moved gets its own divider, just ahead of its own reply.
  for (const line of lines) {
    const reply = chat.messages.findIndex((m) => m.role === "assistant" && m.runId === runId && m.botId === line.botId);
    assert.equal(chat.messages.indexOf(line), reply - 1, line.botId + "'s divider sits just ahead of its reply");
  }
  // It stays after a reload.
  ws.flushSave();
  const again = new Workspace(ws.dir, async () => ({}), () => {});
  assert.deepEqual(again.chat(id).messages.filter((m) => m.modelSwitch).map((m) => m.botId + ":" + m.text), lines.map((m) => m.botId + ":" + m.text));
  // The person picks a model: every speaker's shown record starts afresh.
  await ws.setModel("chat", id, { model: "model-a", provider: "copilot" });
  assert.equal(chat.members.pip.routerShown, undefined);
  assert.equal(chat.members.scout.routerShown, undefined);
});
