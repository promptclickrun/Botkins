// Escape on a Face page or chat (src/face/escape.ts): one press closes one layer.
import assert from "node:assert/strict";
import test from "node:test";
import { freeEscape, onFreeEscape } from "../src/face/escape.ts";

const layer = (role, visible = true) => ({ role, checkVisibility: () => visible });
/** A page with these layers; a selector finds a layer by its role's own attribute. */
const page = (layers = [], inert = false) => ({
  layers,
  querySelector: (selector) => (selector === ".shell[inert]" && inert ? {} : null),
  querySelectorAll(selector) { return this.layers.filter((l) => selector.includes(l.role)); },
});
const press = (extra = {}) => {
  const event = { key: "Escape", altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, isComposing: false, defaultPrevented: false, target: { closest: () => null }, ...extra };
  event.preventDefault = () => { event.defaultPrevented = true; };
  return event;
};
/** Runs a press through a window: listeners on the way down, then those on the way up. */
function fakeWindow() {
  const listeners = [];
  return {
    listeners,
    addEventListener: (_type, run, capture = false) => listeners.push({ run, capture }),
    removeEventListener: (_type, run, capture = false) => { const at = listeners.findIndex((l) => l.run === run && l.capture === capture); if (at >= 0) listeners.splice(at, 1); },
    dispatch(event) { for (const capture of [true, false]) for (const l of [...listeners]) if (l.capture === capture) l.run(event); },
  };
}

test("only a plain Escape that nothing nearer wants is free", () => {
  assert.equal(freeEscape(press(), page()), true);
  assert.equal(freeEscape(press({ key: "a" }), page()), false);
  assert.equal(freeEscape(press({ shiftKey: true }), page()), false);
  assert.equal(freeEscape(press({ isComposing: true }), page()), false);
  assert.equal(freeEscape(press({ target: { closest: () => ({}) } }), page()), false, "typing");
  assert.equal(freeEscape(press({ target: null }), page()), true);
  assert.equal(freeEscape(press(), page([], true)), false, "Settings is open over the window");
  for (const role of ["[role='dialog']", "[role='menu']", "[role='listbox']", "[data-escape]", "dialog[open]"]) {
    assert.equal(freeEscape(press(), page([layer(role)])), false, role);
    assert.equal(freeEscape(press(), page([layer(role, false)])), true, role + ", closed");
  }
});

test("the press that closes a drawer doesn't also leave the page, even when the drawer is gone first", () => {
  const win = fakeWindow(), view = page([layer("[role='dialog']")]);
  let left = 0;
  // The drawer's own listener (src/TaskDrawer.tsx) closes it without marking the press.
  win.addEventListener("keydown", () => { view.layers = []; });
  const stop = onFreeEscape(() => left++, win, view);
  win.dispatch(press());
  assert.equal(left, 0);
  win.dispatch(press());
  assert.equal(left, 1);
  stop();
  assert.equal(win.listeners.length, 1);
});

test("a press something else handled on its way up stays", () => {
  const win = fakeWindow();
  let left = 0;
  win.addEventListener("keydown", (event) => event.preventDefault());
  onFreeEscape(() => left++, win, page());
  win.dispatch(press());
  assert.equal(left, 0);
});
