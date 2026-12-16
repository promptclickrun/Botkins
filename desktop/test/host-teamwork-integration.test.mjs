// Real Link listeners, independent workspaces and a separately paired approval device.
// Only the hosted profile directory and model providers are replaced by test doubles.
import assert from "node:assert/strict";
import test from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { LinkHost } from "../desktop/link/server.mjs";
import { LinkClient, pair } from "../desktop/remote/link-client.mjs";
import { installTeamworkPeers } from "../desktop/teamwork-peers.mjs";
import { deviceCall } from "../desktop/device-call.mjs";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";

async function computer(t, name, directory, answer) {
  const dir = tempDir(t);
  const listeners = new Set();
  const fake = fakeClient(answer);
  const workspace = new Workspace(join(dir, "workspace"), fake.client, () => listeners.forEach(fn => fn()));
  const link = new LinkHost({ dir: join(dir, "link"), port: 0, relay: false, backend: {
    info: () => ({ app: "botkins", version: "test", platform: process.platform }),
    snapshot: () => workspace.snapshot(),
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    call: deviceCall({ workspace, folders: {}, handlers: {
      respond: (id, choice, person) => workspace.interactions.respond(id, choice, true, person),
    } }),
  } });
  await link.setEnabled(true);
  t.after(() => link.stop());
  link.store.set({ profiles: { owner: { profileId: "person", deviceId: name, statusKey: "testing", name: "Owner" }, members: {} } });
  const address = "127.0.0.1:" + link.port;
  const row = { name, serverId: link.store.data.serverId, serverKey: link.store.data.keys.publicKey.toString("base64url"), member: false, hosts: [address] };
  directory.push(row);
  installTeamworkPeers({ workspace, link }, {
    session: { profileId: "person" }, token: () => "test-session",
    profileApi: () => ({ home: async () => ({ hosts: directory, profile: { id: "person" } }) }),
  });
  return { row, workspace, link, address, log: fake.log };
}

async function until(read) {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    const result = read();
    if (result) return result;
    await delay(20);
  }
  throw new Error("Timed out waiting for the paired device");
}

test("paired owner hosts dispatch without a permission card and return the destination bot's own task_list result", async t => {
  const directory = [];
  const b = await computer(t, "Studio", directory, async (_id, _options, session) => {
    const tasks = JSON.parse(await session.tool("task_list", {}));
    return { data: { content: tasks.map(task => task.title).join(", ") } };
  });
  b.workspace.tasks.save({ title: "Check the Studio build", botId: "scout", status: "later" });
  b.workspace.tasks.save({ title: "Another bot's work", botId: "patch", status: "later" });
  b.workspace.setPreferences({ approval: "ask" });
  const a = await computer(t, "Laptop", directory, async (_id, _options, session) => {
    const { hosts } = JSON.parse(await session.tool("list_host_teammates", {}));
    const { host, bots } = JSON.parse(await session.tool("list_host_teammates", { host: hosts[0].serverId }));
    const target = bots.find(bot => bot.name === "Scout");
    const { reply } = JSON.parse(await session.tool("ask_teammate", { host: host.serverId, teammate: target.id, message: "List your tasks" }));
    return { data: { content: reply } };
  });
  const requests = [];
  for (const { workspace } of [a, b]) workspace.events.on("request", request => requests.push(request));
  const targetMain = b.workspace.mainChat("scout");
  const chat = a.workspace.mainChat("pip");
  const turn = a.workspace.send(chat, "Source chat history stays on Laptop.");
  try {
    await until(() => requests.length || b.log.sent.length);
    assert.deepEqual(requests, []);
    await turn;
    assert.equal(a.workspace.chat(chat).messages.at(-1).text, "Check the Studio build");
    assert.deepEqual(b.workspace.chat(targetMain).messages, []);
    assert.deepEqual(b.log.sent.map(([, body]) => body), ["List your tasks"]);
    assert.deepEqual(requests, []);
  } finally {
    await a.workspace.stop(chat);
    b.workspace.hostDispatch.close();
  }
});

