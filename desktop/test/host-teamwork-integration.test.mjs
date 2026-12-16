// Two real Link listeners, two workspaces and a separately paired approval device.
// Only the hosted profile directory and model providers are replaced by test doubles.
import assert from "node:assert/strict";
import test from "node:test";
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
