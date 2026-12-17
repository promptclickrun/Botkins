// The first tab's row of bots as numbers (src/features/home/strip.ts) and the room under a chat's
// message box (chatDockRoom in src/ui/shape.ts). Both are plain logic: this is what can be checked
// without a phone. How the row looks and feels is for a device.
import assert from "node:assert/strict";
import { test } from "node:test";
import { edgeRoom, faceScale, faceShown, frostOf, frostUnder, rowFaceSize, indexAt, middleOf, offsetOf, pillWords, STRIP, TUCK } from "../src/features/home/strip";
import { chatDockRoom, phoneDockMetrics } from "../src/ui/shape";

test("the bot in the middle of the row is the one on show, whatever the row's width", () => {
  for (const width of [139, 281, 290, 328]) {
    for (let index = 0; index < 8; index++) {
      // At a bot's own offset its middle is the row's middle.
      assert.equal(middleOf(index, offsetOf(index), width), width / 2);
      assert.equal(indexAt(offsetOf(index), 8), index);
    }
  }
  // A swipe that stops between two bots lands on the nearer one, and never past either end.
  assert.equal(indexAt(STRIP.slot * 2.4, 8), 2);
  assert.equal(indexAt(STRIP.slot * 2.6, 8), 3);
  assert.equal(indexAt(-50, 8), 0);
  assert.equal(indexAt(9999, 8), 7);
  assert.equal(indexAt(0, 0), 0);
  // The row rests on a slot: every resting offset is a whole number of slots.
  assert.equal(offsetOf(3) % STRIP.slot, 0);
  assert.equal(edgeRoom(STRIP.slot - 10), 0);
});

test("the bot on show is drawn large; the others small, whole and close together", () => {
  assert.equal(faceScale(0), 1);
  assert.equal(Math.round(faceScale(1) * STRIP.face), STRIP.small);
  assert.equal(Math.round(faceScale(-3) * STRIP.face), STRIP.small);
  assert.ok(STRIP.face >= STRIP.small * 2.5, "the difference is plain to see");
  // Nothing is behind the row but the chat, so no face is seen through: size alone says which bot is on show.
  assert.equal(faceShown(0), 1);
  assert.equal(faceShown(1), 1);
  assert.equal(faceShown(-2), 1);
  // Only a face leaving at the row's end fades, over its last slot.
  assert.equal(faceShown(2.5), 0.5);
  assert.equal(faceShown(3), 0);
  assert.equal(faceShown(9), 0);
  // Half way between two bots, both are on their way: neither is whole, neither is small.
  assert.ok(faceScale(0.5) > faceScale(1) && faceScale(0.5) < 1);

  // With the second of eight bots on show, on a 440-point phone: where each bot's middle is in the row.
  const row = 440 - 2 * 8 - 2 * STRIP.side;
  const at = (index: number) => middleOf(index, offsetOf(1), row) - row / 2;
  assert.equal(at(1), 0);
  // The bots beside the large face stand clear of it, with space between.
  assert.ok(at(2) - STRIP.small / 2 - STRIP.face / 2 >= 8, "a neighbor touches the large face");
  assert.equal(at(0), -at(2));
  // Beyond them the small faces are a slot apart, close together, with space between.
  assert.equal(at(3) - at(2), STRIP.slot);
  assert.ok(STRIP.slot - STRIP.small >= 10 && STRIP.slot - STRIP.small <= 18);
  // Two bots show whole on each side of the one on show.
  assert.ok(at(3) + STRIP.small / 2 <= row / 2, "the second neighbor is cut off");
  // On a 393-point phone the second is whole too, or all but a point or two.
  assert.ok(at(3) + STRIP.small / 2 <= (393 - 2 * 8 - 2 * STRIP.side) / 2 + 6);
  // Mid-swipe the bots move apart smoothly: a bot never jumps as another takes the middle.
  for (let offset = 0; offset < offsetOf(4); offset += 3) {
    const step = middleOf(2, offset + 3, row) - middleOf(2, offset, row);
    assert.ok(Math.abs(step) <= 3 * (1 + STRIP.push / STRIP.slot) + 0.001, "a bot jumped at " + offset);
  }
  assert.deepEqual(pillWords({ name: " Pip ", role: " Chief of staff " }), { name: "Pip", role: "Chief of staff" });
  assert.deepEqual(pillWords({ name: "Pip" }), { name: "Pip", role: "" });
});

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
  // Elsewhere the safe area is the screen's own, and the bar's room is added to it.
  assert.equal(chatDockRoom({ bottom: 24, tabRoom: 96, pane: true, nativeTabInset: false, pad: 8 }), 120);
  // On a page the box's own padding sits inside the home indicator's room: it rests 34 points up, not 42.
  assert.equal(chatDockRoom({ bottom: 34, tabRoom: 64, pane: false, nativeTabInset: true, pad: 8 }) + 8, 34);
  assert.equal(chatDockRoom({ bottom: 0, tabRoom: 64, pane: false, nativeTabInset: true, pad: 8 }), 0);
});

