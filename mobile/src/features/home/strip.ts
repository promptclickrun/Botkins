// Where a chat's header starts and its bottom frost ends, as numbers. No React Native imports, so
// tests/home-bot.test.ts runs them.

/**
 * The gap between the safe area's top and the header, kept as small as is safe (Guardrail 3, more chat
 * on screen). The safe area already clears the Dynamic Island (59 pt) and the notch (47 to 50 pt);
 * a status bar with nothing in it (Android, 24 to 48 pt; an iPhone on its side, 0) needs 2 pt so the
 * header never touches the clock. A window with no top inset at all (a page in a sheet, iPad
 * Split View) keeps 4 pt so the header is not flush with the edge.
 */
export function rowTopGap(top: number): number {
  return top <= 0 ? 4 : 2;
}

/** Where the header begins: the safe area's top, and the gap. */
export const rowTop = (top: number) => top + rowTopGap(top);

export type FrostSpan = {
  /** Strong blur reaches from the screen's edge to this many points in. */
  whole: number;
  /** Progressive blur fades out completely by this many points in from the screen's edge. */
  end: number;
};

/**
 * The frost under the floating bottom chrome (composer + optional quiet status line), `chrome`
 * points tall: strong blur behind the chrome and a tight feather that finishes just past its top
 * edge so scroll-to-latest and readable chat lines above remain sharp.
 */
export function frostUnder(chrome: number): FrostSpan {
  if (chrome <= 0) return { whole: 0, end: 0 };
  return { whole: Math.max(0, chrome - 22), end: chrome + 4 };
}
