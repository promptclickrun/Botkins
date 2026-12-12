export const SLIDER = { height: 70, knob: 44, face: 38, pad: 6 } as const;
export const inset = SLIDER.pad + SLIDER.knob / 2;

export function sliderIndex(levels: readonly string[], value: string, usual?: string) {
  const at = levels.indexOf(value);
  return at < 0 ? Math.max(0, levels.indexOf(usual ?? "")) : at;
}

export function heatOf(index: number, count: number) {
  "worklet";
  return count <= 1 ? 0 : Math.max(0, Math.min(1, index / (count - 1)));
}

export function stopX(index: number, count: number, width: number) {
  "worklet";
  return count <= 1 ? width / 2 : inset + heatOf(index, count) * Math.max(0, width - 2 * inset);
}

export function scrub(x: number, width: number) {
  "worklet";
  return width <= 2 * inset ? 0 : Math.max(0, Math.min(1, (x - inset) / (width - 2 * inset)));
}

export function stopAt(x: number, count: number, width: number) {
  "worklet";
  return count <= 1 ? 0 : Math.round(scrub(x, width) * (count - 1));
}

export function isOff(level?: string) {
  const key = level?.toLowerCase();
  return key === "none" || key === "off";
}

export function moodAt(heat: number, off = false) {
  if (off) return "sleeping";
  return heat < 0.3 ? "idle" : heat < 0.75 ? "thinking" : "working";
}

const SHORT: Record<string, string> = { "": "Default", none: "Off", off: "Off", minimal: "Min", low: "Low", medium: "Med", high: "High", xhigh: "X-High", max: "Max", ultra: "Ultra" };
export function shortEffort(level: string): string {
  return SHORT[level.toLowerCase()] ?? level.charAt(0).toUpperCase() + level.slice(1);
}