test("the destination can ask its local teammate and run a subagent with only one helper slot", { timeout: 15000 }, async t => {
  const directory = [];
  const b = await computer(t, "Studio", directory, async (id, _options, session) => {
    if (id.includes("-team-")) return { data: { content: "Patch checked the build" } };
    if (id.includes("-sub-")) return { data: { content: "worker checked the log" } };
    const local = JSON.parse(await session.tool("ask_teammate", { teammate: "Patch", message: "Check the build" }));
    const child = JSON.parse(await session.tool("subagent_run", { task: "Check the log", async: true }));
    const worker = JSON.parse(await session.tool("subagent_wait", { id: child.id }));
    return { data: { content: `${local.reply}; ${worker.reply}` } };
  });
  b.workspace.agentWork.capacity.helper = 1;
  b.workspace.setPreferences({ approval: "ask", toolLoading: "always" });
  const a = await computer(t, "Laptop", directory, async (_id, _options, session) => {
    const { reply } = JSON.parse(await session.tool("ask_teammate", { host: b.row.serverId, teammate: "scout", message: "Check with Patch and a worker" }));
    return { data: { content: reply } };
  });
  const chat = a.workspace.mainChat("pip");
  const requests = [];
  b.workspace.events.on("request", request => requests.push(request));
  try {
    await a.workspace.send(chat, "Ask Studio");
    assert.equal(a.workspace.chat(chat).messages.at(-1).text, "Patch checked the build; worker checked the log");
    assert.equal(a.log.sent.length, 1);
    assert.equal(b.log.sent.length, 3);
    const [[parent], [helper, question], [child, task]] = b.log.sent;
    assert.match(question, /Message from Scout.*\nCheck the build/);
    assert.match(task, /Task:\nCheck the log/);
    for (const id of [helper, child]) {
      assert.equal(b.log.configs.get(id).workingDirectory, b.log.configs.get(parent).workingDirectory);
      assert.ok(!b.log.sessions.get(id).toolNames().some(name => ["ask_teammate", "subagent_run", "payment_request"].includes(name)));
    }
    assert.deepEqual(requests, []);
    assert.equal(b.workspace.childWork.live.size, 0);
    assert.equal(b.workspace.subagents.runs.size, 0);
    assert.deepEqual(b.workspace.chat(b.workspace.mainChat("patch")).messages, []);
  } finally {
    b.workspace.hostDispatch.close();
    await a.workspace.stop(chat);
  }
});

test("the teammate hop limit stops further asks but still allows independent node discovery", { timeout: 15000 }, async t => {
  const directory = [];
  let others, bounce, overLimit, nodes;
  const ask = async (session, host, message) => JSON.parse(await session.tool("ask_teammate", { host, teammate: "scout", message })).reply;
  const a = await computer(t, "Laptop", directory, async (_id, _options, session) => {
    return { data: { content: await ask(session, b.row.serverId, "Check with Studio") } };
  });
  const b = await computer(t, "Studio", directory, async (_id, _options, session) => {
    others = JSON.parse(await session.tool("list_host_teammates", {})).hosts;
    bounce = await ask(session, a.row.serverId, "Back to Laptop").catch(e => e.message);
    return { data: { content: await ask(session, c.row.serverId, "Ask the build host") } };
  });
  const c = await computer(t, "Build", directory, async (_id, _options, session) => {
    overLimit = await ask(session, a.row.serverId, "Third hop").catch(e => e.message);
    nodes = JSON.parse(await session.tool("list_node_hosts", {})).hosts;
    return { data: { content: "Build checked" } };
  });
  const chat = a.workspace.mainChat("pip");
  await a.workspace.send(chat, "Check the build");
  assert.equal(a.workspace.chat(chat).messages.at(-1).text, "Build checked");
  assert.deepEqual(others.map(host => host.serverId), [c.row.serverId]);
  assert.match(bounce, /cannot go back/);
  assert.match(overLimit, /cross-host limit/);
  assert.deepEqual(nodes.map(host => host.serverId), [a.row.serverId]);
  for (const computer of [a, b, c]) assert.equal(computer.log.sent.length, 1);
  for (const computer of [b, c]) {
    const [session] = computer.log.sessions.values();
    for (const name of ["list_node_hosts", "list_node_files", "node_stat_file", "node_read_file", "node_write_file"]) {
      assert.ok(session.toolNames().includes(name), name);
    }
    assert.ok(session.toolNames().includes("ask_teammate"));
    assert.equal(computer.workspace.teamwork.outgoing.pending.size, 0);
  }
});

