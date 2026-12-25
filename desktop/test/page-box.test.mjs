// A bot's page in the work pane (src/pageBox.ts): the box each size draws it in, and the note on an update.
import assert from "node:assert/strict";
import test from "node:test";
import { pageBox, updateNote } from "../src/pageBox.ts";

test("a size keeps its device's width and is scaled down to fit, never up", () => {
  assert.deepEqual(pageBox("full", 700, 600), { width: 700, height: 600, scale: 1, left: 0, top: 0 });
  assert.deepEqual(pageBox("phone", 793, 632), { width: 393, height: 600, scale: 1, left: 200, top: 16 });
  // Room to spare: as tall as the phone, in the middle.
  assert.deepEqual(pageBox("phone", 793, 1052), { width: 393, height: 852, scale: 1, left: 200, top: 100 });
  const tablet = pageBox("tablet", 449, 632);
  assert.deepEqual([tablet.width, tablet.height, tablet.scale, tablet.left, tablet.top], [834, 1194, 0.5, 16, 17.5]);
  assert.equal(pageBox("tablet", 2000, 1300).scale, 1);
  // A pane narrower than a phone, and one with no size yet.
  const small = pageBox("phone", 340, 600);
  assert.ok(small.scale < 1 && small.left === 16);
  assert.ok(pageBox("phone", 0, 0).scale > 0);
});

test("only a page that changed under the person is news", () => {
  const now = { at: null, version: "b" };
  assert.equal(updateNote({ at: null, version: "a" }, now, 4), "Updated to version 4");
  assert.equal(updateNote({ at: null, version: "a" }, now, undefined), "Updated");
  assert.equal(updateNote(undefined, now, 4), "");
  assert.equal(updateNote({ at: null, version: "b" }, now, 4), "");
  assert.equal(updateNote({ at: 2, version: "a" }, now, 4), "", "going back to the newest");
  assert.equal(updateNote({ at: null, version: "a" }, { at: 2, version: "b" }, 4), "", "opening an older one");
});
