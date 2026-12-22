// Channels that hold shared work ("channel-work-v1", desktop/channel-work.mjs): projects read as channels and back
// again, the Lead, who may do what, what a bot may bring in, and two people editing at once.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildPersonalContext } from "../desktop/continuity-context.mjs";
import { canReadPersonalContext } from "../desktop/continuity-guard.mjs";
import { CHANNEL_WORK_METHODS, channelWorkArgs, REMOTE_METHODS } from "../desktop/link/methods.mjs";
import { authorize, filterParts } from "../desktop/link/team.mjs";
import { linkCapabilities } from "../desktop/runtime.mjs";
import { readWorkspace } from "../desktop/workspace-file.mjs";
import { isChannelChat } from "../desktop/groups.mjs";
import { rescopeResult, routeUnifiedCall, scopeId } from "../desktop/unified-hosts.mjs";
import { channelList, channelMembers, findChannel, withoutBot } from "../src/shared/channel.ts";
import { Workspace } from "./starter.mjs";

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-channel-work-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const client = async () => ({ createSession: async () => { throw new Error("no model"); }, deleteSession: async () => {}, listModels: async () => [] });
  const open = () => new Workspace(join(dir, "data"), client, () => {});
  const ws = open();
  t.after(() => ws.close?.());
  const bot = (name) => ws.addBot({ name, role: "Helper", instructions: "Help." });
  return { dir, ws, open, bot };
}
const copy = (value) => JSON.parse(JSON.stringify(value));
const lists = (ws) => [ws.projects.listed(), ws.state.chats, ws.state.bots];

test("every project is a channel by its own id, with nothing copied or changed", (t) => {
  const { dir, ws, bot } = setup(t);
  const [a, b] = [bot("Nova"), bot("Orbit")];
  const id = ws.projects.create({ name: "Site", description: "The website", folder: dir });
  ws.projects.addTodo(id, "Ship it");
  ws.coordinator.set(id, { botId: b });
  ws.coordinator.setBrief(id, "Keep it small.", "person");
  const thread = ws.projects.startChat([a], id);
  const main = ws.projects.projectChat(id);
  const before = copy(ws.state);
  const channel = findChannel(id, ...lists(ws));
  assert.deepEqual({ id: channel.id, title: channel.title, purpose: channel.purpose, leadId: channel.leadId, chatId: channel.chatId }, { id, title: "Site", purpose: "The website", leadId: b, chatId: main });
  assert.ok(channel.botIds.includes(a));
  assert.equal(findChannel(main, ...lists(ws)).id, id, "its own chat opens the same channel");
  assert.equal(findChannel(thread, ...lists(ws)), undefined, "a thread in it is a chat, not a channel");
  assert.equal(channelList(...lists(ws)).filter((c) => c.id === id).length, 1);
  assert.deepEqual(copy(ws.state), before, "reading it as a channel writes nothing");
});

test("a topic channel grows into a project once, keeps its conversation, and goes back when that is removed", async (t) => {
  const { ws, bot } = setup(t);
  const [a, b] = [bot("Nova"), bot("Orbit")];
  const chatId = ws.createTopicChannel([a, b], "Launch", "Plan the launch");
  ws.chat(chatId).messages.push({ role: "user", text: "Hello" });
  const id = ws.channelWork.grow(chatId);
  assert.equal(ws.channelWork.grow(chatId), id);
  assert.equal(ws.channelWork.grow(id), id);
  assert.equal(channelList(...lists(ws)).filter((c) => c.id === id || c.id === chatId).length, 1, "one channel, not two");
  assert.equal(findChannel(chatId, ...lists(ws)).id, id);
  assert.equal(ws.projects.projectChat(id), chatId, "the project's conversation is the channel's");
  assert.equal(ws.state.chats.filter((c) => c.projectChat).length, 0);
  ws.updateTopicChannel(chatId, [a, b], "Launch day", "Ship");
  assert.equal(ws.projects.get(id).name, "Launch day");
  ws.projects.remove(id);
  const chat = ws.chat(chatId);
  assert.equal(chat.projectId, undefined);
  assert.deepEqual(chat.topicChannel, { purpose: "Ship" });
  assert.equal(chat.messages[0].text, "Hello");
  assert.equal(findChannel(chatId, ...lists(ws)).title, "Launch day");
});

