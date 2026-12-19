import { test } from "node:test";
import assert from "node:assert/strict";
import { shapeOf, type Rect } from "../src/ui/shape";
import { foldPages, pairingLayout, chatWorkLayout, menuBounds, pageMargins, workSlots, tabletopCanvas, chatHeaderEdges } from "../src/ui/duoLayout";

const at = (width: number, height: number, right = 0, fold: Rect | null = null, left = 0) => {
  const insets = { left, right, top: 0, bottom: 21 };
  const shape = shapeOf({ width, height, insets, tabBar: 64, native: { hinge: fold ? "partial" : "open", edge: null, fold } });
  return { width, height, insets, shape };
};
const upright = { x: 465, y: 0, width: 21, height: 669 };
const flat = { x: 0, y: 465, width: 669, height: 21 };
const book = at(951, 669, 84, upright);
const table = at(669, 951, 0, flat);
const closed = at(466, 678, 84);

test("Threads pushed on the 1398 × 2034 cover clears the 72-pixel system strip on either edge", () => {
  for (const box of [closed, at(466, 678, 0, null, 84)]) {
    for (const top of [0, 4, 12, 24, 48]) {
      const window = { ...box, insets: { ...box.insets, top } };
      const edges = chatHeaderEdges(window, true, true);
      assert.equal(top + edges.top, Math.max(72 / 3, top));
      assert.equal(edges.left + edges.right, 0, "the stack already reserves the side rail");
      assert.equal(chatHeaderEdges(window, true, false).top, 0, "no second inset on a tab or split chat");
      assert.equal(chatHeaderEdges(window, false, true).top, 0, "a sheet or non-Duo is unchanged");
    }
  }
  assert.equal(chatHeaderEdges(table, true, true).top, 0);
  assert.equal(chatHeaderEdges(at(669, 951), true, true).top, 0);
});

test("open landscape keeps the menu off both rounded corners and never charges the rail twice", () => {
  for (const [left, right] of [[0, 84], [84, 0], [0, 0]]) {
    const box = at(951, 669, right, null, left);
    const edges = chatHeaderEdges(box, true);
    assert.equal(edges.top, 16);
    assert.equal(edges.left, left ? 0 : 8);
    assert.equal(edges.right, right ? 0 : 8);
    const protectedBox = { ...box, insets: { top: 54, left: 28, right: 84, bottom: 21 } };
    assert.deepEqual(chatHeaderEdges(protectedBox, true), { top: 0, left: 0, right: 0 });
    assert.deepEqual(chatHeaderEdges(box, false), { top: 0, left: 0, right: 0 });
  }
  for (const box of [closed, table, at(678, 466), at(669, 951)])
    assert.deepEqual(chatHeaderEdges(box, true), { top: 0, left: 0, right: 0 });
});

test("Tabletop lends the lower page to reading until work or the keyboard occupies it", () => {
  for (const [width, height, y] of [[669, 951, 465], [703, 1000, 490]]) {
    const hinge = { x: 0, y, width, height: 21 };
    const layout = (work: boolean, keyboard: number, dock = 150) => tabletopCanvas(hinge, work, height, 80, keyboard, dock);
    assert.equal(layout(false, 0), null, "full conversation above the ordinary composer and tab bar");
    assert.equal(layout(true, 0), y);
    assert.equal(layout(false, 280), y);
    assert.equal(layout(true, 410), height - 410 - 150, "a tall keyboard and the composer never cover the last message");
    assert.equal(layout(false, 0), null, "restored immediately on dismiss");
    assert.equal(layout(true, 0, 460), height - 80 - 460);
    assert.equal(tabletopCanvas(null, true, height, 80, 300, 150), null);
  }
});

test("pairing fits the real content, placing the scanner and help on opposite pages", () => {
  assert.equal(pairingLayout(closed).first.width, 382);
  assert.equal(pairingLayout(closed).second, null);
  assert.equal(pairingLayout(book).first.width, 465);
  assert.equal(pairingLayout(book).second?.x, 486);
  assert.equal(pairingLayout(table).second?.y, 486);
  assert.equal(pairingLayout(at(678, 466, 84)).axis, "row");
  assert.equal(pairingLayout(at(669, 951)).axis, "column");
  for (const v of [closed, table, book, at(678,466,84), at(320,480), at(951,669,0,upright,84)]) {
    const { first, frame } = pairingLayout(v);
    assert.ok(frame <= first.width - 24 && frame <= first.height - 96 && frame > 0);
  }
});

test("rotation rejects a stale hinge and handles a rail on the left", () => {
  assert.equal(foldPages(at(669,951,0,upright)), null);
  assert.equal(foldPages(at(951,669,84,flat)), null);
  assert.equal(foldPages(at(951,669,84,{ ...upright, width: 0 }))?.first.width,465);
  assert.equal(foldPages(at(951,669,0,upright,84))?.first.width,381);
  assert.equal(menuBounds(book).paddingRight, 951 - 465 + 8);
  assert.equal(menuBounds(table).paddingTop, 486 + 44);
  assert.deepEqual(pageMargins(book), { marginRight: 402 });
  assert.deepEqual(pageMargins(table), { marginBottom: 486 });
  assert.deepEqual(pageMargins(closed), {});
  assert.ok(menuBounds(closed).paddingRight > 84);
});

test("all six postures keep an exit strip outside the menu, even with a leading rail", () => {
  for (const box of [closed, at(678,466,84), at(951,669,84), at(669,951), table, book, at(466,678,0,null,84)]) {
    const b = menuBounds(box);
    assert.ok(b.paddingLeft >= box.insets.left && b.paddingRight >= box.insets.right);
    assert.ok(b.paddingTop >= box.insets.top + 44);
    assert.ok(box.height - b.paddingBottom - b.paddingTop > 2 * 44);
    assert.ok(box.width - b.paddingLeft - b.paddingRight >= 300);
  }
});

test("work replaces a facing pane, never a third column or a row of phantom padding", () => {
  assert.equal(chatWorkLayout(book, 867, false).width, 465);
  assert.equal(chatWorkLayout(book, 381, true).kind, "sheet");
  assert.equal(chatWorkLayout(table, 669, true).kind, "table");
  assert.equal(chatWorkLayout(closed,382,true).kind,"sheet");
  assert.equal(chatWorkLayout(at(951,669,84),867,true).width,541);
  assert.equal(chatWorkLayout(at(951,669,84),867,false).width,867);
  assert.equal(chatWorkLayout(at(669,951),669,true).kind,"sheet");
  assert.deepEqual(workSlots(678,6),{ direct: 4, overflow: true });
  assert.deepEqual(workSlots(466,6),{ direct: 2, overflow: true });
  assert.deepEqual(workSlots(466,0),{ direct: 0, overflow: false });
});