test("a dispatched teammate discovers a third host and returns node_stat_file only after owner approval", { timeout: 15000 }, async t => {
  const directory = [];
  const node = await computer(t, "Build", directory, async () => { throw new Error("A file operation must not start a turn."); });
  node.workspace.nodeHost.setup({ name: "Build" });
  node.workspace.setPreferences({ approval: "ask" });
  const folder = tempDir(t);
  writeFileSync(join(folder, "build.txt"), "ready");
  const project = node.workspace.projects.create({ name: "Output", folder });
  node.workspace.nodeHost.shareProject(project, true);
  const seen = {};
  const b = await computer(t, "Studio", directory, async (_id, _options, session) => {
    seen.hosts = JSON.parse(await session.tool("list_node_hosts", {})).hosts;
    const [build] = seen.hosts;
    const args = { host: build.serverId, project: build.projects[0].id, path: "build.txt" };
    seen.detail = JSON.parse(await session.tool("list_node_hosts", { host: args.host }));
    seen.back = await session.tool("node_stat_file", { ...args, host: a.row.serverId }).catch(e => e.message);
    seen.backList = await session.tool("list_node_hosts", { host: a.row.serverId }).catch(e => e.message);
    const stat = JSON.parse(await session.tool("node_stat_file", args));
    seen.list = await session.tool("list_node_files", { host: args.host, project: args.project }).catch(e => e.message);
    return { data: { content: `${stat.type}: ${stat.size} bytes` } };
  });
  b.workspace.setPreferences({ approval: "ask", toolLoading: "always" });
  const a = await computer(t, "Laptop", directory, async (_id, _options, session) => {
    const { reply } = JSON.parse(await session.tool("ask_teammate", { host: b.row.serverId, teammate: "scout", message: "Check the build size" }));
    return { data: { content: reply } };
  });
  a.workspace.setPreferences({ approval: "all" });
  const chat = a.workspace.mainChat("pip");
  const requested = Promise.withResolvers();
  b.workspace.events.once("request", requested.resolve);
  const turn = a.workspace.send(chat, "Ask Studio");
  try {
    const outcome = await Promise.race([turn.then(() => "finished"), requested.promise]);
    assert.notEqual(outcome, "finished", "the node operation must wait for a decision on Studio");
    assert.deepEqual(seen.hosts.map(h => h.serverId), [node.row.serverId]);
    assert.equal(seen.detail.host.serverId, node.row.serverId);
    assert.match(seen.back, /cannot go back/);
    assert.match(seen.backList, /cannot go back/);
    assert.ok(outcome.nodeAsk && outcome.ownerOnly);
    assert.equal(outcome.botId, "scout");
    assert.equal(outcome.targetHostName, "Build");
    assert.equal(b.workspace.chat(outcome.chatId).hostDispatch, true);
    assert.deepEqual(a.workspace.interactions.snapshot(), []);
    assert.deepEqual(node.workspace.interactions.snapshot(), []);
    const listing = Promise.withResolvers();
    b.workspace.events.once("request", listing.resolve);
    b.workspace.interactions.respond(outcome.id, { action: "approve" });
    const next = await Promise.race([turn.then(() => null), listing.promise]);
    assert.ok(next?.nodeAsk && next.ownerOnly, "the stat must not authorize an independent folder listing");
    assert.notEqual(next.nodeAsk, outcome.nodeAsk);
    assert.equal(next.chatId, outcome.chatId);
    b.workspace.interactions.respond(next.id, { action: "deny" });
    await turn;
    assert.match(seen.list, /declined/);
    assert.equal(a.workspace.chat(chat).messages.at(-1).text, "file: 5 bytes");
    assert.equal(node.log.sent.length, 0);
    assert.equal(b.workspace.teamwork.outgoing.pending.size, 0);
    assert.deepEqual(b.workspace.interactions.snapshot(), []);
    const [session] = b.log.sessions.values();
    await assert.rejects(session.tool("list_node_hosts", {}), /no longer active|turn has ended/i);
  } finally {
    b.workspace.hostDispatch.close();
    await a.workspace.stop(chat);
  }
});