test("deleting the conversation keeps what the channel holds", async (t) => {
  const { ws, bot } = setup(t);
  const chatId = ws.createTopicChannel([bot("Nova")], "Launch", "");
  ws.channelWork.saveGoal(chatId, { text: "Ship" });
  const { project } = ws.channelWork.find(chatId);
  await ws.agents.deleteChat(chatId);
  assert.equal(project.goals.length, 1);
  assert.equal(project.channel.chatId, undefined);
  assert.notEqual(ws.projects.projectChat(project.id), chatId);
});

test("a data folder with channels opens again, and its fields are ones an older build leaves alone", (t) => {
  const { ws, open, bot } = setup(t);
  const chatId = ws.createTopicChannel([bot("Nova")], "Launch", "Plan");
  ws.channelWork.saveGoal(chatId, { text: "Ship" });
  const id = ws.channelWork.find(chatId).project.id;
  ws.flushSave();
  const again = open();
  t.after(() => again.close?.());
  assert.equal(findChannel(chatId, ...lists(again)).id, id);
  assert.equal(again.projects.get(id).goals[0].text, "Ship");
  // What a build without channels reads: a project with a name, folders and to-dos, and a topic channel.
  const { name, folders, todos } = again.projects.get(id);
  assert.deepEqual({ name, folders, todos }, { name: "Launch", folders: [], todos: [] });
  assert.equal(again.chat(chatId).topicChannel.purpose, "Plan");
});

test("a workspace file read again, as a backup or a move to another computer is, keeps what channels hold", (t) => {
  const { dir, ws, bot } = setup(t);
  const id = ws.projects.create({ name: "Site" });
  ws.channelWork.update(id, { botIds: [bot("Nova")] });
  ws.channelWork.saveGoal(id, { text: "Ship" });
  const project = ws.projects.get(id);
  project.repo = { repository: "acme/site", base: "main", root: "/x", branches: {} };
  const file = join(dir, "workspace.json");
  writeFileSync(file, JSON.stringify(ws.state));
  const read = readWorkspace(file);
  const again = (read.state ?? read).projects.find((p) => p.id === id);
  for (const field of ["channel", "goals", "channelHistory", "repo"]) assert.deepEqual(again[field], copy(project[field]), field);
});

test("a Lead is only replaced by choice, in both kinds of channel and when its bot is deleted", async (t) => {
  const { ws, bot } = setup(t);
  const [a, b, c] = [bot("Nova"), bot("Orbit"), bot("Pip")];
  const topic = ws.createTopicChannel([a, b, c], "Launch", "");
  const project = ws.projects.create({ name: "Site" });
  ws.channelWork.update(project, { botIds: [a, b, c], leadId: a });
  for (const ref of [topic, project]) {
    assert.throws(() => ws.channelWork.update(ref, { botIds: [b, c] }), /Choose a new Lead before you remove Nova/);
    assert.throws(() => ws.channelWork.update(ref, { botIds: [b, c], leadId: a }), /Choose a new Lead/);
    assert.throws(() => ws.channelWork.update(ref, { botIds: [] }), /at least one bot/);
    await assert.rejects(ws.agents.deleteBot(a), /leads the channel/);
    assert.equal(ws.channelWork.view(ref).leadId, a);
    const now = ws.channelWork.update(ref, { botIds: [b, c], leadId: c });
    assert.equal(now.leadId, c);
    assert.deepEqual([...now.botIds].sort(), [b, c].sort());
    assert.equal(findChannel(ref, ...lists(ws)).leadId, c);
  }
  await ws.agents.deleteBot(a);
  assert.deepEqual(withoutBot({ botIds: ["a", "b"], leadId: "a" }, "a"), { botIds: ["b"], leadId: null, needsLead: true });
  assert.deepEqual(withoutBot({ botIds: ["a", "b"], leadId: "a" }, "a", "b"), { botIds: ["b"], leadId: "b", needsLead: false });
  assert.deepEqual(withoutBot({ botIds: ["a", "b"], leadId: "a" }, "b"), { botIds: ["a"], leadId: "a", needsLead: false });
});

