import assert from "node:assert/strict";
import { test } from "node:test";
import { inboxBots, inboxMain, inboxSession, inboxThreadSession, resumeChats, updateRef } from "../src/inboxView.ts";

const a = { id: "a" }, b = { id: "b" };
const remote = { id: "rh~second~a", hostId: "second" };
const host = { id: "second", state: "online", capabilities: ["main-chat-v1"] };
const state = { bots: [a, b, remote], chats: [], remote: { unified: true, unifiedHosts: [host] } };
const member = (memberId, chats) => ({ me: { memberId, role: { perms: { agents: ["view", "chat"], chats } } } });

test("Inbox uses first visible bot on each active computer until there is a deliberate pin", () => {
  assert.deepEqual(inboxBots(state).shown, [a, remote]);
  const pin = { ...b, pinned: true };
  assert.deepEqual(inboxBots({ ...state, bots: [a, pin, remote] }).shown, [pin]);
  assert.deepEqual(inboxBots({ ...state, bots: [{ ...pin, hidden: true }, a, remote] }).shown, [a, remote]);
  for (const change of [{ state: "offline" }, { member: true }, { capabilities: [] }]) {
    assert.deepEqual(inboxBots({ ...state, remote: { unified: true, unifiedHosts: [{ ...host, ...change }] } }).shown, [a]);
  }
});

test("only the viewer's own Main chat can open, never a recent thread or another person's Main", () => {
  const mine = { id: "mine", botId: a.id, main: true, createdBy: "p" };
  const view = { bots: [a], chats: [{ ...mine, id: "recent", main: false }, { ...mine, id: "other", createdBy: undefined }, mine], team: member("p", ["view"]) };
  assert.equal(inboxMain(view, a), mine);
  assert.deepEqual(inboxBots({ ...view, chats: view.chats.slice(0, 2) }).shown, []);
  assert.deepEqual(inboxBots({ ...view, team: member("p", []) }).shown, []);
  assert.deepEqual(inboxBots({ ...view, team: undefined, remote: { using: { ...host, member: true } } }).shown, []);
  assert.notEqual(inboxSession(view), inboxSession({ ...view, team: member("q", ["view"]) }));
});

test("a non-Main Inbox sheet stays scoped to its thread, computer and viewer without requiring a pin", () => {
  const chat = { id: "rh~second~c", botId: remote.id, hostId: "second", hostMember: true };
  const joined = { ...state, remote: { unified: true, unifiedHosts: [{ ...host, member: true, capabilities: [] }] } };
  const as = (memberId, chats = ["view"]) => ({ ...joined, inboxMembers: { second: { memberId, perms: { agents: ["view"], chats } } } });
  const session = inboxThreadSession(as("p"), chat);
  assert.ok(session);
  assert.notEqual(session, inboxThreadSession(as("q"), chat));
  assert.notEqual(session, inboxThreadSession(as("p"), { ...chat, id: "rh~second~d" }));
  assert.equal(inboxThreadSession(as("p", []), chat), undefined);
  assert.equal(inboxThreadSession(joined, chat), undefined);
  assert.equal(inboxThreadSession(as("p"), { ...chat, botId: a.id }), undefined);
  assert.equal(inboxThreadSession(as("p"), { ...chat, main: true, createdBy: "q" }), undefined);
  assert.equal(inboxThreadSession({ ...as("p"), remote: { unified: true, unifiedHosts: [] } }, chat), undefined);
});

test("a cleared update follows its computer between Unified and single view, not other viewers or later runs", () => {
  const run = { time: 123, run: { id: "done" } };
  const single = { remote: { using: host } };
  const ref = updateRef(single, run);
  assert.equal(updateRef(state, { ...run, chat: remote, run: { id: "rh~second~done" } }), ref);
  assert.notEqual(updateRef(state, run), ref);
  assert.notEqual(updateRef({ ...single, team: member("p", ["view"]) }, run), ref);
  assert.notEqual(updateRef(single, { ...run, time: 124 }), ref);
});

test("card clears follow the chat and revision, not its message position or a different member", () => {
  const card = { key: "chat:a:pick", time: 123, chat: a, action: { key: "pick", kind: "question", revision: 1, at: 2, optional: true } };
  const single = { remote: { using: host } };
  const ref = updateRef(single, card);
  const joined = { ...card, chat: remote, action: { ...card.action, at: 3 } };
  assert.equal(updateRef(state, joined), ref);
  assert.notEqual(updateRef(single, { ...card, action: { ...card.action, revision: 2 } }), ref);
  assert.notEqual(updateRef(single, { ...card, chat: b }), ref);
  assert.notEqual(updateRef(single, { ...card, action: { ...card.action, key: "other" } }), ref);
  const team = id => ({ ...state, inboxMembers: { second: { memberId: id } } });
  assert.notEqual(updateRef(team("p"), joined), ref);
  assert.notEqual(updateRef(team("p"), joined), updateRef(team("q"), joined));
  assert.equal(updateRef(team("p"), joined), updateRef({ ...single, team: member("p", ["view"]) }, card));
});

test("resume only offers real recent conversations, not background work, empty or archived chats", () => {
  const chat = { botId: a.id, id: "active", time: 10, messages: [{ role: "user", text: "Hi" }] };
  const older = { ...chat, id: "older", time: 5 };
  const chats = [older, chat, ...[{ archived: true }, { panelId: "x" }, { schedules: [{ routine: true }] }, { messages: [] }, { hostDispatch: true }, { job: {} }].map((p, i) => ({ ...chat, id: String(i), ...p }))];
  assert.deepEqual(resumeChats({ ...state, chats }), [chat, older]);
  assert.deepEqual(resumeChats({ ...state, chats, team: member("p", []) }), []);
});
