// Where a right-click menu opens (src/menuPlacement.ts): at the cursor, flipped left and up near the
// window's right and bottom edges, and never outside the window.
import assert from "node:assert/strict";
import test from "node:test";
import { placeMenu } from "../src/menuPlacement.ts";

const view = { width: 1200, height: 800 };
const size = { width: 210, height: 300 };

test("a menu opens at the cursor when it fits", () => {
  assert.deepEqual(placeMenu({ x: 100, y: 120 }, size, view), { left: 100, top: 120 });
});

test("near the right edge it opens to the cursor's left, near the bottom above it", () => {
  assert.deepEqual(placeMenu({ x: 1150, y: 120 }, size, view), { left: 940, top: 120 });
  assert.deepEqual(placeMenu({ x: 100, y: 700 }, size, view), { left: 100, top: 400 });
  assert.deepEqual(placeMenu({ x: 1195, y: 795 }, size, view), { left: 985, top: 495 });
});

test("a menu from a button goes above the button when it does not fit below", () => {
  assert.deepEqual(placeMenu({ x: 100, y: 704, above: 680 }, size, view), { left: 100, top: 376 });
});

test("a menu with no room either way is kept inside the window", () => {
  const tall = { width: 1300, height: 900 };
  assert.deepEqual(placeMenu({ x: 600, y: 400 }, tall, view), { left: 8, top: 8 });
  assert.deepEqual(placeMenu({ x: 4, y: 790 }, { width: 210, height: 790 }, view), { left: 8, top: 8 });
});
