// Sizing, clamping, and persistence for the desktop side column (Main bots, Threads, Work, Spaces).
// Kept pure (no DOM/React imports at module top) so desktop/test/side-column-css.test.mjs tests it directly.

export const SIDE_COL_RAIL = 72;
export const SIDE_COL_MIN = 240;
export const SIDE_COL_MAX = 480;
/** Minimum width reserved for the main sheet beside the side column. */
export const SIDE_COL_MAIN_MIN = 360;

/** Responsive default side-column width when the person has not dragged a custom width. */
export function defaultSideColumnWidth(viewportWidth: number): number {
  if (viewportWidth <= 900) return 256;
  if (viewportWidth <= 1280) return 284;
  return 320;
}

/** Maximum safe side-column width for the current viewport so the main sheet stays readable. */
export function maxSideColumnWidth(viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return SIDE_COL_MAX;
  const available = viewportWidth - SIDE_COL_RAIL - SIDE_COL_MAIN_MIN;
  return Math.min(SIDE_COL_MAX, Math.max(SIDE_COL_MIN, Math.floor(available)));
}

/**
 * Clamps a saved or dragged side-column width to safe bounds for the current viewport.
 * When `requested` is null/undefined/invalid, falls back to the responsive default.
 */
export function clampSideColumnWidth(requested: number | null | undefined, viewportWidth: number): number {
  const max = maxSideColumnWidth(viewportWidth);
  const raw = typeof requested === "number" && Number.isFinite(requested) ? requested : defaultSideColumnWidth(viewportWidth);
  return Math.round(Math.max(SIDE_COL_MIN, Math.min(max, raw)));
}
