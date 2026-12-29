// Face's geometry (src/features/face/layout/geometry.ts) against every device study in the kit
// (tests/fixtures/face-devices.json is the kit's source/devices.json), and the rules of spec page 15.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { carry, chatPage, editingOnly, faceLayout, INSPECTOR, place, right, settle, tabletopTyping, worksBeside } from "../src/features/face/layout/geometry";
import type { WindowBox } from "../src/ui/duoLayout";
import { FACE_TARGET } from "../../desktop/src/shared/faceTokens";
import { sidebarLayout } from "../src/features/home/sidebarLayout";
import { type Insets, type NativeFoldState, type Rect, shapeOf } from "../src/ui/shape";

type Device = { id: string; family: string; w: number; h: number; layout: string; rail: "left" | "right" | "none"; hinge: [number, number, number, number] | null };
const devices: Device[] = JSON.parse(readFileSync(new URL("./fixtures/face-devices.json", import.meta.url), "utf8"));
const RAIL = 84;
const rect = ([x, y, width, height]: number[]): Rect => ({ x, y, width, height } as Rect);

export function windowOf(d: { w: number; h: number; rail?: string; hinge?: number[] | null }, more: Partial<Insets> = {}): WindowBox {
  const insets = { top: 0, bottom: 0, left: d.rail === "left" ? RAIL : 0, right: d.rail === "right" ? RAIL : 0, ...more };
  const native: NativeFoldState = { hinge: d.hinge ? "partial" : "open", fold: d.hinge ? rect(d.hinge) : null, window: { width: d.w, height: d.h } } as NativeFoldState;
  return { width: d.w, height: d.h, insets, shape: shapeOf({ width: d.w, height: d.h, insets, native }) };
}
const by = (id: string) => devices.find((d) => d.id === id)!;
const meets = (a: Rect, b: Rect) => a.x < right(b) && right(a) > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
const inside = (a: Rect, b: Rect) => a.x >= b.x && a.y >= b.y && right(a) <= right(b) + 0.01 && a.y + a.height <= b.y + b.height + 0.01;

for (const d of devices) test(`${d.id} (${d.family}, ${d.w} × ${d.h}): ${d.layout}`, () => {
  const box = windowOf(d);
  const layout = faceLayout(box, "document");
  assert.equal(layout.kind, d.layout);
  assert.equal(layout.usable.width, d.w - (d.rail === "none" ? 0 : RAIL), "the side inset is charged once");
  assert.ok(inside(layout.chat, layout.usable));
  if (layout.work) {
    assert.ok(inside(layout.work, layout.usable));
    assert.ok(!meets(layout.chat, layout.work));
  }
  if (d.hinge) {
    assert.ok(layout.work);
    for (const page of [layout.chat, layout.work]) assert.ok(!meets(page, rect(d.hinge)), "nothing crosses the fold");
  }
  // With no work open, only the fold divides the screen.
  const alone = faceLayout(box);
  assert.equal(alone.work !== null, !!d.hinge);
  if (!d.hinge) assert.deepEqual(alone.chat, alone.usable);
});

test("book: 465 and 381 with the rail on the right, 381 and 465 with it on the left, and reading order picks the chat's page", () => {
  const right84 = faceLayout(windowOf(by("book")));
  assert.deepEqual([right84.chat.width, right84.work!.width], [465, 381]);
  const left84 = faceLayout(windowOf({ ...by("book"), rail: "left" }));
  assert.deepEqual([left84.chat.x, left84.chat.width, left84.work!.width], [84, 381, 465]);
  const rtl = faceLayout(windowOf(by("book")), undefined, true);
  assert.equal(rtl.chat.x, 486, "right-to-left text starts on the right page wherever the rail is");
});

test("tabletop: 465 points on each side, with the conversation below", () => {
  const { chat, work } = faceLayout(windowOf(by("table")));
  assert.deepEqual([work!.y, work!.height, chat.y, chat.height], [0, 465, 486, 465]);
});

test("open landscape: a document takes over half, an inspector takes 326 points", () => {
  const box = windowOf(by("openl"));
  assert.equal(faceLayout(box, "document").chat.width, 437);
  const inspector = faceLayout(box, "inspector");
  assert.deepEqual([inspector.chat.width, inspector.work!.width], [867 - INSPECTOR, INSPECTOR]);
});

