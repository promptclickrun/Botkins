// Face Home's arrangement (src/features/face/layout/homePlan.ts) on every device study, 0 to 14 bots.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bottom, faceLayout, right } from "../src/features/face/layout/geometry";
import { BAND, cellArt, firstShown, homePlan, MENU, offsetOf, share } from "../src/features/face/layout/homePlan";
import { shapeOf, type Rect } from "../src/ui/shape";
import type { WindowBox } from "../src/ui/duoLayout";
import devices from "./fixtures/face-devices.json";

type Rail = "left" | "right" | null;
const team = (n: number) => Array.from({ length: n }, (_, i) => "b" + i);
function box(id: string, rail?: Rail, real = false): WindowBox {
  const d = devices.find((one) => one.id === id)!;
  const side = rail === undefined ? (d.rail === "none" ? null : d.rail as Rail) : rail;
  const upright = d.h > d.w;
  const insets = { top: real ? 44 : 0, bottom: real ? 21 : 0, left: side === "left" ? 84 : real && !upright && !side ? 50 : 0, right: side === "right" ? 84 : real && !upright && !side ? 50 : 0 };
  const fold = d.hinge && { x: d.hinge[0]!, y: d.hinge[1]!, width: d.hinge[2]!, height: d.hinge[3]! };
  const shape = shapeOf({ width: d.w, height: d.h, insets, native: { hinge: fold ? "partial" : "open", fold, window: { width: d.w, height: d.h } } as never });
  return { width: d.w, height: d.h, insets, shape: { ...shape, rail: side } };
}
const planOf = (b: WindowBox, n: number, scale = 1, rtl = false) =>
  homePlan(team(n), faceLayout(b, undefined, rtl), { width: b.width, height: b.height }, scale, rtl);
const onScreen = (frame: Rect, r: Rect): Rect => ({ ...r, x: r.x + frame.x, y: r.y + frame.y });
const meets = (a: Rect, b: Rect) => a.x < right(b) - 0.01 && right(a) > b.x + 0.01 && a.y < bottom(b) - 0.01 && bottom(a) > b.y + 0.01;

for (const d of devices) for (const real of [false, true]) test(`${d.id}${real ? " with insets" : ""}: every bot once, in order, with room for its name`, () => {
  const b = box(d.id, undefined, real);
  const layout = faceLayout(b);
  for (let n = 0; n <= 14; n++) for (const scale of [1, 2]) {
    const plan = planOf(b, n, scale);
    const cells = plan.areas.flatMap((part) => part.cells);
    assert.deepEqual(cells.map((c) => c.id), team(n), "read in the person's order");
    for (const part of plan.areas) {
      assert.ok(part.height >= part.frame.height - 0.5, "no empty strip under the last bot");
      for (const [i, cell] of part.cells.entries()) {
        assert.ok(cell.paint.height >= BAND - 0.01 && cell.safe.width >= 100, `${n} bots: ${cell.id} is ${cell.paint.width} × ${cell.paint.height}`);
        for (const other of part.cells.slice(i + 1)) assert.ok(!meets(cell.paint, other.paint));
        const safe = onScreen(part.frame, cell.safe);
        assert.ok(safe.x >= layout.usable.x - 0.01 && right(safe) <= right(layout.usable) + 0.01, "clear of the rail and cutouts");
        if (layout.fold && n > 1) assert.ok(right(part.frame) <= layout.fold.x + 0.01 || part.frame.x >= right(layout.fold) - 0.01
          || bottom(part.frame) <= layout.fold.y + 0.01 || part.frame.y >= bottom(layout.fold) - 0.01, "one side of the fold");
        if (layout.fold && n === 1) assert.ok(!meets(safe, layout.fold));
        // Color runs under the rail to the window's edge; the safe part above doesn't.
        if (!layout.fold && b.shape.rail) assert.ok(b.shape.rail === "right" ? Math.max(...plan.areas.map((one) => right(one.frame))) >= b.width - 0.01 : Math.min(...plan.areas.map((one) => one.frame.x)) <= 0.01, "color under the rail");
      }
    }
    if (n) {
      const first = onScreen(plan.areas[0]!.frame, cells[0]!.safe);
      assert.ok(plan.menu.x >= first.x && plan.menu.x + 48 <= right(first) && plan.menu.y >= first.y - 0.01, "the menu sits in the first bot's corner");
    }
  }
});

test("six bots take the shapes in the kit's frames", () => {
  const shape = (id: string, rail?: Rail) => planOf(box(id, rail), 6).areas.map((part) => {
    const rows = new Map<number, number>();
    for (const cell of part.cells) rows.set(cell.paint.y, (rows.get(cell.paint.y) ?? 0) + 1);
    return [...rows.values()].join("+");
  });
  assert.deepEqual(shape("dp"), ["1+1+1+1+1+1"]);
  assert.deepEqual(shape("ios"), ["1+1+1+1+1+1"]);
  for (const id of ["dl", "iosl", "androidl"]) assert.deepEqual(shape(id), ["3+3"]);
  assert.deepEqual(shape("book"), ["1", "1+1+1+1+1"]);
  assert.deepEqual(shape("table"), ["3", "3"]);
  for (const id of ["openp", "tabp"]) assert.deepEqual(shape(id), ["1+2+2+1"]);
  for (const id of ["openl", "tabl"]) assert.deepEqual(shape(id), ["1", "1+1", "1+1+1"]);
});

