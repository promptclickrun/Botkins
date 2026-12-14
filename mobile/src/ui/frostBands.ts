// Pure layout math for edge frost (`Frost.tsx`). Separated from React Native views so the blur
// count, band height, and veil stops can be verified directly in node:test.

import type { BackdropId } from "./backdrops";

/**
 * expo-blur intensity of the one systemUltraThinMaterial BlurView per edge. A chat used to stack
 * four live UIVisualEffectViews per edge (eight per screen) over a list that changes while text
 * streams; one per edge keeps the frost and cuts the GPU cost of re-blurring the list.
 */
export const FROST_INTENSITY = 20;

/** How far toward `end` the blur reaches past `whole`. The veil above feathers the rest. */
const BLUR_REACH = 0.6;

/**
 * How many live blur views `Frost` mounts per edge. The Clean backdrop is a solid surface, so a
 * canvas veil looks the same there and costs nothing. Off iOS, or with Reduce Transparency on,
 * there is no live blur at all.
 */
export function frostBlurCount(opts: { ios: boolean; reduceTransparency: boolean; backdrop: BackdropId; veilOnly?: boolean }): 0 | 1 {
  return opts.ios && !opts.veilOnly && !opts.reduceTransparency && opts.backdrop !== "clean" ? 1 : 0;
}

/**
 * Height of the single blur band given `(whole, end)`. Runs as a Reanimated worklet on the UI
 * thread so chrome transitions (carousel <-> pill, composer <-> status capsule) resize it smoothly.
 */
export function frostBlurHeight(whole: number, end: number): number {
  "worklet";
  if (!Number.isFinite(end) || end <= 0) return 0;
  const clampedWhole = Math.max(0, Math.min(end, Number.isFinite(whole) ? whole : 0));
  // Keep a usable band even when `whole` is tiny, without a branch flip while animating.
  const effectiveWhole = Math.max(end * 0.42, Math.min(end * 0.9, clampedWhole));
  return effectiveWhole + (end - effectiveWhole) * BLUR_REACH;
}

export type FrostVeilStop = {
  /** Normalized position from the screen edge (0) to the inner edge (1). */
  at: number;
  /** Alpha of the theme/backdrop base color at this stop. */
  alpha: number;
};

/**
 * Smooth eased canvas mist layered above the blur (or used alone on the Clean backdrop, when live
 * blur is unavailable, or when Reduce Transparency is enabled). Keeps the status bar and floating chrome
 * legible without washing the blur into an opaque white or dark slab.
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
