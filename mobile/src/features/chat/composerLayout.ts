// Adapted from T3 Code (MIT): apps/mobile/src/components/ComposerSurface.tsx and
// apps/mobile/src/features/threads/compactEditorInsets.ts.
//
// The composer's two shapes, as plain numbers (no React Native imports, so tests/composer-layout.test.ts
// runs it). Compact: one row of Attach, the field and the controls. Expanded: the text on top and the
// controls in a row under it. The field is measured at the expanded width, so the choice depends on
// the text alone and can't flip back and forth as the field changes width.

/** How long compact ↔ expanded takes, on the UI thread. */
export const COMPOSER_TRANSITION_MS = 220;
/** The field's padding above and below its text. */
export const EDITOR_INSET = 6;
/** The field's side inset once expanded. */
export const EXPANDED_EDITOR_INSET = 14;
/** Room under the expanded field for the controls' row. */
export const EXPANDED_EDITOR_BOTTOM = 52;
/** The field's height on one line, at least. */
const INLINE_EDITOR_HEIGHT = 36;
/** The compact field sits this far inside its slot on each side. */
const COMPACT_SLOT_INSET = 4;
/** Up to this many lines, then the field scrolls inside. */
export const MAX_LINES = 4;
/** The row every control sits in, and the least any touch target gets. */
export const ROW = 44;

export type Measure = {
  /** The text as typed. */
  text: string;
  /** Lines it takes at the expanded width. */
  lines: number;
  /** Its widest line at that width. */
  widest: number;
  /** The text's room in the compact slot (0 until it has been laid out). */
  compactWidth: number;
};

/** Expanded once the text wraps, or once one line is wider than the compact slot. */
export function composerExpanded({ text, lines, widest, compactWidth }: Measure): boolean {
  return text.length > 0 && (lines > 1 || (compactWidth > 0 && widest > compactWidth));
}

/** The field's and the row's heights for a line height and the text's own height. */
export function editorGeometry({ lineHeight, contentHeight }: { lineHeight: number; contentHeight: number }) {
  const minimum = Math.max(INLINE_EDITOR_HEIGHT, Math.ceil(lineHeight) + 2 * EDITOR_INSET);
  const height = Math.max(minimum, Math.min(lineHeight * MAX_LINES + 2 * EDITOR_INSET, contentHeight + 2 * EDITOR_INSET));
  const compactRowHeight = Math.max(ROW, minimum);
  return {
    minimum,
    height,
    compactRowHeight,
    /** The compact field's top, centring its line in the row. */
    compactTop: (compactRowHeight - minimum) / 2,
    expandedRowHeight: height + EXPANDED_EDITOR_BOTTOM,
    /** Past four lines the field scrolls inside. */
    scrolls: contentHeight >= lineHeight * MAX_LINES,
  };
}

/**
 * Where the compact field floats: just inside its slot, between what leads the row (Attach) and
 * what trails it (thumbnails, the model, Send). Leading and trailing, not left and right: React
 * Native swaps `left` and `right` in a right-to-left layout, and the row's order flips with them.
 */
export function compactInsets({ leading, trailing }: { leading: number; trailing: number }) {
  "worklet";
  return { left: leading + COMPACT_SLOT_INSET, right: trailing + COMPACT_SLOT_INSET };
}

/** The pill and its controls: regular, or large beside an iPad's wider layout or with Large controls. */
export function composerChrome(large: boolean) {
  return large
    ? { large, radius: 31, paddingVertical: 9, slot: 62, circle: 44, icon: 20, plusIcon: 26, modelIcon: 20, chevron: 12 }
    : { large, radius: 27, paddingVertical: 2, slot: ROW, circle: 30, icon: 16, plusIcon: 20, modelIcon: 16, chevron: 10 };
}

/**
 * Send/Stop/Voice touch geometry: a stationary native touchable a little larger than its slot,
 * overhanging into the pill's edge with negative margins, so the slot (and the row) keep their size
 * while an off-centre tap at the pill's rounded end still lands. The padding puts the content box
 * back on the slot, so the circle stays centred in it.
 */
export function sendHitBox(slot: number) {
  return { width: slot + 6, height: ROW + 4, marginVertical: -2, marginLeft: -2, marginRight: -4, paddingLeft: 2, paddingRight: 4 } as const;
}
