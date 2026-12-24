export function sliderIndex(levels: readonly string[], value: string, usual?: string) {
  const at = levels.indexOf(value);
  return at < 0 ? Math.max(0, levels.indexOf(usual ?? "")) : at;
}

export function heatOf(index: number, count: number) {
  "worklet";
  return count <= 1 ? 0 : Math.max(0, Math.min(1, index / (count - 1)));
}

export function isOff(level?: string) {
  const key = level?.toLowerCase();
  return key === "none" || key === "off";
}
