import assert from "node:assert/strict";
import { test } from "node:test";
import { inboxSession } from "../src/inboxView.ts";

test("another person or computer is another session; anything else keeps an open draft", () => {
  const member = (memberId) => ({ me: { memberId, role: { perms: { agents: ["view", "chat"] } } } });
  const state = { bots: [], chats: [], team: member("p"), remote: { using: { id: "second", state: "online" }, selection: 1 } };
  const session = inboxSession(state);
  assert.equal(inboxSession({ ...state, chats: [{ id: "new" }], requests: [{ id: "ask" }] }), session);
  assert.notEqual(inboxSession({ ...state, team: member("q") }), session);
  assert.notEqual(inboxSession({ ...state, remote: { ...state.remote, selection: 2 } }), session);
  assert.notEqual(inboxSession({ ...state, remote: { ...state.remote, using: { id: "third", state: "online" } } }), session);
});