test("a bot taken out of a project's channel no longer answers there", (t) => {
  const { ws, bot } = setup(t);
  const [a, b] = [bot("Nova"), bot("Orbit")];
  const id = ws.projects.create({ name: "Site" });
  ws.channelWork.update(id, { botIds: [a, b], leadId: a });
  const chat = ws.chat(ws.projects.projectChat(id));
  ws.projects.projectAgent(chat, b);
  ws.channelWork.update(id, { botIds: [a] });
  assert.equal(chat.members[b], undefined);
  assert.throws(() => ws.projects.projectAgent(chat, b), /isn't in this channel/);
});

test("growing gives only this channel's bots access to its new project", (t) => {
  const { ws, bot } = setup(t);
  const [a, b] = [bot("Nova"), bot("Orbit")];
  ws.state.settings.access = { allBots: false };
  const id = ws.channelWork.grow(ws.createTopicChannel([a], "Launch", ""));
  assert.deepEqual(ws.bot(a).access.projects, [id]);
  assert.ok(!ws.bot(b).access?.projects?.includes(id));
  const other = ws.projects.create({ name: "Private" });
  assert.throws(() => ws.channelWork.update(other, { botIds: [b] }), /access/i, "an existing project's access is the owner's to give");
});

test("what a bot knows in private stays out of a channel", (t) => {
  const { ws, bot } = setup(t);
  const a = bot("Nova");
  const topic = ws.createTopicChannel([a, bot("Orbit")], "Launch", "");
  const id = ws.channelWork.grow(topic);
  const thread = ws.projects.startChat([a], id);
  const own = ws.createChat(a);
  ws.chat(own).messages.push({ role: "user", text: "the surprise is a kite", time: 1 });
  ws.chat(thread).messages.push({ role: "user", text: "the kite shop page", time: 2 });
  const scope = { bot: ws.bot(a), people: ["owner"] };
  const found = (more) => ws.sessionSearch.searchable({ ...scope, ...more }).map((c) => c.id);
  assert.ok(found().includes(own), "in private it still finds its own chats");
  const inChannel = found({ channel: { id: topic, projectId: id } });
  assert.ok(!inChannel.includes(own));
  assert.ok(inChannel.includes(thread));
  assert.throws(() => ws.sessionSearch.read(own, { ...scope, channel: { id: topic, projectId: id } }));
  assert.equal(canReadPersonalContext(ws, ws.chat(topic)), false);
  assert.equal(canReadPersonalContext(ws, ws.chat(own)), true);
  // What a turn is given is one member's view of the chat, not the chat.
  for (const view of [{ id: topic, botId: a, inTopicChannel: true }, { id: topic, botId: a, projectChat: true }]) {
    assert.equal(isChannelChat(view), true);
    assert.equal(canReadPersonalContext(ws, view), false);
  }
  ws.memory.write?.(a, "The surprise is a kite.");
  const context = buildPersonalContext(ws, ws.bot(a), { ownerOnly: false });
  assert.doesNotMatch(JSON.stringify(context), /kite/);
  const parts = ws.instructionParts({ ...ws.chat(topic), group: true }, ws.bot(a));
  assert.doesNotMatch(JSON.stringify(parts), /kite/);
});

test("a first edit of a project's bots is no conflict, however an app worked them out", (t) => {
  const { ws, bot } = setup(t);
  const [a, b, c] = [bot("Nova"), bot("Orbit"), bot("Pip")];
  const id = ws.projects.create({ name: "Site" });
  ws.projects.startChat([a], id);
  ws.projects.startChat([b], id);
  const now = ws.channelWork.update(id, { botIds: [b, c], leadId: b }, { botIds: [b], leadId: b });
  assert.equal(now.conflict, undefined);
  assert.deepEqual([[...now.botIds].sort(), now.leadId], [[b, c].sort(), b]);
  assert.equal(ws.channelWork.update(id, { botIds: [b] }, { botIds: [c, b] }).conflict, undefined, "the order says nothing");
  assert.ok(ws.channelWork.update(id, { botIds: [b, a] }, { botIds: [c, b] }).conflict, "once chosen, someone else's choice counts");
});

test("two people editing: the second is told, nothing is lost, and history puts either back", (t) => {
  const { ws, bot } = setup(t);
  const a = bot("Nova");
  const ref = ws.createTopicChannel([a], "Launch", "Plan");
  const goal = ws.channelWork.saveGoal(ref, { text: "Ship" }, { kind: "bot", id: a, name: "Nova" });
  assert.deepEqual(goal.author, { kind: "bot", id: a, name: "Nova" });
  const first = ws.channelWork.saveGoal(ref, { id: goal.id, text: "Ship on Monday", base: goal.updatedAt });
  assert.equal(first.author.name, "Nova", "who wrote it stays");
  assert.equal(first.updatedBy.kind, "person");
  const second = ws.channelWork.saveGoal(ref, { id: goal.id, text: "Ship on Friday", base: goal.updatedAt - 1 });
  assert.equal(second.conflict.current.text, "Ship on Monday");
  assert.equal(ws.channelWork.find(ref).project.goals[0].text, "Ship on Monday");

  const brief = ws.channelWork.saveBrief(ref, "One", null);
  ws.channelWork.saveBrief(ref, "Two", brief.updatedAt);
  assert.equal(ws.channelWork.saveBrief(ref, "Three", brief.updatedAt).conflict.current.text, "Two");
  assert.equal(ws.channelWork.saveBrief(ref, "Three", null).conflict.current.text, "Two", "a Brief someone wrote first isn't written over");

  const base = { title: "Launch", purpose: "Plan" };
  ws.channelWork.update(ref, { title: "Launch day" }, base);
  assert.equal(ws.channelWork.update(ref, { title: "Liftoff" }, base).conflict.current.title, "Launch day");
  assert.equal(ws.channelWork.update(ref, { purpose: "Go" }, base).title, "Launch day", "a different field isn't a conflict");

  const history = ws.channelWork.history(ref);
  ws.channelWork.restore(ref, history.find((e) => e.what === "brief" && e.after === "Two").id);
  assert.equal(ws.channelWork.find(ref).project.brief.text, "One");
  ws.channelWork.restore(ref, history.find((e) => e.what === "details" && e.after.title).id);
  assert.equal(ws.channelWork.view(ref).title, "Launch");
  const now = ws.channelWork.find(ref).project.goals[0];
  ws.channelWork.removeGoal(ref, now.id, now.updatedAt);
  const back = ws.channelWork.restore(ref, ws.channelWork.history(ref).find((e) => e.what === "goal" && e.after === null).id);
  assert.deepEqual([back.id, back.text, back.author.name], [goal.id, "Ship on Monday", "Nova"]);
  assert.ok(!("channelHistory" in ws.projects.listed()[0]), "the history is read on its own, not with every snapshot");
});

test("the link carries every channel call, the owner's stay the owner's, and a member sees no path", () => {
  for (const method of CHANNEL_WORK_METHODS) assert.ok(REMOTE_METHODS.has(method), method);
  assert.ok(linkCapabilities(new Set(CHANNEL_WORK_METHODS)).includes("channel-work-v1"));
  assert.ok(!linkCapabilities(new Set(CHANNEL_WORK_METHODS.slice(1))).includes("channel-work-v1"));
  const role = { id: "r", perms: { projects: ["view", "contribute"], agents: ["view"] }, projects: ["p1"], bots: "all" };
  const team = { roles: [role], groups: [{ id: "g1", roleId: "r" }], members: [{ id: "m1", name: "Mira", groupId: "g1" }], chats: {} };
  const member = { kind: "member", memberId: "m1" };
  const lookups = { project: [{ id: "p1" }] };
  for (const method of CHANNEL_WORK_METHODS) {
    const refused = authorize(member, team, method, ["p1", method.endsWith("Goal") ? { text: "x" } : {}], lookups);
    if (method === "channelWork.saveGoal" || method === "channelWork.removeGoal") continue;
    assert.ok(refused, method + " is the owner's");
  }
  for (const method of ["channelWork.saveGoal", "channelWork.removeGoal"]) {
    assert.equal(authorize(member, team, method, ["p1", { text: "x" }], lookups), "", method + " in their project");
    assert.ok(authorize(member, team, method, ["p2", { text: "x" }], lookups), method + " in another project");
    assert.ok(authorize(member, team, method, ["topic-chat", { text: "x" }], lookups), method + " may not turn a topic channel into a project");
  }
  const project = {
    id: "p1", name: "Site", todos: [], goals: [{ id: "g", text: "Ship" }], channelHistory: [1], folder: "/home/me/site", folders: ["/home/me/site"],
    repo: { repository: "acme/site", base: "main", state: "paused", root: "/home/me/site", pause: { message: "x", files: ["secret.txt"] }, branches: {} },
  };
  const shown = filterParts({ projects: [project], chats: [], bots: [], tasks: [] }, member, team).projects[0];
  assert.deepEqual(shown.repo, { repository: "acme/site", base: "main", state: "paused" });
  assert.doesNotMatch(JSON.stringify(shown), /home|secret/);
});

test("calls are cut to their shape", () => {
  assert.deepEqual(channelWorkArgs("channelWork.saveGoal", ["p1", { text: "Ship", author: { name: "Boss" }, done: 1 }]), ["p1", { text: "Ship", done: false }]);
  assert.deepEqual(channelWorkArgs("channelWork.update", ["p1", { leadId: "b", color: "red" }]), ["p1", { leadId: "b" }]);
  assert.deepEqual(channelWorkArgs("channelWork.attachRepo", ["p1", { repository: "acme/site", root: "/etc" }]), ["p1", { repository: "acme/site" }]);
  assert.throws(() => channelWorkArgs("channelWork.saveGoal", ["", { text: "x" }]));
  assert.throws(() => channelWorkArgs("channelWork.saveGoal", ["p1", { text: "x".repeat(501) }]), /500/);
  assert.equal(channelWorkArgs("send", []), null);
});

test("with several computers, a channel's calls go to its own and come back with its ids", () => {
  const scoped = rescopeResult("channelWork.update", "srv-a", { title: "Site", purpose: "", botIds: ["b1"], leadId: "b1" });
  assert.deepEqual([scoped.botIds, scoped.leadId, scoped.title], [[scopeId("srv-a", "b1")], scopeId("srv-a", "b1"), "Site"]);
  const channel = scopeId("srv-a", "p1");
  assert.deepEqual(routeUnifiedCall("channelWork.update", [channel, { botIds: scoped.botIds, leadId: scoped.leadId }, { botIds: scoped.botIds }]),
    { kind: "remote", hostId: "srv-a", name: "channelWork.update", args: ["p1", { botIds: ["b1"], leadId: "b1" }, { botIds: ["b1"] }] });
  const text = "see " + scopeId("srv-b", "x");
  assert.deepEqual(routeUnifiedCall("channelWork.saveGoal", [channel, { text }]).args, ["p1", { text }], "its words choose no computer");
  const repo = rescopeResult("channelWork.syncRepo", "srv-a", { repository: "acme/site", base: "main", branches: [{ chatId: "c1", botId: "b1", branch: "x", state: "synced" }] });
  assert.equal(repo.branches[0].chatId, scopeId("srv-a", "c1"));
  assert.deepEqual(rescopeResult("channelWork.repositories", "srv-a", ["acme/site"]), ["acme/site"], "repository names stay names");
  const [entry] = rescopeResult("channelWork.history", "srv-a", [{ id: "h", what: "details", author: { kind: "bot", id: "b1", name: "Nova" }, before: { leadId: "b2" }, after: { leadId: "b1" } }]);
  assert.deepEqual([entry.author.id, entry.after.leadId, entry.id], [scopeId("srv-a", "b1"), scopeId("srv-a", "b1"), "h"]);
});

test("members are bots, people and guests, each its own kind", () => {
  assert.deepEqual(channelMembers({ botIds: ["b1", "b2"], leadId: "b2" }, { creator: "owner", people: ["m1", "owner"], guests: [{ id: "g1", name: "Sam", access: "read" }] }), [
    { kind: "bot", id: "b1" }, { kind: "bot", id: "b2", lead: true },
    { kind: "person", id: "owner", creator: true }, { kind: "person", id: "m1" },
    { kind: "guest", id: "g1", name: "Sam", access: "read" },
  ]);
});