test("the frost adapts tightly to the carousel, collapsed pill, and bottom chat chrome", () => {
  const top = 66;
  const rowTop = 54;
  const frost = frostOf(top);
  // Expanded carousel: whole to the middle of the buttons, gone right where the name pill begins.
  assert.equal(frost.expanded.whole, rowTop + STRIP.face / 2, "the buttons are centered on the raised faces");
  assert.equal(frost.expanded.end, rowTop + STRIP.face - STRIP.tuck, "clears right where the tucked name pill starts");
  assert.equal(frostOf(4).expanded.whole, STRIP.face / 2, "with no top inset the row starts at the screen edge");

  // Collapsed pill: retracts behind the status bar and upper half of the pill so chat beside/below the pill stays crisp.
  assert.ok(frost.tucked.whole > 0 && frost.tucked.whole < top, "status bar stays frosted when tucked");
  assert.ok(frost.tucked.end > top && frost.tucked.end < top + TUCK.pill, "tucked blur finishes before the bottom of the pill");
  assert.ok(frost.expanded.end - frost.tucked.end >= 45, "collapsing to pill reclaims substantial reading space");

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

test("landscape keeps the bot row, its voice anchor and frost compact", () => {
  for (const [width, height] of [[1210, 834], [844, 390]]) {
    const face = rowFaceSize(width, height);
    assert.equal(face, 56);
    assert.equal(Math.round(faceScale(1, face) * face), STRIP.small);
    const landscapeFrost = frostOf(4, face);
    assert.equal(landscapeFrost.expanded.end, (face + STRIP.button) / 2);
    assert.ok(landscapeFrost.tucked.end < landscapeFrost.expanded.end, "tucking in landscape also shrinks the top frost");
  }
  assert.equal(rowFaceSize(390, 844), STRIP.face);
  assert.equal(rowFaceSize(834, 1210), STRIP.face);
});

test("the row sits as close to the top as is safe on every phone, and the message box close to the bottom", async () => {
  const { rowTop, rowTopGap } = await import("../src/features/home/strip");
  const { dockGap } = await import("../src/ui/shape");
  // The safe area already clears the Dynamic Island (59), the notch (47), an Android status bar (24, 48).
  for (const top of [59, 62, 47, 50, 24, 48]) {
    assert.equal(rowTop(top), top + 2, "2 points under the safe area at " + top);
    assert.ok(rowTop(top) > top, "never into the island, notch or status bar at " + top);
    assert.ok(rowTop(top) < top + 4, "tighter than before (top + 4) at " + top);
  }
  // No top inset (a sheet, iPad Split View, an iPhone on its side): not flush with the edge.
  assert.equal(rowTopGap(0), 4);
  assert.equal(rowTop(0), 4);
  // The raised faces still fit under the safe area: the lift is never more than the room above the row.
  for (const top of [0, 24, 47, 59]) assert.ok(rowTop(top) - Math.min(12, rowTop(top)) >= 0);
  // The frost follows the row's real top.
  assert.equal(frostOf(rowTop(59)).expanded.whole, rowTop(59) - 12 + STRIP.face / 2);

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
