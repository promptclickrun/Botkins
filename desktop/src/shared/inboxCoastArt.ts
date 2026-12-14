import type { CoastFrame } from "./inboxSky";

// One set of drawings for SVG and react-native-svg. Draw at a constant height so
// the lantern, birds and sun keep their proportions as the panorama gets wider.
const H = 240;
export const COAST_TICK = 1000 / 24;
export const COAST_FADE = 900;
export type CoastProps = { frame: CoastFrame; active: boolean };
// A parent can deliver a fresh object on every Inbox update. Keep the mounted
// drawing (including its motion phase) until a value actually changes.
export function sameCoast(a: CoastProps, b: CoastProps) {
  return a.active === b.active && (a.frame === b.frame || JSON.stringify(a.frame) === JSON.stringify(b.frame));
}
type Stop = [offset: number, color: string, opacity?: number];
type Paint = string | { axis: "x" | "y" | "radial"; stops: Stop[] };
type Path = { d: string; paint: Paint; opacity: number; stroke?: number };
type Motion = { kind: "slide" | "snow" | "swell" | "gust"; seconds: number; dx: number; dy: number; pulse?: number; sway?: number };
export type CoastLayer = {
  name: string; paths: Path[]; viewBox: string; left: number; top: number; width: number; height: number; motion?: Motion;
};

// Only this small transform runs on a tick. Slides tile across the wrap point;
// the gust fades out before returning. No particles need their own view or clock.
export function coastPose(motion: Motion, time: number) {
  "worklet";
  // The still frame for Reduce Motion should also show the wind.
  const phase = (time / motion.seconds + (motion.kind === 'gust' ? 0.5 : 0)) % 1;
  const wave = Math.sin(phase * 2 * Math.PI);
  const progress = motion.kind === "swell" ? wave : phase - 0.5;
  const opacity = motion.kind === "gust" ? Math.sin(phase * Math.PI) ** 2 : 1 - (motion.pulse ?? 0) * (1 - wave) / 2;
  return { x: motion.dx * progress + (motion.sway ?? 0) * wave, y: motion.dy * progress, opacity };
}

const round = (n: number) => Math.round(n * 10) / 10;
const point = (x: number, y: number) => `${round(x)} ${round(y)}`;
const rect = (x: number, y: number, w: number, h: number) => `M${point(x, y)}h${round(w)}v${round(h)}h${round(-w)}Z`;
const oval = (x: number, y: number, rx: number, ry = rx) =>
  `M${point(x - rx, y)}a${point(rx, ry)} 0 1 0 ${round(2 * rx)} 0a${point(rx, ry)} 0 1 0 ${round(-2 * rx)} 0Z`;
const ink = (d: string, paint: Paint, opacity = 1, stroke?: number): Path => ({ d, paint, opacity, stroke });
const down = (...stops: Stop[]): Paint => ({ axis: "y", stops });
const glow = (color: string): Paint => ({ axis: "radial", stops: [[0, color], [0.45, color, 0.38], [1, color, 0]] });
const clamp = (n: number) => Math.min(1, Math.max(0, n));

// Compress the orbit on narrow headers so it clears the greeting and the tower.
function orbit(f: CoastFrame, w: number, h: number) {
  const wide = clamp((w / h - 1.8) / 2.6);
  const horizon = h * (194 - wide * 14) / H;
  const x = w * ((0.65 - wide * 0.06) + (0.08 + wide * 0.075) * clamp((f.sunX - 0.55) / 0.32));
  const my = horizon * (0.86 - (0.44 + wide * 0.15) * clamp((f.sunY - 1) / 0.32));
  return { wide, horizon, x, sy: f.sunY * horizon, my };
}

export type Shift = { x: number; y: number };
// Keep both pictures' light aligned during a crossfade, even on zone changes.
export function lightTravel(frame: CoastFrame, other: CoastFrame | undefined, w: number, h: number): Record<string, Shift> | undefined {
  if (!other || !w || !h || (frame.sunX === other.sunX && frame.sunY === other.sunY)) return;
  const a = orbit(frame, w, h), b = orbit(other, w, h), x = b.x - a.x;
  if ((frame.daylight < 0.5) !== (other.daylight < 0.5)) return;
  return { sun: { x, y: b.sy - a.sy }, moon: { x, y: b.my - a.my }, glint: { x, y: 0 }, shimmer: { x, y: 0 } };
}

