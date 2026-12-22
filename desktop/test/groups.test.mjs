import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { catchUp, createGroupChat, groupInstructions, isGroup, markSeen, memberSessionId, responders } from "../desktop/groups.mjs";

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-groups-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = new Workspace(dir, async () => ({}), () => {});
  return { ws, bots: ws.state.bots };
}

test("group chats hold two to six distinct bots", (t) => {
  const { ws, bots } = setup(t);
  const [a, b, c] = bots.map((x) => x.id);
  const id = createGroupChat(ws, [a, b, c]);
  const chat = ws.chat(id);
  assert.ok(isGroup(chat));
  assert.equal(chat.botId, a, "the first member leads");
  assert.equal(chat.title, "Pip, Scout, Patch");
  assert.deepEqual(Object.keys(chat.members), [a, b, c]);
  assert.notEqual(memberSessionId(chat, a), memberSessionId(chat, b));
  assert.throws(() => createGroupChat(ws, [a]), /2 to 6/);
  assert.throws(() => createGroupChat(ws, [a, a]), /each bot once/);
  assert.throws(() => createGroupChat(ws, [a, "nope"]), /Unknown bot/);
  assert.equal(isGroup(ws.chat(ws.createChat(a))), false);
});

test("topic channels validate names, purpose, roster and permissions before creating or editing", (t) => {
  const { ws } = setup(t);
  const count = ws.state.chats.length;
  assert.throws(() => ws.createTopicChannel([], "Travel"), /1 to 6/);
  assert.throws(() => ws.createTopicChannel(Array(7).fill("pip"), "Travel"), /1 to 6/);
  assert.throws(() => ws.createTopicChannel(["pip", "pip"], "Travel"), /once/);
  assert.throws(() => ws.createTopicChannel(["pip"], "  "), /name/);
  assert.throws(() => ws.createTopicChannel(["pip"], "a".repeat(121)), /120/);
  assert.throws(() => ws.createTopicChannel(["pip"], "Travel", "a".repeat(501)), /500/);
  assert.throws(() => ws.createTopicChannel(["pip"], "Travel", "", "unknown-member"), /available/);
  assert.equal(ws.state.chats.length, count);

  const id = ws.createTopicChannel(["pip"], "  Travel  ", "  Weekend plans  ");
  const chat = ws.chat(id);
  assert.ok(isGroup(chat));
  assert.equal(chat.title, "Travel");
  assert.deepEqual(chat.topicChannel, { purpose: "Weekend plans" });
  assert.deepEqual(chat.botIds, ["pip"]);
  const previous = structuredClone(chat);
  assert.throws(() => ws.updateTopicChannel(id, ["pip", "missing"], "New", ""), /Unknown bot/);
  ws.bot("scout").hidden = true;
  assert.throws(() => ws.updateTopicChannel(id, ["scout"], "New", ""), /available/);
  assert.throws(() => ws.updateTopicChannel(ws.createGroupChat(["pip", "patch"]), ["pip"], "New", ""), /topic channel/);
  const author = { memberId: "unknown-member" };
  assert.throws(() => ws.send(id, "Hello", { author }), /team role/);
  assert.throws(() => ws.submit(id, "Hello", { author }), /team role/);
  ws.queues.set(id, [{ text: "Still waiting" }]);
  assert.throws(() => ws.updateTopicChannel(id, ["patch"], "New", ""), /waiting messages/);
  assert.deepEqual(chat, previous);
});

test("topic channels use one named member, one clear specialist, or the Lead", (t) => {
  const { ws, bots } = setup(t);
  const chat = ws.chat(ws.createTopicChannel(["pip", "scout", "patch"], "Launch"));
  const ids = (text) => responders(chat, bots, text).map((b) => b.id);
  assert.deepEqual(ids("What next?"), ["pip"]);
  assert.deepEqual(ids("What do local bike shops charge for a tune-up?"), ["scout"]);
  assert.deepEqual(ids("Can you debug this code?"), ["patch"]);
  assert.deepEqual(ids("Research the bug and refactor the code."), ["pip"]);
  assert.deepEqual(ids("@Scout, what about this bug?"), ["scout"]);
  assert.deepEqual(ids("@Patch, then @Scout"), ["patch", "scout"]);
  assert.deepEqual(ids("@everyone"), ["pip", "scout", "patch"]);
  assert.deepEqual(ids("Send it to hello@scout.com"), ["pip"]);
  assert.deepEqual(ids("Ask @ScoutX or @scout"), ["scout"]);
  ws.bot("patch").role = "Research partner";
  assert.deepEqual(ids("Research this"), ["pip"], "two matching agents make ownership ambiguous");
});

test("mentions choose who answers; otherwise everyone does", (t) => {
  const { ws, bots } = setup(t);
  ws.addBot({ name: "Pipster", role: "R", instructions: "I", face: "idle" });
  const all = ws.state.bots;
  const chat = ws.chat(createGroupChat(ws, all.map((b) => b.id)));
  const names = (text) => responders(chat, all, text).map((b) => b.name);
  assert.deepEqual(names("hello"), ["Pip", "Scout", "Patch", "Pipster"]);
  assert.deepEqual(names("@Patch then @scout, please"), ["Patch", "Scout"]);
  assert.deepEqual(names("@Pipster only"), ["Pipster"], "a longer name wins over its prefix");
  assert.deepEqual(names("@Pip only"), ["Pip"]);
  assert.deepEqual(names("hey @everyone"), ["Pip", "Scout", "Patch", "Pipster"]);
  assert.deepEqual(names("email me@pipmail.com"), ["Pip", "Scout", "Patch", "Pipster"], "an address isn't a mention");
});

test("each member catches up on what others said since its last turn", (t) => {
  const { ws, bots } = setup(t);
  const [pip, scout] = bots;
  const chat = ws.chat(createGroupChat(ws, [pip.id, scout.id]));
  chat.messages.push({ role: "user", text: "Plan a trip" });
  assert.equal(catchUp(chat, pip, bots), "Person: Plan a trip\n\n(Reply as Pip.)");
  chat.messages.push({ role: "assistant", botId: pip.id, text: "Try Lisbon." });
  markSeen(chat, pip.id);
  assert.equal(catchUp(chat, scout, bots), "Person: Plan a trip\n\nPip: Try Lisbon.\n\n(Reply as Scout.)");
  chat.messages.push({ role: "assistant", botId: scout.id, text: "Flights are cheap in May." });
  markSeen(chat, scout.id);
  chat.messages.push({ role: "user", text: "Great" });
  assert.equal(catchUp(chat, pip, bots), "Scout: Flights are cheap in May.\n\nPerson: Great\n\n(Reply as Pip.)");
  assert.match(groupInstructions(pip, [pip, scout]), /group chat with the person and these bots: Scout \(Research partner\)/);
});