test("a fold counts only when it really divides the safe area", () => {
  const book = by("book"), table = by("table");
  const kind = (d: Device, hinge: number[]) => faceLayout(windowOf({ ...d, hinge }, {})).kind;
  assert.equal(kind(book, [465, 0, 21, 536]), "book", "80% of the height");
  assert.equal(kind(book, [465, 0, 21, 520]), "single");
  assert.equal(kind(book, [240, 0, 21, 669]), "book");
  assert.equal(kind(book, [239, 0, 21, 669]), "single", "240 points on each side");
  assert.equal(kind(table, [0, 180, 669, 21]), "table");
  assert.equal(kind(table, [0, 179, 669, 21]), "single", "180 points above and below");
  assert.equal(kind(table, [0, 465, 530, 21]), "single");
  for (const bad of [[NaN, 0, 21, 669], [465, 0, -21, 669], [465, 0, 21, Infinity]]) assert.equal(kind(book, bad), "single");
});

test("the split needs 720 usable points, 500 of height, landscape and work", () => {
  const at = (w: number, h: number) => faceLayout(windowOf({ w, h }), "document").work !== null;
  assert.equal(at(720, 500), true);
  assert.equal(at(719, 500), false);
  assert.equal(at(720, 499), false);
  assert.equal(at(834, 1194), false);
  assert.equal(worksBeside(windowOf({ w: 803, h: 600, rail: "right" })), false, "719 are left beside the rail");
  assert.equal(worksBeside(windowOf({ w: 804, h: 600, rail: "right" })), true);
});

test("a camera moves the page, and its margin is not charged again by the rail", () => {
  const box = windowOf(by("openl"));
  box.shape.occlusions = [{ x: 0, y: 0, width: 60, height: 60 }];
  const { usable } = faceLayout(box);
  assert.ok(!meets(usable, box.shape.occlusions[0]!));
  assert.equal(right(usable), 867);
});

test("a sample that mixes two postures keeps the last window it fits; a later one replaces it", () => {
  const open = windowOf(by("openl"));
  const late = { ...open, shape: shapeOf({ ...open, native: { hinge: "partial", fold: rect([0, 465, 669, 21]), window: { width: 669, height: 951 } } as NativeFoldState }) };
  assert.equal(late.shape.stale, true);
  assert.equal(late.shape.fold, null, "the other display's fold is not used");
  assert.equal(settle(open, late), open);
  const cover = windowOf(by("dp"));
  assert.equal(settle(open, cover), cover);
  assert.equal(settle(open, { ...cover, width: NaN }), open);
  assert.equal(settle(open, { ...cover, width: 0 }), open);
  // With no window it fits, a mixed sample stands as one safe page, and is not held on to.
  const mixed = { ...cover, shape: { ...cover.shape, stale: true } };
  assert.equal(settle(open, mixed), mixed);
  assert.equal(faceLayout(mixed).kind, "single");
  const moved = { ...mixed, insets: { ...mixed.insets, top: 20 } };
  assert.equal(settle(mixed, moved), moved);
});

test("every posture and back again gives the same answer, whichever way it is reached", () => {
  const path = ["dp", "openl", "book", "openl", "openp", "table", "openp", "dl", "dp"];
  let held = windowOf(by(path[0]!));
  for (const id of path) {
    held = settle(held, windowOf(by(id)));
    assert.deepEqual(faceLayout(held, "document"), faceLayout(windowOf(by(id)), "document"));
  }
});

test("a chat's color fills the window, or its own side of the fold out to the edges", () => {
  for (const d of devices) for (const rail of d.rail === "none" ? ["none"] : ["left", "right"]) for (const rtl of [false, true]) {
    const layout = faceLayout(windowOf({ ...d, rail }), undefined, rtl), page = chatPage({ width: d.w, height: d.h }, layout);
    assert.ok(inside(layout.chat, page));
    if (layout.fold) assert.ok(!meets(page, layout.fold) && !meets(page, layout.work!), d.id);
    else assert.deepEqual(page, { x: 0, y: 0, width: d.w, height: d.h });
  }
  assert.deepEqual(chatPage({ width: 951, height: 669 }, faceLayout(windowOf(by("book")))), { x: 0, y: 0, width: 465, height: 669 });
});