test("book: a left rail gives the primary 381 points, and nobody changes place", () => {
  const plan = planOf(box("book", "left"), 6);
  assert.deepEqual(plan.areas.map((part) => [part.frame.x, part.frame.width]), [[0, 465], [486, 465]]);
  // The paint takes the rail's 84; the primary's safe part stays the 381 beside it.
  assert.deepEqual([plan.areas[0]!.cells[0]!.safe.x, plan.areas[0]!.cells[0]!.safe.width], [84, 381]);
  const rtl = planOf(box("book"), 6, 1, true);
  assert.equal(rtl.areas[0]!.frame.x, 486, "in right-to-left text the primary starts on the right");
  assert.equal(rtl.menu.x + MENU, 861, "and the menu is in its far corner");
});

test("right-to-left mirrors every arrangement: same order, clear of the rail, and no cell twice", () => {
  for (const d of devices) for (const n of [1, 2, 3, 4, 6, 14]) {
    const b = box(d.id, undefined, true), { usable } = faceLayout(b);
    const plan = planOf(b, n, 1, true);
    const cells = plan.areas.flatMap((part) => part.cells.map((cell) => ({ id: cell.id, safe: onScreen(part.frame, cell.safe) })));
    assert.deepEqual(cells.map((cell) => cell.id), team(n));
    for (const [i, { safe }] of cells.entries()) {
      assert.ok(safe.x >= usable.x - 0.01 && right(safe) <= right(usable) + 0.01, d.id);
      if (i && Math.abs(safe.y - cells[i - 1]!.safe.y) < 1) assert.ok(safe.x < cells[i - 1]!.safe.x, d.id + ": reads from the right");
    }
    assert.ok(plan.menu.x + MENU <= right(cells[0]!.safe) && plan.menu.x >= cells[0]!.safe.x, d.id + ": the menu is on the first bot");
  }
});

test("a long roster scrolls in the reachable part, and the next band shows", () => {
  const part = (id: string) => planOf(box(id), 14).areas.at(-1)!;
  for (const id of ["dp", "ios", "book", "table", "openl", "tabl", "dl"]) {
    const list = part(id);
    assert.ok(list.height > list.frame.height, id + " scrolls");
    const cut = list.cells.some((cell) => cell.paint.y < list.frame.height && bottom(cell.paint) > list.frame.height + 1);
    assert.ok(cut, id + " shows part of what comes next");
  }
  assert.equal(planOf(box("table"), 14).areas[0]!.cells.length, 3, "three stay above the fold");
});

test("a new arrangement scrolls to the bot that was first on screen", () => {
  const cover = planOf(box("dp"), 14).areas[0]!;
  const open = planOf(box("openp"), 14).areas[0]!;
  const y = offsetOf(cover, "b4");
  assert.equal(firstShown(cover, y), "b4");
  const at = offsetOf(open, "b4");
  const place = open.cells.find((cell) => cell.id === "b4")!.paint.y - at;
  assert.ok(place >= -1 && place < open.frame.height);
  assert.equal(offsetOf(open, "gone"), 0);
  assert.equal(offsetOf(cover, "b13"), cover.height - cover.frame.height, "never past the end");
});

test("names and faces fit their cell in every arrangement", () => {
  for (const d of devices) for (const n of [1, 2, 3, 4, 5, 6, 9]) for (const part of planOf(box(d.id), n).areas) for (const cell of part.cells) {
    const art = cellArt(cell, cell.id === "b0");
    assert.ok(art.name >= 22 && art.name <= 112);
    assert.ok(art.size > 0 && art.left >= cell.safe.x - cell.paint.x - art.size * 0.05);
  }
});

test("weights share the room, and nobody gets less than the least", () => {
  const heights = share([276, 152, 128, 108, 94, 86], 678, 80);
  assert.equal(Math.round(heights.reduce((a, b) => a + b)), 678);
  assert.ok(heights.every((h) => h >= 80));
  assert.deepEqual(share([3, 1], 100, 80), [80, 80], "a room too small makes it scroll");
});

test("in large text the first band has room for the Menu button above its name", () => {
  const phone = devices.find((d) => d.h > d.w && d.w < 500 && d.hinge == null)!;
  const b = box(phone.id, undefined, true);
  for (let n = 2; n <= 5; n++) {
    const [first, second] = planOf(b, n, 2).areas[0]!.cells;
    assert.ok(first!.safe.height >= second!.safe.height + MENU - 0.5, n + " bots");
  }
});
