import assert from "node:assert/strict";
import { test } from "node:test";
import { sheetHeights } from "../src/ui/sheetHeights";

test("a full Android sheet starts under the status bar, and a lower one keeps its share of that room", () => {
  const { sheetAllowedDetents: [half, full], sheetShouldOverflowTopInset } = sheetHeights([0.6, 1], 52, 914);
  assert.ok(sheetShouldOverflowTopInset, "the library must not take the status bar off a second time");
  assert.ok(Math.abs(full! * 914 - (914 - 52)) < 0.01);
  assert.ok(Math.abs(half! / full! - 0.6) < 1e-9);
});

test("before the window has a size, the sheet keeps the heights it was given", () => {
  assert.deepEqual(sheetHeights([0.6, 1], 0, 0).sheetAllowedDetents, [0.6, 1]);
});
