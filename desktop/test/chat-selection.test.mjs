// Shift+Click bulk selection in the chat list (src/chatSelection.ts): pinned chats and chats
// with a running turn are skipped by bulk Archive and Delete.
import assert from "node:assert/strict";
import test from "node:test";
import { skippedLine, splitBulkSelection, toggleSelected } from "../src/chatSelection.ts";

const chats = [
  { id: "a" },
  { id: "b", pinned: true },
  { id: "c" },
  { id: "d" },
];
const busy = (id) => id === "c";

test("splitBulkSelection skips pinned and busy chats and keeps selection order", () => {
  const out = splitBulkSelection(chats, ["d", "b", "c", "a"], busy);
  assert.deepEqual(out.targets.map((c) => c.id), ["d", "a"]);
  assert.deepEqual(out.skipped.map((s) => [s.chat.id, s.reason]), [["b", "pinned"], ["c", "busy"]]);
});

test("splitBulkSelection drops ids no longer in the list and duplicates", () => {
  const out = splitBulkSelection(chats, ["gone", "a", "a"], busy);
  assert.deepEqual(out.targets.map((c) => c.id), ["a"]);
  assert.equal(out.skipped.length, 0);
});

test("a pinned chat that is also running counts as pinned", () => {
  const out = splitBulkSelection([{ id: "x", pinned: true }], ["x"], () => true);
  assert.deepEqual(out.skipped.map((s) => s.reason), ["pinned"]);
});

test("skippedLine names what is left alone", () => {
  assert.equal(skippedLine([]), "");
  assert.equal(skippedLine([{ reason: "pinned" }, { reason: "pinned" }]), "Skips 2 pinned");
  assert.equal(skippedLine([{ reason: "pinned" }, { reason: "busy" }]), "Skips 1 pinned and 1 running");
});

test("toggleSelected adds and removes without mutating", () => {
  const start = new Set(["a"]);
  assert.deepEqual([...toggleSelected(start, "b")], ["a", "b"]);
  assert.deepEqual([...toggleSelected(start, "a")], []);
  assert.deepEqual([...start], ["a"]);
});
