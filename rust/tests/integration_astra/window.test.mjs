// node --test rust/tests/integration_astra/window.test.mjs (Node 24)
import assert from "node:assert/strict";
import test from "node:test";
import { ShellState } from "../../../desktop/desktop/shell/state.mjs";
import { WindowState } from "../../../desktop/src/hotState.ts";
import { positions } from "../../../desktop/shared/windowLists.mjs";

const row = (from, total) => ({ id: "read", loaded: { local: true, open: true, from, total } });
function pair(count = 1) {
  const shell = new ShellState(), page = new WindowState();
  const runs = Array.from({ length: count }, (_, i) => ({ id: "r" + i, chatId: "read", status: "Completed" }));
  const chats = [{ ...row(3, 6), messages: [{ text: "a" }, { text: "b" }, { text: "c" }] }, { id: "closed", messages: [] }];
  const list = items => ({ order: items.map(r => r.id), items });
  const first = shell.apply({ base: 0, seq: 1, set: { streams: { read: "x" } }, lists: { chats: list(chats), runs: list(runs) } });
  page.whole(structuredClone(first));
  return { shell, page, first };
}

test("a hot suffix and a numbered edit preserve the rows outside the edit", () => {
  const { shell, page, first } = pair(20_000);
  const initial = page.workspace();
  const prior = initial.chats[0];
  const patch = { seq: 3, base: 1, set: { streams: {} }, lists: { chats: { items: [
    { ...row(4, 7), edits: [{ at: 4, message: { text: "B" } }, { at: 6, message: { text: "d" } }] }
  ] } } };
  let events = 0;
  page.subscribe(() => events++);
  assert.ok(page.hot({ seq: 2, base: 1, appends: [{ chat: "read", name: "streams", from: 1, add: "y" }] }));
  assert.equal(events, 0);
  assert.equal(page.text("local", "read"), "xy");
  const next = shell.apply(patch);
  assert.ok(page.hot({ seq: 3, base: 1, patch: structuredClone(patch) }));
  assert.equal(events, 1);
  assert.equal(initial.runs, page.workspace().runs);
  assert.deepEqual(next.chats[0].messages.map(m => m.text), ["B", "c", "d"]);
  assert.equal(next.chats[1], first.chats[1]);
  assert.equal(page.workspace().chats[0].messages[1], prior.messages[2]);
  assert.deepEqual(page.workspace().chats, next.chats);
  assert.deepEqual(prior.messages.map(m => m.text), ["a", "b", "c"]);
});

test("a missing row, a wrong fork or a missed sequence asks for a reset without publishing half an edit", () => {
  const { shell, page, first } = pair();
  const initial = page.workspace();
  for (const item of [{ ...row(4, 7), edits: [] }, { ...row(3, 6), activeFork: "changed", edits: [] },
    { ...row(3, 6), edits: [{ at: 2, message: { text: "bad" } }] }]) {
    const patch = { seq: 2, base: 1, set: { bad: true }, lists: { chats: { items: [item] } } };
    assert.throws(() => shell.apply(patch), { code: "BASE" });
    assert.equal(page.hot({ seq: 2, base: 1, patch }), false);
    assert.equal(page.workspace(), initial);
    assert.deepEqual(shell.whole(), first);
  }
  assert.equal(page.hot({ seq: 3, base: 1, patch: {} }), false);
  const reset = shell.apply({ seq: 4, base: 0, set: { chats: [], runs: [], streams: {} } });
  page.whole(reset);
  assert.deepEqual(page.workspace(), reset);
  assert.ok(page.hot({ seq: 2, base: 1, patch: { set: { bad: true } } }));
  assert.equal(page.workspace().bad, undefined);
});

test("a run edit uses the prior order until an insertion or deletion", () => {
  const { shell, page } = pair(20_000);
  const rows = page.workspace().runs;
  const order = positions(rows);
  const next = { ...rows.at(-1), title: "new title" };
  const patch = { seq: 2, base: 1, lists: { runs: { items: [next] } } };
  shell.apply(patch);
  assert.ok(page.hot({ seq: 2, base: 1, patch }));
  assert.equal(positions(page.workspace().runs), order);
  assert.equal(page.workspace().runs.at(-1), next);
  assert.equal(page.workspace().runs[0], rows[0]);
  const remove = { seq: 3, base: 2, lists: { runs: { order: [next.id] } } };
  shell.apply(remove);
  assert.ok(page.hot({ seq: 3, base: 2, patch: remove }));
  assert.deepEqual(page.workspace(), shell.whole());
  assert.equal(positions(page.workspace().runs).get(next.id), 0);
});
