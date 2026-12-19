import { test } from "node:test";
import assert from "node:assert/strict";
import { shapeOf, type Rect } from "../src/ui/shape";
import { foldPages, pairingLayout, chatWorkLayout, menuBounds, pageMargins, workSlots } from "../src/ui/duoLayout";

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