test("a shared face slides within a page and fades across a fold", () => {
  const { fold } = faceLayout(windowOf(by("book")));
  const a = { x: 40, y: 40, width: 60, height: 60 };
  assert.deepEqual(carry(a, { ...a, x: 240 }, fold), { x: -200, y: 0, fade: false });
  assert.deepEqual(carry(a, { ...a, x: 600 }, fold), { x: 0, y: 0, fade: true });
  assert.deepEqual(carry(a, { ...a, x: 600 }, null), { x: -560, y: 0, fade: false });
  const table = faceLayout(windowOf(by("table"))).fold;
  assert.equal(carry(a, { ...a, y: 600 }, table).fade, true);
});

test("rectangles stay where they are in right-to-left text", () => {
  assert.equal(place({ x: 486, y: 0, width: 381, height: 669 }, 951).left, 486);
  assert.equal(place({ x: 486, y: 0, width: 381, height: 669 }, 951, true).left, 84, "mirrored once by the layout, it lands at 486");
});

test("tabletop typing: the transcript goes above, and everything does when the box doesn't fit below", () => {
  const layout = faceLayout(windowOf(by("table")));
  assert.equal(tabletopTyping(layout, 951, 0, 80), null);
  assert.deepEqual(tabletopTyping(layout, 951, 320, 80), { transcript: 465, foot: 320 });
  const full = tabletopTyping(layout, 951, 420, 80)!;
  assert.deepEqual(full, { transcript: 385, foot: 486 });
  assert.equal(951 - full.foot, 465, "the box ends above the fold");
  assert.equal(tabletopTyping(faceLayout(windowOf(by("openp"))), 951, 320, 80), null);
});

test("a phone on its side gives the keyboard's leftover height to the message box", () => {
  assert.equal(editingOnly(faceLayout(windowOf(by("iosl"))), 220), true);
  assert.equal(editingOnly(faceLayout(windowOf(by("iosl"))), 0), false);
  assert.equal(editingOnly(faceLayout(windowOf(by("ios"))), 336), false);
});

test("the bot drawer and dock respect every safe rail and fold in both reading directions", () => {
  for (const device of devices) for (const rtl of [false, true]) {
    const box = windowOf(device);
    const { usable, chat, fold } = faceLayout(box, undefined, rtl);
    const { panel, dockable, push, width } = sidebarLayout(box, rtl);
    assert.ok(inside(panel, chat), device.id);
    if (fold) {
      assert.equal(dockable, false);
      assert.equal(push, 0);
      assert.ok(!meets(panel, fold));
    }
    if (dockable) {
      assert.ok(usable.width - width >= 360, device.id);
      assert.equal(push, 0);
    }
  }
});

test("the pushed chat keeps its entire menu control and both margins inside the safe area", () => {
  const screens = [
    ...devices.map(device => windowOf(device)),
    ...[320, 360, 375, 390, 393, 414, 430, 480].map(w => windowOf({ w, h: 852 })),
    windowOf({ w: 466, h: 678, rail: "left" }),
    windowOf({ w: 393, h: 852 }, { left: 12, right: 20 }),
  ];
  for (const box of screens) for (const rtl of [false, true]) for (const size of [FACE_TARGET.ios, FACE_TARGET.android]) {
    const { panel, push } = sidebarLayout(box, rtl, false, size);
    if (!push) continue;
    const { usable } = faceLayout(box, undefined, rtl);
    const available = rtl ? panel.x - usable.x : right(usable) - right(panel);
    assert.equal(available, usable.width - push);
    assert.ok(available >= size + 2 * 12 + 2, `${size}pt button has only ${available}pt on ${box.width}pt window`);
  }
});

test("Home peeks on the cover, can dock upright and starts beside the chat on wide screens", () => {
  const cover = sidebarLayout(windowOf({ w: 466, h: 678, rail: "right" }));
  assert.deepEqual([cover.dockable, cover.push], [false, 312]);
  const portrait = sidebarLayout(windowOf({ w: 669, h: 951 }));
  assert.deepEqual([portrait.dockable, portrait.initial, portrait.width], [true, false, 288]);
  for (const box of [windowOf({ w: 951, h: 669, rail: "right" }), windowOf({ w: 1366, h: 1024 })]) {
    assert.equal(sidebarLayout(box).initial, true);
    const work = sidebarLayout(box, false, true);
    assert.deepEqual([work.dockable, work.push], [false, 0], "the work page gets the second column");
  }
});
