import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LinkHost } from "../link-host/index.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { baseParts } from "../link-host/parts.mjs";
import { authorize, filterParts } from "../link-host/team.mjs";
import { recordVoiceLine } from "../link-host/voice-history.mjs";
import { type FetchLike, LinkClient, pair } from "../src/link/client";
import type { Bot, ChatSummary } from "../src/link/types";
import { rescopeMobileResult, routeMobileCall, scopeId } from "../src/state/unified";

test("channel calls stay on the Lead's computer and keep all user text intact", () => {
  const ctx = { primaryId: "one", settingsHostId: "three", poolIds: ["one", "two", "three"] };
  const lead = scopeId("two", "pip");
  const title = scopeId("three", "title");
  const purpose = scopeId("two", "purpose");
  const id = scopeId("two", "c");
  const create = "createTopicChannel";
  const edit = "updateTopicChannel";
  assert.deepEqual(routeMobileCall(create, [[lead], title, purpose], ctx),
    { kind: "single", hostId: "two", args: [["pip"], title, purpose] });
  assert.deepEqual(routeMobileCall(edit, [id, [lead], title, purpose], ctx),
    { kind: "single", hostId: "two", args: ["c", ["pip"], title, purpose] });
  assert.equal(rescopeMobileResult(create, "c", "two", "one"), id);
  assert.equal(rescopeMobileResult(edit, "c", "two", "one"), id);
  assert.equal(routeMobileCall(create, [[lead, "local"], title, purpose], ctx).kind, "unavailable");
  assert.equal(routeMobileCall(edit, ["local", [lead], title, purpose], ctx).kind, "unavailable");
  assert.equal(routeMobileCall(edit, [id, [lead], title, purpose], { ...ctx, poolIds: ["one"] }).kind, "unavailable");
});

test("only the creator can edit as a member, with access to both the old and new agents", () => {
  const role = { id: "r", perms: { agents: ["view", "chat"], chats: ["view", "create", "manage"] }, bots: ["a", "b"] };
  const team = {
    roles: [role], groups: [{ id: "g", roleId: "r" }],
    members: [{ id: "m_a", groupId: "g" }, { id: "m_b", groupId: "g" }], chats: { c: ["m_b"] },
  };
  const creator = { kind: "member", memberId: "m_a" };
  const guest = { kind: "member", memberId: "m_b" };
  const chat = { id: "c", botId: "a", botIds: ["a", "b"], topicChannel: { purpose: "Personal" }, createdBy: "m_a" };
  const lookup = { bot: [{ id: "a" }, { id: "b" }, { id: "c" }], chat: [chat] };
  const create = (ids: string[]) => authorize(creator, team, "createTopicChannel", [ids, "Budget", ""], lookup);
  const edit = (ids: string[], person = creator) => authorize(person, team, "updateTopicChannel", ["c", ids, "Budget", ""], lookup);
  assert.equal(create(["a", "b"]), "");
  assert.ok(create(["a", "c"]));
  assert.equal(edit(["b"]), "");
  assert.ok(edit(["a", "c"]));
  assert.match(edit(["b"], guest), /started this chat/);
  role.perms.chats = ["view", "create"];
  assert.ok(edit(["b"]));
  role.perms.chats = ["view", "manage"];
  assert.ok(create(["b"]));
  role.bots = ["a"];
  assert.ok(edit(["a"]));
  assert.deepEqual(filterParts({ chats: [chat], "chat:c": { messages: [] } }, creator, team).chats, []);
});

test("an isolated invite cannot leave a channel unable to send messages", () => {
  const role = { id: "isolated", isolated: true, bots: "all", perms: { agents: ["view", "chat"], chats: ["view"] } };
  const team = { roles: [role], groups: [{ id: "g", roleId: role.id }], members: [{ id: "m", groupId: "g" }], chats: {} };
  const chat = { id: "solo", botId: "pip", botIds: ["pip"], topicChannel: { purpose: "Travel" } };
  const fixture = { store: { data: { team } }, chatOf: () => chat };
  assert.throws(() => LinkHost.prototype.inviteToChat.call(fixture, chat.id, "m"), /only join direct chats/);
  assert.deepEqual(team.chats, {});
});

test("a channel named New chat keeps its name after the first voice message", () => {
  const chat = { title: "New chat", topicChannel: { purpose: "" }, messages: [] };
  assert.ok(recordVoiceLine(chat, "v", "What do I have tomorrow?", true, undefined));
  assert.equal(chat.title, "New chat");
});

test("a member's channel has its creator from the first snapshot", async () => {
  const backend = new MockBackend({ speed: 0.01 });
  const agent = (backend.state.bots as Bot[]).find((bot) => !bot.hidden)!;
  const principal = { kind: "member", memberId: "m_a" };
  const created = backend.call("createTopicChannel", [[agent.id], "Travel", "", "m_b"], { principal });
  assert.equal(backend.state.chats[0].createdBy, "m_a");
  assert.equal(await created, backend.state.chats[0].id);
});

test("a paired phone starts a single-agent channel, changes its Lead and keeps its messages", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "botkins-topic-")));
  const backend = new MockBackend({ speed: 0.01 });
  const host = new LinkHost({ dir, backend, port: 0, extraHosts: ["127.0.0.1"], relay: false });
  t.after(async () => {
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  await host.setEnabled(true);
  const real = fetch as unknown as FetchLike;
  const paired = await pair(real, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "Phone", platform: "ios" });
  const client = new LinkClient(paired, { fetch: real, onParts() {}, onState() {} });
  t.after(() => client.stop());
  assert.ok(backend.capabilities.includes("topic-channel-v1"));
  const [a, b] = (backend.state.bots as Bot[]).filter((bot) => !bot.hidden);
  const id = await client.call<string>("createTopicChannel", [a.id], " Travel ", " Family trips ");
  const summary = () => (baseParts(backend.state, {}).chats as ChatSummary[]).find((chat) => chat.id === id)!;
  assert.equal(summary().title, "Travel");
  assert.deepEqual(summary().topicChannel, { purpose: "Family trips" });
  assert.deepEqual(summary().botIds, [a.id]);
  const chat = backend.chat(id);
  const ask = async (prompt: string) => {
    await client.call("send", id, prompt);
    for (let i = 0; i < 200 && backend.turns.has(id); i++) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(chat.messages.at(-1)?.role, "assistant");
    return chat.messages.at(-1)?.botId;
  };
  assert.equal(await ask("What's next?"), a.id);
  await assert.rejects(client.call("updateTopicChannel", id, [b.id, b.id], "Travel", ""), /once/);
  assert.equal(summary().botId, a.id);
  assert.equal(await client.call("updateTopicChannel", id, [b.id, a.id], "Vacation", "Packing"), id);
  assert.equal(summary().botId, b.id);
  assert.equal(await ask("What's next?"), b.id);
  assert.equal(await ask("@" + a.name + " Can you help?"), a.id);
  assert.equal(summary().botId, b.id);
  assert.equal(summary().count, 6);
  await assert.rejects(client.call("setChatProject", id, null), /separate from projects/);
  await assert.rejects(client.call("renameChat", id, "Temporary"), /Edit channel/);
  await assert.rejects(client.call("regenerateChatTitle", id), /can't be regenerated/);
  assert.equal(summary().title, "Vacation");
  await client.call("deleteBot", b.id);
  assert.deepEqual(summary().botIds, [a.id]);
  assert.equal(summary().botId, a.id);
  assert.deepEqual(backend.demoFileRoots(id), []);
});
