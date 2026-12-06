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

test("a shrinking list of matches keeps the shown one in range", async () => {
  const { clampMatch } = await import("../src/features/chat/find");
  assert.equal(clampMatch(5, 3), 3);
  assert.equal(clampMatch(2, 3), 1, "fewer matches: the last one");
  assert.equal(clampMatch(0, 3), 0, "none: back to the start");
  assert.equal(clampMatch(4, -1), 0);
});

test("reopening find and matching the same message scrolls to it again", async () => {
  const { followMatch } = await import("../src/features/chat/find");
  let shown: string | undefined;
  const moves: string[] = [];
  for (const key of ["m3", "m3", undefined, "m3", "m1"]) {
    const next = followMatch(shown, key);
    shown = next.shown;
    if (next.move) moves.push(key!);
  }
  assert.deepEqual(moves, ["m3", "m3", "m1"], "a repeat doesn't move; after no match the same one moves again");
});
