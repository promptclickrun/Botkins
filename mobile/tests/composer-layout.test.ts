// The composer's compact one-row and expanded two-row shapes (composerLayout.ts, adapted from
// T3 Code's useCompactComposerEditor), and the send button's touch geometry.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  COMPOSER_TRANSITION_MS,
  composerChrome,
  composerExpanded,
  compactInsets,
  editorGeometry,
  EXPANDED_EDITOR_INSET,
  sendHitBox,
} from "../src/features/chat/composerLayout";

test("an empty field is always compact, whatever was measured", () => {
  assert.equal(composerExpanded({ text: "", lines: 3, widest: 900, compactWidth: 120 }), false);
});

test("one short line stays compact; a second line or a line wider than the compact slot expands", () => {
  assert.equal(composerExpanded({ text: "Hi", lines: 1, widest: 20, compactWidth: 120 }), false);
  assert.equal(composerExpanded({ text: "Hi\nthere", lines: 2, widest: 40, compactWidth: 120 }), true);
  // Measured at the expanded width it is one line, but it would wrap in the compact slot.
  assert.equal(composerExpanded({ text: "A longer single line", lines: 1, widest: 160, compactWidth: 120 }), true);
  // Before the compact slot is known, width alone never expands it.
  assert.equal(composerExpanded({ text: "A longer single line", lines: 1, widest: 160, compactWidth: 0 }), false);
});

test("the decision depends only on the text measured at the expanded width, so it can't flip back and forth", () => {
  const measured = { text: "Exactly the slot", lines: 1, widest: 120, compactWidth: 120 };
  assert.equal(composerExpanded(measured), false, "a line that just fits stays compact");
  assert.equal(composerExpanded({ ...measured, widest: 121 }), true);
});

test("editor geometry: a 36pt single line inside a 44pt row, growing to four lines, then 52pt for the controls", () => {
  const one = editorGeometry({ lineHeight: 24, contentHeight: 24 });
  assert.equal(one.minimum, 36);
  assert.equal(one.height, 36);
  assert.equal(one.compactRowHeight, 44);
  assert.equal(one.compactTop, 4, "the single line sits centred in the 44pt row");
  assert.equal(one.expandedRowHeight, 36 + 52);

  const three = editorGeometry({ lineHeight: 24, contentHeight: 72 });
  assert.equal(three.height, 72 + 12);
  const ten = editorGeometry({ lineHeight: 24, contentHeight: 240 });
  assert.equal(ten.height, 24 * 4 + 12, "past four lines the field scrolls inside");
  assert.equal(ten.scrolls, true);
  assert.equal(three.scrolls, false);

  // Large text: the line itself sets the minimum.
  const large = editorGeometry({ lineHeight: 31, contentHeight: 31 });
  assert.equal(large.minimum, 43);
  assert.equal(large.compactRowHeight, 44);
});

test("compact insets keep the floating editor over its slot, and the expanded inset is 14", () => {
  assert.deepEqual(compactInsets({ leading: 44, trailing: 94 }), { left: 48, right: 98 });
  assert.equal(EXPANDED_EDITOR_INSET, 14);
  assert.equal(COMPOSER_TRANSITION_MS, 220);
});

test("chrome: a 27pt pill with 2pt padding, or 31pt and 9pt with large controls", () => {
  assert.deepEqual(composerChrome(false), { large: false, radius: 27, paddingVertical: 2, slot: 44, circle: 30, icon: 16, plusIcon: 20, modelIcon: 16, chevron: 10 });
  assert.deepEqual(composerChrome(true), { large: true, radius: 31, paddingVertical: 9, slot: 62, circle: 44, icon: 20, plusIcon: 26, modelIcon: 20, chevron: 12 });
});

test("the send hit box is at least 44pt, overhangs the slot without moving it, and keeps the circle centred", () => {
  for (const slot of [44, 62]) {
    const box = sendHitBox(slot);
    assert.ok(box.width >= 44 && box.height >= 44);
    assert.equal(box.width + box.marginLeft + box.marginRight, slot, "net footprint is the slot");
    assert.equal(box.height + 2 * box.marginVertical, 44);
    // The content box (inside the padding) lines up with the slot, so the circle stays centred in it.
    assert.equal(box.width - box.paddingLeft - box.paddingRight, slot);
    assert.equal(box.marginLeft, -box.paddingLeft);
    assert.equal(box.marginRight, -box.paddingRight);
  }
});