test("a safe provider failure reaches the source teammate instead of raw exception text", async t => {
  const directory = [];
  const b = await computer(t, "Studio", directory, async () => {
    throw Object.assign(new Error("Rate limit. Private prompt: red balloon\n    at mock (/home/private/test.js:1:1)"), { status: 429 });
  });
  const a = await computer(t, "Laptop", directory, async (_id, _options, session) => {
    const error = await session.tool("ask_teammate", { host: b.row.serverId, teammate: "scout", message: "Check the build" }).catch(e => e.message);
    return { data: { content: error } };
  });
  const chat = a.workspace.mainChat("pip");
  await a.workspace.send(chat, "Ask Studio");
  const text = a.workspace.chat(chat).messages.at(-1).text;
  assert.match(text, /Scout couldn't answer: .*limit/i);
  assert.doesNotMatch(text, /private|balloon|mock|test\.js/i);
});

test("only the destination owner's Inbox receives the bot's tool approval and question", async t => {
  const directory = [];
  const b = await computer(t, "Studio", directory, async (_id, _options, session) => {
    const { permissions, interaction } = session.config();
    const decision = await permissions.onRequest({ kind: "shell", fullCommandText: "pwd", intention: "Check the folder" }, {});
    const { answer } = await interaction.onUserInputRequest({ question: "Which build?", choices: ["Stable", "Preview"] });
    return { data: { content: `${decision.kind}: ${answer}` } };
  });
  b.workspace.setPreferences({ approval: "ask" });
  const a = await computer(t, "Laptop", directory, async (_id, _options, session) => {
    const { reply } = JSON.parse(await session.tool("ask_teammate", { host: b.row.serverId, teammate: "scout", message: "Check the build" }));
    return { data: { content: reply } };
  });
  a.workspace.setPreferences({ approval: "all" });
  const pairing = await pair(fetch, { hosts: [b.address], code: b.link.startPairing().code, serverKey: b.row.serverKey }, { name: "Owner phone", platform: "ios" });
  const parts = {};
  const owner = new LinkClient(pairing, { fetch, onParts: changes => Object.assign(parts, changes), onState() {} });
  t.after(() => owner.stop());
  owner.start();
  await until(() => parts.bots);
  const targetMain = b.workspace.mainChat("scout");
  const chat = a.workspace.mainChat("pip");
  const turn = a.workspace.send(chat, "Ask Studio");
  try {
    const card = await until(() => parts.live?.requests?.[0]);
    assert.equal(card.kind, "permission");
    assert.equal(card.title, "Check the folder");
    assert.equal(card.botId, "scout");
    assert.ok(!card.dispatch);
    assert.notEqual(card.chatId, targetMain);
    assert.equal(b.workspace.chat(card.chatId).hostDispatch, true);
    assert.equal(b.log.sent.length, 1);
    assert.equal(a.workspace.interactions.snapshot().length, 0);
    await owner.call("respond", card.id, { action: "approve" });
    const question = await until(() => parts.live?.requests?.find(item => item.kind === "question"));
    assert.equal(question.chatId, card.chatId);
    assert.equal(question.title, "Which build?");
    assert.equal(a.workspace.interactions.snapshot().length, 0);
    await owner.call("respond", question.id, { action: "answer", value: "Stable" });
    await turn;
    assert.equal(a.workspace.chat(chat).messages.at(-1).text, "approve-once: Stable");
    assert.deepEqual(b.workspace.chat(targetMain).messages, []);
    assert.deepEqual(b.workspace.interactions.snapshot(), []);
    await assert.rejects(owner.call("respond", card.id, { action: "approve" }));
    assert.equal(b.log.sent.length, 1);
  } finally {
    await a.workspace.stop(chat);
    b.workspace.hostDispatch.close();
  }
});
