// Where a chat's header starts (src/features/home/strip.ts) and the room under a chat's
// message box (chatDockRoom in src/ui/shape.ts). Both are plain logic: this is what can be checked
// without a phone. How it looks is for a device.
import assert from "node:assert/strict";
import { test } from "node:test";
import { frostUnder } from "../src/features/home/strip";
import { chatDockRoom, dockGap, phoneDockMetrics } from "../src/ui/shape";

test("the message box leaves the tab bar's room once, and only the home indicator's on a page", () => {
  for (const [width, side, bottom] of [[320, 0, 0], [390, 10, 24], [390, 0, 34]]) {
    const dock = phoneDockMetrics(width, { top: 0, left: side, right: side, bottom });
    const room = chatDockRoom({ bottom, tabRoom: dock.tabRoom, pane: true, nativeTabInset: false, pad: 8 });
    assert.equal(room, dock.bottom + dock.size, "no extra gap over either phone dock size");
  }
  // The phone the gap was seen on (2026-11-28): in a tab its safe area is 85 points, the bar included.
  // The bar's 64 points were added again, which put the message box 149 points up.
  assert.equal(chatDockRoom({ bottom: 85, tabRoom: 64, pane: true, nativeTabInset: true, pad: 8 }), 85);
  // With the bar in the side rail there is no bar's room, and the safe area is the home indicator's.
  assert.equal(chatDockRoom({ bottom: 21, tabRoom: 0, pane: true, nativeTabInset: true, pad: 8 }), 21);
  // Beside the Duo's rail the box ends level with the rail's tabs, 24 points up, in a tab and on a page.
  for (const pane of [true, false]) for (const bottom of [0, 21, 34])
    assert.equal(chatDockRoom({ bottom, tabRoom: 0, pane, nativeTabInset: true, pad: 8, rail: true }) + dockGap(pane, 8), 24);
  // Elsewhere the safe area is the screen's own, and the bar's room is added to it.
  assert.equal(chatDockRoom({ bottom: 24, tabRoom: 96, pane: true, nativeTabInset: false, pad: 8 }), 120);
  // On a page the box's own padding sits inside the home indicator's room: it rests 34 points up, not 42.
  assert.equal(chatDockRoom({ bottom: 34, tabRoom: 64, pane: false, nativeTabInset: true, pad: 8 }) + 8, 34);
  assert.equal(chatDockRoom({ bottom: 0, tabRoom: 64, pane: false, nativeTabInset: true, pad: 8 }), 0);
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

test("a carousel arrangement survives serialization, host regrouping, and a computer temporarily going away", async () => {
  const { carouselOrder, rememberCarousel } = await import("../src/features/home/homeBot");
  const bots = ["primary", "A1", "A2", "B1"].map((id) => ({ id }));
  const saved = JSON.parse(JSON.stringify(rememberCarousel([], ["primary", "B1", "A1", "A2"])));
  assert.deepEqual(
    carouselOrder(bots, saved).map((b) => b.id),
    ["primary", "B1", "A1", "A2"],
  );
  const reordered = rememberCarousel(saved, ["primary", "A2", "A1"]);
  assert.deepEqual(
    carouselOrder([...bots, { id: "new" }], reordered).map((b) => b.id),
    ["primary", "B1", "A2", "A1", "new"],
  );
  assert.deepEqual(carouselOrder(bots, undefined), bots);
});

test("in unified view any bot can take the first place, one computer's ahead of another's", async () => {
  const { carouselOrder, movedOrder } = await import("../src/features/home/homeBot");
  // Host A's bots come first in the merge; Host B's first bot is dropped before them.
  const merged = ["A1", "A2", "B1", "B2"].map((id) => ({ id }));
  const ids = movedOrder(merged.map((b) => b.id), "B1", 0)!;
  assert.deepEqual(ids, ["B1", "A1", "A2", "B2"]);
  assert.deepEqual(carouselOrder(merged, ids, false).map((b) => b.id), ["B1", "A1", "A2", "B2"]);
  assert.deepEqual(carouselOrder(merged, ids).map((b) => b.id), ["A1", "B1", "A2", "B2"], "one computer still keeps its primary first");
  assert.equal(movedOrder(["A1", "B1"], "A1", 0), undefined, "no change, nothing to save");
  assert.deepEqual(movedOrder(["A1", "B1"], "A1", 9), ["B1", "A1"]);
});

test("the row sits as close to the top as is safe on every phone, and the message box close to the bottom", async () => {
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

  // Bottom: 4 points over a tab bar (the system's bar is the edge), the old 8 on a page, which
  // chatDockRoom takes out of the home indicator's room.
  assert.equal(dockGap(true, 8), 4);
  assert.equal(dockGap(false, 8), 8);
  // Home indicator (34), Android gesture bar (24), 3-button bar (48), none (0): never under the edge.
  for (const bottom of [34, 24, 48, 0]) {
    const room = chatDockRoom({ bottom, tabRoom: 64, pane: false, nativeTabInset: true, pad: 8 });
    assert.ok(room + dockGap(false, 8) >= bottom, "clear of the bottom inset at " + bottom);
    assert.ok(room + dockGap(false, 8) >= Math.max(8, bottom), "keeps at least 8 points of air at " + bottom);
  }
});
