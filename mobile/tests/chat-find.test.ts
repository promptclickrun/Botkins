// Find in chat on the phone (src/features/chat/find.ts), the desktop app's ⌘F.
import assert from "node:assert/strict";
import test from "node:test";
import { closeChatFind, findLabel, findMatches, openChatFind, stepMatch, useChatFind } from "../src/features/chat/find";

const rows = [
  { key: "m3", kind: "message", message: { role: "assistant", text: "The relay closes idle sockets." } },
  { key: "w1", kind: "work", text: "relay" },
  { key: "t1", kind: "text", text: "Checking the Relay logs" },
  { key: "c1", kind: "message", message: { role: "command", text: "/relay" } },
  { key: "m1", kind: "message", message: { role: "user", text: "Why does the réLAY drop?" } },
];

test("find matches messages and a bot's interim text, newest first, ignoring case and accents", () => {
  assert.deepEqual(findMatches(rows, "relay"), ["m3", "t1", "m1"]);
  assert.deepEqual(findMatches(rows, "  "), []);
  assert.deepEqual(findMatches(rows, "nothing"), []);
});

test("stepping wraps round, and the label counts from one", () => {
  assert.equal(stepMatch(3, 0, 1), 1);
  assert.equal(stepMatch(3, 2, 1), 0);
  assert.equal(stepMatch(3, 0, -1), 2);
  assert.equal(stepMatch(0, 0, 1), 0);
  assert.equal(findLabel(3, 0, "relay"), "1 of 3");
  assert.equal(findLabel(0, 0, "relay"), "No matches");
  assert.equal(findLabel(3, 7, "relay"), "3 of 3");
  assert.equal(findLabel(3, 0, ""), "");
});

test("the bar belongs to one chat at a time and starts empty", () => {
  useChatFind.setState({ query: "old", at: 4, count: 9 });
  openChatFind("a");
  assert.deepEqual(useChatFind.getState(), { chatId: "a", query: "", at: 0, count: 0 });
  closeChatFind();
  assert.equal(useChatFind.getState().chatId, null);
});
