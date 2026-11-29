// Pure layout math for progressive edge frost (`Frost.tsx`). Separated from React Native views
// so the band curve, edge ordering, and veil stops can be verified directly in node:test.

export type FrostBand = {
  /** Reach from the screen edge, in points. */
  height: number;
  /** Incremental expo-blur intensity (1..100) for this unmasked UIVisualEffectView band. */
  intensity: number;
};

/**
 * Stepped intensities for overlapping sibling BlurViews, from outermost (weakest onset) to
 * innermost (deepest blur right at the screen edge). Each slice sits directly over the backdrop
 * with no layer.mask so iOS UIVisualEffectView genuinely blurs the live scroll view beneath it.
 * Small incremental steps keep every band transition optically invisible while compounding into a
 * smooth variable-radius Gaussian blur.
 */
const OUTER_INTENSITIES = [2, 3, 5] as const;
const INNER_INTENSITIES = [7, 10, 14, 18] as const;
const FALLBACK_FRACTIONS = [1, 0.85, 0.7, 0.56, 0.42, 0.28, 0.16] as const;
const ALL_INTENSITIES = [...OUTER_INTENSITIES, ...INNER_INTENSITIES] as const;

/**
 * Builds overlapping progressive blur bands anchored to the screen edge (`top: 0` or `bottom: 0`),
 * ordered outermost-first so each tighter band compounds smoothly on top of the gentler blur below.
 */
export function buildFrostBands(whole: number, end: number): FrostBand[] {
  if (!Number.isFinite(end) || end <= 0) return [];
  const safeEnd = Math.round(end);
  const safeWhole = Math.max(0, Math.min(safeEnd, Number.isFinite(whole) ? whole : 0));

  let rawHeights: number[];
  if (safeWhole <= 8 || safeEnd - safeWhole <= 6) {
    rawHeights = FALLBACK_FRACTIONS.map((fraction) => Math.round(safeEnd * fraction));
  } else {
    const feather = safeEnd - safeWhole;
    rawHeights = [
      safeEnd,
      Math.round(safeWhole + feather * 0.68),
      Math.round(safeWhole + feather * 0.35),
      Math.round(safeWhole),
      Math.round(safeWhole * 0.76),
      Math.round(safeWhole * 0.52),
      Math.round(safeWhole * 0.28),
    ];
  }

  const bands: FrostBand[] = [];
  let prevHeight = Infinity;
  for (let i = 0; i < rawHeights.length; i++) {
    const height = Math.max(1, Math.min(safeEnd, rawHeights[i]));
    if (height >= prevHeight) continue;
    prevHeight = height;
    bands.push({ height, intensity: ALL_INTENSITIES[i] });
  }
  return bands;
}

export type FrostVeilStop = {
  /** Normalized position from the screen edge (0) to the inner edge (1). */
  at: number;
  /** Alpha of the theme/backdrop base color at this stop. */
  alpha: number;
};

/**
 * Smooth eased canvas mist layered above the progressive blur (or used alone when live backdrop
 * blur is unavailable / Reduce Transparency is enabled). Keeps the status bar and floating chrome
 * legible without washing the progressive blur into an opaque white or dark slab.
 */
export function buildFrostVeil(edge: "top" | "bottom", dark: boolean, liveBlur: boolean): { locations: number[]; alphas: number[] } {
  const stops: FrostVeilStop[] = liveBlur
    ? [
        { at: 0, alpha: dark ? 0.52 : 0.54 },
        { at: 0.24, alpha: dark ? 0.34 : 0.36 },
        { at: 0.48, alpha: dark ? 0.18 : 0.19 },
        { at: 0.72, alpha: dark ? 0.07 : 0.07 },
        { at: 0.88, alpha: dark ? 0.02 : 0.02 },
        { at: 1, alpha: 0 },
      ]
    : [
        { at: 0, alpha: dark ? 0.94 : 0.94 },
        { at: 0.26, alpha: dark ? 0.82 : 0.82 },
        { at: 0.52, alpha: dark ? 0.6 : 0.6 },
        { at: 0.74, alpha: dark ? 0.32 : 0.32 },
        { at: 0.9, alpha: dark ? 0.1 : 0.1 },
        { at: 1, alpha: 0 },
      ];

  if (edge === "top") {
    return {
      locations: stops.map((stop) => stop.at),
      alphas: stops.map((stop) => stop.alpha),
    };
  }
  const reversed = [...stops].reverse();
  return {
    locations: reversed.map((stop) => Number((1 - stop.at).toFixed(4))),
    alphas: reversed.map((stop) => stop.alpha),
  };
}