function mix(a: string, b: string, t: number) {
  return "#" + [1, 3, 5].map(i => {
    const channel = (s: string) => parseInt(s.slice(i, i + 2), 16);
    return Math.round(channel(a) * (1 - t) + channel(b) * t).toString(16).padStart(2, "0");
  }).join("");
}

// Independent seeds keep the shore fixed when a weather layer comes or goes.
function random(seed: number) {
  return () => (seed = (seed * 16807) % 2147483647) / 2147483647;
}

function pine(x: number, y: number, h: number, rnd: () => number) {
  const tiers = h > 10 ? 7 : 3;
  let d = `M${point(x, y - h)}`;
  for (let side = -1; side <= 1; side += 2) {
    for (let i = 0; i < tiers; i++) {
      const level = (side < 0 ? i + 1 : tiers - i) / tiers;
      const tip = point(x - side * h * (0.04 + level * 0.13) * (0.65 + rnd() * 0.6), y - h * (0.78 - 0.76 * level));
      const fork = point(x - side * h * 0.045 * level, y - h * (0.94 - 0.76 * level));
      d += side < 0 ? `L${fork} ${tip}` : `L${tip} ${fork}`;
    }
    if (side < 0) d += `L${point(x, y + 1)}`;
  }
  return d + "Z";
}

function ridges(f: CoastFrame, w: number, horizon: number, wide: number) {
  const rnd = random(2391);
  const steps = Math.min(680, Math.ceil(w / 1.6));
  const haze = mix(f.sky[2], f.sky[1], 0.34);
  return [0.27, 0.5, 0.76, 1].map((depth, i) => {
    let d = `M0 ${horizon + 1}`, forest = "", crag = 0;
    for (let j = 0; j <= steps; j++) {
      const x = w * j / steps;
      const valley = x / w - (0.7 - 0.035 * wide);
      const u = valley * w / H;
      const slope = 0.83 + 0.25 * Math.sin(5 * u + 2 * i) + 0.16 * Math.cos(12 * u + 4 * i) + 0.06 * Math.sin(37 * u + i);
      crag = crag * 0.86 + (rnd() - 0.5) * 1.4;
      const rise = clamp(Math.abs(valley) * (3 + 1.4 * wide)) * (0.65 + 0.35 * clamp(x / (0.53 * w)));
      const y = horizon - 4 - (47 + wide * 12 - 10 * i) * rise * slope + crag;
      d += `L${point(x, y)}`;
      if (i === 3 && rnd() < 0.53) forest += pine(x, y + 1, 2 + 10 * rnd() ** 2, rnd);
    }
    const color = mix(haze, f.ridge, depth);
    return ink(`${d}V${horizon + 1}Z${forest}`, down([0, color], [1, mix(color, i === 3 ? f.shore : haze, i === 3 ? 0.42 : 0.18)]));
  });
}

