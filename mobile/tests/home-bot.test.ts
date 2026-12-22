// Where a chat's header starts (src/features/home/strip.ts) and the room under a chat's
// message box (chatDockRoom in src/ui/shape.ts). Both are plain logic: this is what can be checked
// without a phone. How it looks is for a device.
import assert from "node:assert/strict";
import { test } from "node:test";
import { frostUnder } from "../src/features/home/strip";
import { chatDockRoom } from "../src/ui/shape";

test("the message box rests just clear of the home indicator, or level with the Duo's rail", () => {
  for (const bottom of [34, 24, 48, 0]) assert.equal(chatDockRoom({ bottom, pad: 8 }) + 8, Math.max(8, bottom));
  for (const bottom of [0, 21, 34]) assert.equal(chatDockRoom({ bottom, pad: 8, rail: true }) + 8, 24);
});

test("the frost follows the measured bottom chat chrome", () => {
  // Bottom chrome: tight behind composer (and optional status capsule), finishing before the scroll-to-latest button (dock + 8).
  const composerOnly = frostUnder(62);
  assert.deepEqual(composerOnly, { whole: 40, end: 66 });
  assert.ok(composerOnly.end < 62 + 8, "does not bleed into scroll-to-latest or chat lines above composer");

  const withStatusCapsule = frostUnder(98);
  assert.deepEqual(withStatusCapsule, { whole: 76, end: 102 });
  assert.ok(withStatusCapsule.end < 98 + 8, "does not reach past StatusCapsule into scroll-to-latest");

  assert.equal(frostUnder(10).whole, 0);
  assert.deepEqual(frostUnder(0), { whole: 0, end: 0 });
});

test("the row sits as close to the top as is safe on every phone", async () => {
  const { rowTop, rowTopGap } = await import("../src/features/home/strip");
  // The safe area already clears the Dynamic Island (59), the notch (47), an Android status bar (24, 48).
  for (const top of [59, 62, 47, 50, 24, 48]) {
    assert.equal(rowTop(top), top + 2, "2 points under the safe area at " + top);
    assert.ok(rowTop(top) > top, "never into the island, notch or status bar at " + top);
    assert.ok(rowTop(top) < top + 4, "tighter than before (top + 4) at " + top);
  }
  // No top inset (a sheet, iPad Split View, an iPhone on its side): not flush with the edge.
  assert.equal(rowTopGap(0), 4);
  assert.equal(rowTop(0), 4);
});
