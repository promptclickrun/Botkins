// The held state and its patches (desktop/shell/state.mjs).
import assert from "node:assert/strict";
import test from "node:test";
import { BASE_GONE, ShellState } from "../desktop/shell/state.mjs";

const whole = (seq = 1) => ({ seq, base: 0, set: { settings: { a: 1 }, chats: [{ id: "x", t: 1 }, { id: "y", t: 1 }] } });

test("a patch on base 0 is a whole state", () => {
  const state = new ShellState();
  assert.equal(state.held, false);
  assert.equal(state.whole(), null);
  state.apply(whole(4));
  assert.equal(state.seq, 4);
  assert.deepEqual(state.whole().settings, { a: 1 });
});

test("a patch builds on the number it was made for, and takes the next", () => {
  const state = new ShellState();
  state.apply(whole(1));
  state.apply({ seq: 2, base: 1, set: { settings: { a: 2 } }, gone: ["chats"] });
  assert.equal(state.seq, 2);
  assert.deepEqual(state.whole(), { settings: { a: 2 }, seq: 2 });
});

test("a patch on another base is refused with BASE and changes nothing", () => {
  const state = new ShellState();
  state.apply(whole(1));
  for (const base of [2, 7]) {
    assert.throws(() => state.apply({ seq: 9, base, set: { settings: "no" } }), (error) => error.code === BASE_GONE);
  }
  assert.equal(state.seq, 1);
  assert.deepEqual(state.whole().settings, { a: 1 });
});

test("a patch before any whole is refused with BASE", () => {
  assert.throws(() => new ShellState().apply({ seq: 2, base: 1, set: {} }), (error) => error.code === "BASE");
});

test("a list patch gives the order and only the items that changed", () => {
  const state = new ShellState();
  state.apply(whole(1));
  state.apply({ seq: 2, base: 1, lists: { chats: { order: ["z", "y", "x"], items: [{ id: "z", t: 2 }, { id: "x", t: 3 }] } } });
  assert.deepEqual(state.whole().chats, [{ id: "z", t: 2 }, { id: "y", t: 1 }, { id: "x", t: 3 }]);
});

test("a list patch that drops an id leaves it out", () => {
  const state = new ShellState();
  state.apply(whole(1));
  state.apply({ seq: 2, base: 1, lists: { chats: { order: ["y"] } } });
  assert.deepEqual(state.whole().chats, [{ id: "y", t: 1 }]);
});

test("a list patch naming an item the shell lacks is refused, and the state is not half changed", () => {
  const state = new ShellState();
  state.apply(whole(1));
  assert.throws(
    () => state.apply({ seq: 2, base: 1, set: { settings: { a: 99 } }, lists: { chats: { order: ["x", "nobody"] } } }),
    (error) => error.code === BASE_GONE,
  );
  assert.equal(state.seq, 1);
  assert.deepEqual(state.whole().settings, { a: 1 });
  assert.equal(state.whole().chats.length, 2);
});

test("the whole is a copy, so a page holding an earlier one is not changed under it", () => {
  const state = new ShellState();
  state.apply(whole(1));
  const earlier = state.whole();
  state.apply({ seq: 2, base: 1, set: { settings: { a: 5 } } });
  assert.deepEqual(earlier.settings, { a: 1 });
  assert.equal(earlier.seq, 1);
});

test("clear forgets the state, so the next patch needs a whole", () => {
  const state = new ShellState();
  state.apply(whole(1));
  state.clear();
  assert.equal(state.seq, 0);
  assert.throws(() => state.apply({ seq: 2, base: 1, set: {} }), (error) => error.code === "BASE");
});

test("a patch with no number, or a whole that is not an object, is invalid", () => {
  const state = new ShellState();
  assert.throws(() => state.apply({ base: 0, set: {} }), (error) => error.code === "INVALID");
  assert.throws(() => state.apply({ seq: 1, base: 0, set: [] }), (error) => error.code === "INVALID");
  assert.throws(() => state.apply(null), (error) => error.code === "INVALID");
});

test("a whole state has its lists beside its fields, empty ones too", () => {
  const state = new ShellState();
  assert.deepEqual(state.apply({ seq: 1, base: 0, set: { a: 1 }, lists: { chats: { order: [], items: [] }, runs: { order: ["r"], items: [{ id: "r" }] } } }), { a: 1, chats: [], runs: [{ id: "r" }], seq: 1 });
  assert.deepEqual(state.apply({ seq: 2, base: 0, set: { b: 2 }, lists: {} }), { b: 2, seq: 2 }, "nothing stays of the one before");
});