function headland(f: CoastFrame, w: number, horizon: number, wide: number): Path[] {
  const rnd = random(739);
  const x = w * (0.879 - 0.026 * wide), h = Math.min(w * 0.135, 47 + 35 * wide), y = horizon - h * 0.39;
  const p = (u: number, v: number) => point(x + u * h, y + v * h);
  const start = Math.max(-1.7, (0.742 * w - x) / h), end = (w - x) / h;
  // On ultrawide headers the hill extends farther past the lighthouse. Keep
  // the crest below the top of the shore layer by at least one full pine.
  const slope = Math.min(0.18, 0.8 / end);
  let cliff = `M${point(x + (start - 0.38) * h, H + 2)}L${p(start - 0.15, 0.98)} ${p(start - 0.12, 0.9)}`;
  let fringe = "", trees = "", shade = "";
  for (let i = 0; i <= 170; i++) {
    const u = start + (end - start) * i / 170;
    const v = (u < 0 ? 0.85 * (u / start) ** 1.6 : -u * slope) + 0.04 * Math.sin(5 * u) + 0.014 * Math.sin(16 * u) + rnd() * 0.04;
    cliff += `L${p(u, v)}`;
    fringe += `M${p(u, v)}v${round(h * rnd() * 0.07)}`;
    if ((u < -0.32 || u > 0.53) && rnd() < 0.53) {
      const tree = pine(x + u * h, y + v * h + 2, h * (0.09 + rnd() ** 2 * 0.5) * (u < 0 ? 0.45 : 1), rnd);
      if (i % 3) trees += tree;
      else shade += tree;
    }
  }
  const rock = f.shore, night = 1 - f.daylight;
  const wall = mix("#fff1d3", "#9ca5c4", Math.max(night, f.storm * 0.7)), roof = mix("#b54c32", "#743f50", night);
  const lamp = mix("#ffe29b", "#fff2ab", night);
  return [
    ink(shade, mix(rock, f.ridge, 0.63)),
    ink(`${cliff}V${H + 2}Z`, down([0, mix(rock, f.ridge, 0.4)], [1, rock])),
    ink(fringe, mix(rock, "#b5ae63", f.daylight * 0.48), 0.85, 1.4),
    ink(trees, rock),
    ink(`M${p(-0.14, 0.02)}L${p(-0.085, -0.7)} ${p(0.085, -0.7)} ${p(0.15, 0.02)}Z`, wall),
    ink(`M${p(0.03, -0.7)}L${p(0.085, -0.7)} ${p(0.15, 0.02)} ${p(0.045, 0.02)}Z`, mix(wall, roof, 0.48)),
    ink(rect(x - h * 0.12, y - h * 0.77, h * 0.24, h * 0.1) + rect(x - h * 0.087, y - h * 0.95, h * 0.174, h * 0.19)
      + rect(x - 0.5, y - h * 1.12, 1, h * 0.12) + [-0.58, -0.35, -0.13].map(v => rect(x - h * 0.035, y + h * v, h * 0.06, h * (v === -0.13 ? 0.15 : 0.09))).join(""), rock),
    ink(rect(x - h * 0.067, y - h * 0.91, h * 0.134, h * 0.13), lamp),
    ink(rect(x + 0.15 * h, y - h * 0.22, 0.29 * h, 0.21 * h), wall),
    ink(`M${p(-0.16, -0.94)}L${p(0, -1.065)} ${p(0.16, -0.94)}ZM${p(0.08, -0.21)}L${p(0.17, -0.33)} ${p(0.37, -0.33)} ${p(0.49, -0.21)}Z`, roof),
    ...(f.snow ? [ink(`M${p(-0.16, -0.94)}L${p(0, -1.065)} ${p(0.16, -0.94)}M${p(0.08, -0.21)}L${p(0.17, -0.33)} ${p(0.37, -0.33)} ${p(0.49, -0.21)}`, '#f1f7ff', 0.9, 1 + 2 * f.snow),
      ink(fringe, '#e5eef9', 0.4 + 0.5 * f.snow, 2)] : []),
    ink([0.21, 0.33].map(u => rect(x + h * u, y - h * 0.16, h * 0.056, h * 0.09)).join(""), mix(rock, lamp, night)),
    ink(`M${p(-0.06, -0.9)}L${p(-2.8, -1.23)} ${p(-2.8, -0.53)} ${p(-0.06, -0.78)}Z`,
      { axis: "x", stops: [[0, lamp, 0], [1, lamp, 0.08 + night * 0.42]] }),
    ink(oval(x, y - h * 0.85, h * 0.31), glow(lamp), 0.26 + night * 0.6),
  ];
}

