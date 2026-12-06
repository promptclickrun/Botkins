// The one slot over the message box (src/shared/composerStack.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { composerStack, focusRequestOnArrowUp, stackLine } from "../src/shared/composerStack.ts";

const none = { requests: 0, side: false, queued: 0, workers: 0 };

test("one part is open at a time, and a request always is when there is one", () => {
  assert.deepEqual(composerStack(none), { open: null, folded: [] });
  assert.deepEqual(composerStack({ ...none, requests: 2, queued: 1, workers: 3, side: true }), { open: "request", folded: ["side", "queue", "workers"] });
  assert.deepEqual(composerStack({ ...none, queued: 2, workers: 1 }), { open: "queue", folded: ["workers"] });
  assert.deepEqual(composerStack({ ...none, side: true, queued: 2, picked: "queue" }), { open: "queue", folded: ["side"] }, "a part opened from the foot");
  assert.deepEqual(composerStack({ ...none, requests: 1, queued: 2, picked: "queue" }).open, "request", "an owed answer wins over a pick");
  assert.deepEqual(composerStack({ ...none, workers: 2 }), { open: null, folded: ["workers"] }, "workers are a line, never a card");
  assert.deepEqual(composerStack({ ...none, queued: 1, picked: "side" }).open, "queue", "a pick that is gone falls back");
});

test("a folded part is one short line", () => {
  const input = { ...none, requests: 3, queued: 2, workers: 1, side: true };
  assert.equal(stackLine("request", input, "request"), "2 more requests");
  assert.equal(stackLine("request", { ...input, requests: 2 }, "request"), "1 more request");
  assert.equal(stackLine("request", { ...input, requests: 1 }, "queue"), "1 request");
  assert.equal(stackLine("queue", input, "request"), "2 queued");
  assert.equal(stackLine("side", input, "request"), "Side answer");
  assert.equal(stackLine("workers", input, "request"), "1 out working");
});

test("ArrowUp from an empty message box goes to the request", () => {
  const base = { key: "ArrowUp", empty: true, menuOpen: false, request: true, modifiers: false };
  assert.equal(focusRequestOnArrowUp(base), true);
  assert.equal(focusRequestOnArrowUp({ ...base, empty: false }), false, "text in the box: the caret moves");
  assert.equal(focusRequestOnArrowUp({ ...base, menuOpen: true }), false, "a picker uses the arrows");
  assert.equal(focusRequestOnArrowUp({ ...base, request: false }), false);
  assert.equal(focusRequestOnArrowUp({ ...base, modifiers: true }), false);
  assert.equal(focusRequestOnArrowUp({ ...base, key: "ArrowDown" }), false);
});
