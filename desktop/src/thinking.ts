// Pure math for the thinking-level slider and fast-mode switch (shared pattern with mobile).
// No DOM/React imports so Node unit tests can import it directly.

import type { FastMode } from "./types";

export const SLIDER = {
  height: 54,
  knob: 44,
  face: 36,
  pad: 5,
  bubbles: 28,
} as const;

const SHORT: Record<string, string> = {
  "": "Default",
  none: "Off",
  off: "Off",
  minimal: "Min",
  low: "Low",
  medium: "Med",
  high: "High",
  xhigh: "X-High",
  max: "Max",
  ultra: "Ultra",
};

/** Short caption that fits under a slider stop. */
export function shortEffort(level: string): string {
  const key = level.toLowerCase();
  if (key in SHORT) return SHORT[key];
  return level.charAt(0).toUpperCase() + level.slice(1);
}

/** Whether a stop means "don't think at all" (shows the sleeping face). */
export function isOff(level: string): boolean {
  const key = level.toLowerCase();
  return key === "none" || key === "off";
}

/** Center x of stop `index` along a track of `width` px. */
export function stopX(index: number, count: number, width: number, pad: number = SLIDER.pad, knob: number = SLIDER.knob): number {
  const left = pad + knob / 2;
  const span = Math.max(0, width - pad * 2 - knob);
  if (count <= 1) return left + span / 2;
  const clamped = Math.max(0, Math.min(count - 1, index));
  return left + (clamped / (count - 1)) * span;
}

/** Nearest stop index for a pointer x along a track of `width` px. */
export function stopAt(x: number, count: number, width: number, pad: number = SLIDER.pad, knob: number = SLIDER.knob): number {
  if (count <= 1) return 0;
  const left = pad + knob / 2;
  const span = Math.max(1, width - pad * 2 - knob);
  const ratio = (x - left) / span;
  return Math.max(0, Math.min(count - 1, Math.round(ratio * (count - 1))));
}

/** 0..1 intensity along the stops; 0 when there is only one stop. */
export function heatOf(index: number, count: number): number {
  if (count <= 1) return 0;
  return Math.max(0, Math.min(1, index / (count - 1)));
}

/** Effective heat for visuals: when stop 0 is "Default" and the model knows its default effort, reflect it subtly; otherwise follow stop position. */
export function visualHeat(stops: readonly string[], index: number, defaultEffort?: string): { heat: number; off: boolean } {
  const current = stops[index] ?? "";
  if (current === "") {
    if (defaultEffort) {
      const di = stops.indexOf(defaultEffort);
      if (di >= 0) return { heat: heatOf(di, stops.length), off: isOff(defaultEffort) };
    }
    return { heat: 0.25, off: false };
  }
  return { heat: heatOf(index, stops.length), off: isOff(current) };
}

/** Botkin face mood on the slider knob: sleeping at off, calmly awake at low, thinking in the middle, working hard at top. */
export function moodAt(heat: number, off = false): "sleeping" | "idle" | "thinking" | "working" {
  if (off) return "sleeping";
  if (heat < 0.3) return "idle";
  if (heat < 0.75) return "thinking";
  return "working";
}

export type Bubble = {
  /** Normalized position along the filled track behind the knob (0..1). */
  u: number;
  /** Vertical center in the track (0..1). */
  y: number;
  /** Diameter in px. */
  size: number;
  /** Heat threshold at which this bubble starts appearing. */
  at: number;
  /** Horizontal drift phase in radians. */
  phase: number;
  /** Vertical drift phase in radians. */
  phaseY: number;
  /** Base opacity when fully visible. */
  alpha: number;
};

/** Deterministic cloud of thought bubbles inside the slider fill. */
export function bubbles(count: number = SLIDER.bubbles): Bubble[] {
  const out: Bubble[] = [];
  for (let i = 0; i < count; i++) {
    const h = (n: number) => {
      const s = Math.sin((i + 1) * 127.1 + n * 311.7) * 43758.5453;
      return s - Math.floor(s);
    };
    const big = i % 5 === 0;
    const size = big ? 7 + h(1) * 4 : 3.2 + h(1) * 3.6;
    const u = 0.04 + h(2) * 0.9;
    const y = 0.18 + h(3) * 0.64;
    const at = (i / count) * 0.85;
    out.push({
      u,
      y,
      size,
      at,
      phase: h(4) * Math.PI * 2,
      phaseY: h(5) * Math.PI * 2,
      alpha: big ? 0.42 : 0.24 + h(6) * 0.24,
    });
  }
  return out;
}

/** Smooth 0..1 visibility of one bubble at a given heat. */
export function bubbleShows(heat: number, bubble: Bubble): number {
  if (heat <= 0.02) return 0;
  return Math.max(0, Math.min(1, (heat - bubble.at) / 0.22));
}

/** Whether fast mode can be toggled (either supported on this model, or currently on so it can be turned off). */
export function fastCanChange(supportsFast: boolean, effectiveFast: FastMode): boolean {
  return supportsFast || effectiveFast !== "off";
}

/** Next fast-mode edit for one tap: toggles between `preferred` ("fast" or "ultrafast") and "off", collapsing back to null (inherit) when it matches inherited on non-global scopes. */
export function fastFlip(
  effectiveFast: FastMode,
  inherited: FastMode | undefined,
  scope: "global" | "bot" | "chat" | "routines",
  preferred: FastMode = "fast",
): FastMode | null {
  const target: FastMode = effectiveFast === "off" ? preferred : "off";
  if (scope !== "global") {
    const base = inherited ?? "off";
    if (target === base) return null;
  }
  return target;
}
