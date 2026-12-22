// The work pane's rules (src/desk/workPane.ts): when there is room to split, how the space is shared,
// what lies over what, and whose work a part is.
import test from "node:test";
import assert from "node:assert/strict";
import { authorIn, backDetail, closeTop, dropDetail, enterDetail, frontPanel, NO_WORK, openDetail, openItem, workFront, workLayout, workShown, workSize } from "../src/desk/workPane.ts";
import { studioSize } from "../src/desk/studioSize.ts";

test("work sits beside the chat only from 720 by 500 up", () => {
  for (const [w, h, want] of [
    [719, 500, "sheet"], [720, 500, "split"], [719.99, 900, "sheet"], [720, 499, "page"], [720, 499.9, "page"],
    [1440, 499, "page"], [1440, 900, "split"], [560, 700, "sheet"], [559, 700, "page"], [852, 393, "page"],
  ]) assert.equal(workLayout(w, h), want, w + " x " + h);
});
test("the edge has no memory, so crossing it back and forth gives one answer for one size", () => {
  let last = "split";
  for (const w of [720, 719, 720, 719, 721, 719, 720]) {
    last = workLayout(w, 500, last);
    assert.equal(last, w >= 720 ? "split" : "sheet");
  }
  for (const h of [500, 499, 500, 499]) assert.equal(workLayout(900, h, last), h === 500 ? "split" : "page");
});
test("a minimized window measures nothing and changes nothing", () => {
  for (const last of ["split", "sheet", "page"]) for (const [w, h] of [[0, 0], [0, 800], [900, 0], [NaN, NaN]]) assert.equal(workLayout(w, h, last), last);
});
test("the split starts near 42 / 58, remembers a share and leaves both sides usable", () => {
  assert.equal(workSize(1000).width, 580);
  assert.equal(workSize(1000, .5).width, 500);
  for (const bad of [NaN, 0, 1, -3, Infinity]) assert.equal(workSize(1000, bad).width, 580);
  for (let w = 720; w <= 2600; w += 47) for (const share of [undefined, .01, .3, .58, .99]) {
    const { width } = workSize(w, share);
    assert.ok(width >= 340 && w - width >= 300, `${w} at ${share}: ${width}`);
  }
  for (const w of [0, 100, 300, 500]) { const s = workSize(w); assert.ok(s.min <= s.width && s.width <= s.max && s.max <= w); }
});
test("a detail lies over the item, and closing it gives the same item back", () => {
  const item = openItem(NO_WORK, "panel");
  const over = enterDetail(openDetail(item, "activity"), "crew");
  assert.equal(workFront(over), "crew");
  assert.equal(over.item, "panel");
  assert.equal(workFront(backDetail(over)), "activity");
  assert.deepEqual(enterDetail(over, "activity").details, ["activity"], "a detail already underneath is gone back to");
  assert.deepEqual(closeTop(over), item);
  assert.deepEqual(closeTop(item), NO_WORK);
  assert.deepEqual(openItem(over, "other"), { item: "other", details: [] });
  assert.deepEqual(dropDetail(openDetail(item, "hosted"), "hosted"), item);
  assert.equal(dropDetail(over, "hosted"), over);
});
test("a detail alone opens the pane, and closing it leaves none: never an empty pane", () => {
  const alone = openDetail(NO_WORK, "hosted");
  assert.ok(workShown(alone));
  assert.equal(workShown(closeTop(alone)), false);
  assert.equal(workShown(NO_WORK), false);
});
test("the panel to open is the one in front, else the newest that isn't live", () => {
  const [table, screen, web] = [{ id: "t", kind: "table" }, { id: "s", kind: "screen" }, { id: "w", kind: "web" }];
  assert.equal(frontPanel([table, web, screen], "t"), table);
  assert.equal(frontPanel([table, web, screen]), web);
  assert.equal(frontPanel([screen]), screen);
  assert.equal(frontPanel([]), undefined);
});
test("an author is a member by ID, or by a name only one of them has", () => {
  const team = [{ id: "a", name: "Glory" }, { id: "b", name: "Proof" }, { id: "c", name: "Proof" }];
  assert.equal(authorIn(team, " glory "), team[0]);
  assert.equal(authorIn(team, "c"), team[2]);
  for (const said of ["Proof", "Stranger", "", null, 4, {}]) assert.equal(authorIn(team, said), undefined);
});
test("the project page's dock keeps its share and leaves the page its room", () => {
  assert.equal(studioSize(1440, false).width, 456);
  for (const drawer of [true, false]) for (const w of [0, 220, 600, 760, 1050, 1800]) {
    const size = studioSize(w, drawer, .94);
    assert.ok(size.min >= 0 && size.min <= size.width && size.width <= size.max && size.max <= w);
    if (!drawer && w >= 760) assert.ok(size.available - size.max >= 360);
  }
});
