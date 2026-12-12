export const thinkingStyles = [
  { id: "coast", name: "Coast" },
  { id: "current", name: "Current" },
  { id: "orbit", name: "Orbit" },
] as const;
export type ThinkingStyle = (typeof thinkingStyles)[number]["id"];
export const thinkingStyleOf = (value: unknown): ThinkingStyle => thinkingStyles.find(({ id }) => id === value)?.id ?? "coast";

// Artwork uses a 320 x 70 view box. Stretch the scenery, but keep the orbs round.
export const sky = {
  day: ["#55b9ed", "#fff1cf"], dusk: ["#f18e73", "#ffdf94"], night: ["#191856", "#aa85d4"],
  sea: ["#659eaa", "#155574"], deep: ["#404980", "#171e50"],
  current: ["#091132", "#212449"], orbit: ["#241a36", "#50253e"],
  ribbon: ["#4dcaf2", "#37eed6", "#779aff", "#c48bff", "#ffabca"],
};
export const far = "M0 20L23 24 51 35 73 34 108 40 126 39 149 44 168 44 224 27 242 29 269 21 292 25 320 12V45H0Z";
export const near = "M0 24L21 31 36 32 61 38 88 39 113 43 196 43 218 38 238 37 263 30 291 29 320 22V45H0Z";
export const cliffs = "M0 31L37 55 57 59 68 65 95 70H0ZM249 48L260 39 274 29 280 26 294 27 304 22 320 18V52L304 49 285 52Z";
export const shore = "M219 70L269 61 287 62 311 54 320 51V70Z";
export const tower = "M279 28L280.5 13H285L287 28Z";
export const lantern = "M278 14V12H279V7H278L283 3 288 7H287V12H288V14Z";
export const gulls = "M123 10q3 0 4 2q1 -2 4 -2M137 14q2 0 3 1.5q1 -1.5 3 -1.5M149 9q2 0 3 1q1 -1 3 -1";
export const clouds = "M17 15h40M35 17h15M162 24h26M178 22h39M203 12h51M219 14h21M233 10h33M294 14h15";
export const moon = "M4 -8A9 9 0 1 0 8 4A8 8 0 0 1 4 -8Z";
export const spark = "M0 -4Q0 0 3 0Q0 0 0 4Q0 0 -3 0Q0 0 0 -4";
export const burst = Array.from({ length: 10 }, (_, i) => {
  const angle = i * Math.PI / 5;
  return { x: Math.cos(angle), y: Math.sin(angle), size: i % 2 ? 0.65 : 1 };
});

// Fixed detail avoids a different sky on each frame or after a resize.
function texture(count: number, draw: (i: number, random: () => number) => string) {
  let seed = 472;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  return Array.from({ length: count }, (_, i) => draw(i, random)).join("");
}
export const stars = texture(83, (i, rnd) => {
  const x = Math.round(rnd() * 320), y = Math.round(rnd() * 70);
  return `M${x} ${y}` + (i % 9 ? "h.2" : "m-1 0h2m-1 -1.6v3.2");
});
export const trees = texture(33, (i, rnd) => {
  const left = i < 19, f = rnd();
  const x = Math.round(left ? 42 * f : 295 + 25 * f);
  const y = Math.round(left ? 34 + 26 * f : 28 - 7 * f);
  const h = Math.round(4 + rnd() * (left ? 20 * (1 - f) : 12));
  return `M${x} ${y - h}l2 ${h}h-4Z`;
});
export const ripples = texture(85, (_, rnd) => `M${Math.round(rnd() * 320)} ${44 + Math.round(26 * rnd())}h${1 + Math.round(rnd() * 10)}`);
export const reflection = texture(14, (i, rnd) => {
  const w = Math.round(4 + (i + 7) * rnd());
  return `M${Math.round((rnd() - 0.5) * 10 - w / 2)} ${44 + i * 1.8}h${w}`;
});

export const IDLE_MS = 1000 / 20;
export function sceneSpeed(style: ThinkingStyle, effort: number) {
  "worklet";
  if (style === "orbit") return 0.17 + effort * 0.62;
  return style === "current" ? 0.54 + effort * 0.68 : 1;
}

export function coastLight(effort: number) {
  "worklet";
  const night = Math.max(0, effort * 2 - 1);
  return { dusk: Math.min(1, 2 * effort), night, sunX: 70 + 32 * effort, sunY: 15 + 17 * effort + 22 * night, moonY: 46 - 27 * night };
}

export function beamPath(time: number) {
  "worklet";
  return `M281 9L187 ${2 + 8 * Math.sin(time)}v15L281 11Z`;
}

// A strand and its fine trailing lines form one ribbon. Advance phase by speed,
// rather than multiplying elapsed time by effort, so scrubbing never jumps in time.
export function ribbonPath(band: number, effort: number, phase: number, trail: number) {
  "worklet";
  let d = "";
  const amplitude = 5 + 14 * effort + trail * 7;
  for (let i = 0; i <= 40; i++) {
    const u = i / 40;
    const a = u * (6 + 3 * effort) + band * 2.25 + trail * 1.65 + (band === 1 ? phase : -phase);
    const y = 34 + 3 * band + amplitude * (Math.sin(a) * Math.cos(3.8 * u + band + phase * 0.32) + 0.28 * Math.sin(1.8 * a + trail));
    d += (i === 0 ? "M" : "L") + i * 8 + "," + Math.round(y * 10) / 10;
  }
  return d;
}

export function ribbons(effort: number, phase: number, trails: boolean) {
  "worklet";
  let d = "";
  const first = trails ? 1 : 0, last = trails ? 9 : 0;
  for (let band = 0; band < 3; band++) {
    for (let i = first; i <= last; i++) d += ribbonPath(band, effort, phase, i / 9);
  }
  return d;
}

export const planets = Array.from({ length: 8 }, (_, i) => ({
  radius: (i + 1) * 30, size: 2.2 + i % 4, color: ["#ffeac3", "#69cfff", "#ff9572"][i % 3],
}));
export function planetPosition(i: number, phase: number, effort: number) {
  "worklet";
  const angle = i * 2.27 + phase / (1 + i * 0.19) + effort * 0.6;
  const radius = (i + 1) * 30;
  return { cx: radius * Math.cos(angle), cy: radius * 0.25 * Math.sin(angle) };
}