export function coastArt(f: CoastFrame, width: number, height: number): CoastLayer[] {
  if (width <= 0 || height <= 0) return [];
  const scale = height / H, w = width / scale;
  const { wide, horizon, x, sy, my } = orbit(f, w, H), water = H - horizon;
  const layers: CoastLayer[] = [];
  // Crop each backing surface to the strip it actually moves through.
  function layer(name: string, top: number, bottom: number, paths: Path[], motion?: Motion, left = 0, right = w) {
    const sway = motion?.sway ?? 0;
    const padX = motion ? Math.abs(motion.dx) * (motion.kind === "swell" ? 1 : 0.5) + sway + 1 : 0;
    left -= padX;
    right += padX;
    layers.push({ name, paths, viewBox: `${left} ${top} ${right - left} ${bottom - top}`, left: left * scale, top: top * scale,
      width: (right - left) * scale, height: (bottom - top) * scale,
      motion: motion && { ...motion, dx: motion.dx * scale, dy: motion.dy * scale, sway: sway * scale } });
  }
  const angle = f.direction * Math.PI / 180, cross = -Math.sin(angle);
  const gale = f.wind >= 0.55, hurricane = f.hazard === 'hurricane';
  // Give a head-on gale a visible sweep even when its east-west component is zero.
  const wind = (gale && Math.abs(cross) < 0.5 ? (cross < 0 ? -0.5 : 0.5) : cross) * f.wind;
  const night = 1 - f.daylight, light = f.light, sky = f.sky;
  const count = Math.min(310, Math.ceil(w / 3));
  const texture = (seed: number, n: number, draw: (rnd: () => number, i: number) => string) => {
    const rnd = random(seed);
    return Array.from({ length: n }, (_, i) => draw(rnd, i)).join("");
  };
  const backdrop = [ink(rect(0, 0, w, H), down([0, sky[0]], [0.43, sky[1]], [horizon / H, sky[2]]))];
  if (f.stars) backdrop.push(ink(texture(162, count, rnd => `M${point(rnd() * w, rnd() * horizon * 0.86)}h${round(rnd())}`), "#fffbe4", f.stars * 0.81, 1));
  layer("sky", 0, H, backdrop);

  const r = Math.min(17 + 11 * wide, w * 0.052);
  const sun = clamp((horizon + r - sy) / r), moon = clamp((night - 0.45) / 0.55);
  const transmission = (1 - f.cloud * 0.78) * (1 - f.fog * 0.75) * (1 - f.storm * 0.8);
  if (sun) layer("sun", sy - 201, sy + 201, [
    ink(oval(x, sy, 200), glow(light), sun * transmission * 0.73), ink(oval(x, sy, r), light, sun * transmission),
  ], undefined, x - 201, x + 201);
  if (moon) {
    layer("moon", my - 101, my + 101, [ink(oval(x, my, 100), glow(light), moon * transmission * 0.33),
      ink(`M${point(x + r * 0.26, my - r * 0.96)}a${point(r, r)} 0 1 0 ${point(0.7 * r, r * 1.22)}a${point(r * 0.88, r * 0.88)} 0 0 1 ${point(-0.7 * r, -1.22 * r)}Z`, light, moon * transmission),
    ], undefined, x - 101, x + 101);
  }

  // Two bands of wind-sheared cloud. Repeat the same billows exactly one
  // travel distance apart so their edges agree when the animation wraps.
  const drift = Math.abs(wind) < 0.03 ? 0.07 : wind;
  const mist = mix(light, "#e5effa", 0.45);
  for (const high of [true, false]) {
    const period = w, y = high ? 18 : 58;
    const d = texture(high ? 263 : 598, (high ? 8 : 6) + Math.round(wide * 6), rnd => {
      const cx = period * rnd(), cy = y + 61 * rnd(), span = Math.min(period * 0.26, 136) * (0.36 + rnd());
      let bank = "";
      for (let i = 0; i < 8; i++) {
        const offset = rnd() - 0.5, px = cx + offset * span, rx = span * (0.09 + 0.39 * rnd());
        const ry = 0.6 + rnd() * (1.4 + 16 * f.cloud * (1 - Math.abs(offset) * 1.7));
        const py = cy - ry + rnd() * 4;
        for (let j = -1; j <= 1; j++) bank += oval(px + j * period, py, rx, ry);
      }
      return bank;
    });
    layer(high ? "cirrus" : "clouds", -24 + y, y + 80, [ink(d,
      down([0, mist], [1, mix(mist, f.ridge, f.cloud * 0.68)]), (0.19 + f.cloud * 0.43) * (high ? 0.61 : 1) * (1 - night * 0.57))],
      { kind: "slide", dx: Math.sign(drift) * period, dy: 0, seconds: period / ((high ? 1.6 : 3.4) + Math.abs(drift) * (high ? 7 : 14)) });
  }
  if (f.storm) {
    const front = texture(645, 19, (rnd, i) => oval((i - 1) * w / 16, 14 + rnd() * 26, w * 0.14, 45 + rnd() * 36));
    layer("storm", -10, 135, [ink(front, down([0, f.shore], [0.68, f.ridge], [1, f.shore, 0.4]), f.storm * 0.89)],
      { kind: "swell", dx: 26 * drift, dy: 4, seconds: 32 });
    layer("light", 2, 170, [ink(oval(w * 0.73, 89, 121, 75), glow("#e0defe"), 0.42 * f.storm)],
      { kind: "swell", dx: 10, dy: 0, seconds: 9, pulse: 0.75 });
  }
  if (f.hazard === 'tornado') {
    const cx = w * 0.68, span = Math.min(60, w * 0.12);
    const band = (t: number) => span * (0.07 + (1 - t) ** 2);
    const center = (t: number) => cx + 7 * Math.sin(6 * t);
    const edge = (t: number, side: number) => point(center(t) + side * band(t), 72 + t * (horizon - 72));
    const outline = Array.from({ length: 25 }, (_, i) => i / 24);
    const funnel = 'M' + outline.map(t => edge(t, -1)).join('L') + 'L' + outline.reverse().map(t => edge(t, 1)).join('L') + 'Z';
    const bands = texture(399, 16, (rnd, i) => {
      const t = (i + rnd()) / 16;
      return `M${edge(t, -1)}q${point(band(t), 6)} ${point(2 * band(t), -2)}`;
    });
    layer('funnel', 68, horizon + 8, [ink(funnel, down([0, f.ridge, 0.5], [0.4, f.shore], [1, f.ridge]), 0.94), ink(bands, mist, 0.38, 1.6)],
      { kind: 'swell', dx: 5, dy: 0, seconds: 5.8, pulse: 0.12 }, cx - span - 12, cx + span + 12);
  }
  const birds = texture(711, 3, (rnd, i) => {
    const size = (0.36 - i * 0.05) * r;
    return `M${point(w * (0.55 - 0.015 * wide) - i * r * 1.04, horizon * 0.64 - (i % 2) * 12 + rnd() * 4)}q${point(size * 0.63, -1)} ${point(size, size * 0.45)}q${point(size * 0.38, -size * 0.66)} ${point(size, -size * 0.58)}`;
  });
  layer("gulls", 78, 136, [ink(birds, mix(f.shore, mist, night), 0.78 * (1 - f.storm), 1.45)],
    { kind: "swell", dx: 13, dy: 4, seconds: 26 }, w * 0.53 - 3 * r, w * 0.59 + r);

  const rise = f.hazard === 'flood' ? 22 : 0;
  const lake = rect(0, horizon - rise, w, water + rise + 1);
  const land = ridges(f, w, horizon, wide);
  const lakeColor = rise ? mix(f.water, '#476963', 0.72) : f.water;
  land.push(ink(lake, down([0, mix(sky[2], lakeColor, rise ? 0.67 : 0.14)], [0.48, mix(mist, lakeColor, 0.74 + 0.13 * night)], [1, mix(lakeColor, f.shore, 0.28)])));
  for (let i = 0; i < 2; i++) {
    land.push(ink(texture(238 + i, count * 2, rnd => `M${point(w * rnd(), horizon + water * rnd())}h${round(1 + rnd() * 35)}`), i ? mist : f.shore, i ? 0.24 : 0.13, i ? 0.84 : 0.6));
  }
  const reflection = (sun + 0.68 * moon) * transmission * (rise ? 0.28 : 1);
  layer("lake", horizon - 100, H, land);
  if (gale || rise) {
    const crest = hurricane ? 10 : rise ? 7 : 6;
    const foam = texture(635, Math.ceil(count / 2), rnd => {
      const y = horizon - rise + crest + rnd() * (water + rise - crest);
      return `M${point(rnd() * (w + 60) - 30, y)}q${point(8, -crest * rnd())} ${point(14 + rnd() * 16, -1)}t12 0`;
    });
    layer(rise ? 'high-water' : 'whitecaps', horizon - rise - 3, H + 3, [ink(foam, '#e1f6ff', hurricane || rise ? 0.8 : 0.54, hurricane || rise ? 2 : 1.3)],
      { kind: 'swell', dx: rise ? 15 : 9 * wind, dy: 2, seconds: hurricane ? 1.5 : 3.3, pulse: 0.48 });
  }
  const waves = texture(445, count * 2, rnd => `M${point(rnd() * w, horizon + 2 + rnd() * water)}h${round(1 + rnd() * 18)}`);
  layer("ripples", horizon, H, [ink(waves, mist, 0.33, 0.9)],
    { kind: "swell", dx: 3 * (1 + f.wind), dy: 0, seconds: 2.8, pulse: 0.53 });
  if (reflection) for (let i = 0; i < 2; i++) {
    const glints = texture(742 + i, 55, rnd => {
      const t = rnd(), length = r * (0.1 + rnd() * 0.83);
      return `M${point(x + (rnd() - 0.5) * r * (1 + 2.5 * t) - length / 2, horizon + water * t)}h${round(length)}`;
    });
    const marks = [ink(glints, light, reflection * 0.94, 1.25)];
    if (!i) marks.push(ink(oval(x, horizon + water * 0.5, 3 * r, water * 0.5), glow(light), 0.45 * reflection));
    layer(i ? "glint" : "shimmer", horizon, H, marks,
      { kind: "swell", dx: (i ? -4 : 3) * (1 + f.wind), dy: 0, seconds: i ? 3.9 : 2.8, pulse: 0.53 }, x - 3 * r, x + 3 * r);
  }
  if (f.rain || f.hail) {
    for (let i = 0; i < 2; i++) {
      const rings = texture(822 + i, Math.min(42, count / 6), rnd => oval(w * rnd(), horizon + 4 + rnd() * (water - 4), 2 + rnd() * 6, 1.2));
      layer(i ? "spray" : "rings", horizon, H, [ink(rings, mist, 0.54 * Math.max(f.rain, f.hail), 0.8)],
        { kind: "swell", dx: wind * 2, dy: 0.7, seconds: i ? 1.16 : 0.79, pulse: 1 });
    }
  }
  if (f.fog) layer("fog", horizon - 96, horizon + 30, [
    ink(rect(-40, horizon - 96, w + 80, 126), down([0, mist, 0], [0.69, mist, 0.79], [1, mist, 0]), f.fog),
    ink(texture(189, 11, rnd => oval(rnd() * w, horizon - rnd() * 38, w * 0.21, 19)), glow(mist), f.fog * 0.62),
  ], { kind: "swell", dx: 28 * drift, dy: 3, seconds: 29, pulse: 0.16 });
  layer("shore", horizon - 155, H, headland(f, w, horizon, wide), undefined, w * 0.45);

  if (f.wind) {
    const gusts = texture(186, gale ? 13 : 7, rnd => `M${point((w + 70) * rnd() - 70, 46 + 124 * rnd())}q21 -5 42 -1t37 -2${gale ? 'm-51 6q12 -2 35 0' : ''}`);
    const streaks = gale ? [ink(gusts, f.shore, 0.18 * f.daylight, 3.5), ink(gusts, '#f4fbff', 0.84, 2)] : [ink(gusts, mist, f.wind * 0.47, 1.1)];
    layer("gust", 10, 208, streaks,
      { kind: "gust", dx: 113 * wind, dy: 32 * Math.cos(angle) * f.wind, seconds: 6 - 3.5 * f.wind });
  }
  for (const kind of ["rain", "snow", "hail"] as const) {
    if (!f[kind]) continue;
    const snow = kind === "snow", hail = kind === "hail";
    const intensity = f[kind];
    const dy = 128, slope = wind * (snow ? 0.8 : hail ? 0.23 : hurricane ? 1 : 0.28 + intensity * 0.32);
    const density = hail ? 0.21 : snow ? 0.26 + intensity * 0.52 : 0.09 + intensity * 0.95;
    const drops = texture(snow ? 912 : hail ? 122 : 88, Math.ceil(count * density), rnd => {
      const px = rnd() * (w + 2 * dy) - dy, py = rnd() * dy, length = (7 + rnd() * 11) * (0.35 + intensity), size = 0.8 + rnd() * 1.4;
      let d = "";
      for (let i = -1; i <= 2; i++) {
        const x = px + i * dy * slope, y = py + i * dy;
        d += snow ? oval(x, y, size) : `M${point(x, y)}l${point(slope * (hail ? 2 : length), hail ? 2 : length)}`;
      }
      return d;
    });
    layer(kind, -dy / 2, H + dy / 2, [ink(drops, "#f0f7ff", snow || hail ? 0.52 + intensity * 0.39 : 0.25 + intensity * 0.33, snow ? undefined : hail ? 3 : 1.05)],
      { kind: snow ? "snow" : "slide", dx: dy * slope, dy, sway: snow ? 9 : 0, seconds: snow ? 6 - 2 * intensity : hail ? 0.33 : 0.47 + (1 - intensity) * 0.62 });
  }
  return layers;
}
