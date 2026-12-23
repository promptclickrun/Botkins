// The five thinking sliders, described once for both apps. A scene is a tree of boxes. Each has a
// place, a pose for the level in force (eased when the level changes) and sometimes an idle loop.
// The apps only move and fade boxes, so nothing is worked out per frame: the desktop hands the loops
// to Web Animations (src/ThinkingSlider.tsx) and the phone to Reanimated's CSS animations
// (mobile/src/features/models/ThinkingArt.tsx). A box that is still draws the level by itself, which
// is what Reduce Motion shows.
import { mix } from "./face.ts";
import { heatOf } from "./thinkingStops.ts";

export const thinkingStyles = [
  { id: "bands", name: "Bands" },
  { id: "peek", name: "Peek" },
  { id: "crew", name: "Crew" },
  { id: "juggle", name: "Juggle" },
  { id: "melt", name: "Melt" },
] as const;
export type ThinkingStyle = (typeof thinkingStyles)[number]["id"];
/** A style saved before these five (coast, current, orbit), or none, is Bands. */
export const thinkingStyleOf = (value: unknown): ThinkingStyle => thinkingStyles.find(({ id }) => id === value)?.id ?? "bands";

/** Every style is drawn in the same box. */
export const SCENE_HEIGHT = 58;
/** How a box travels to its place when the level changes: a short overshoot. */
export const SCENE_EASE = [0.34, 1.56, 0.64, 1] as const;
export const SCENE_EASE_MS = 420;

/** The characters in order of effort: the kit palette each wears, its band color and where its eyes sit on a 256 artboard. */
export const CAST = [
  { head: "ripple", palette: "fern", color: "#C8E48B", eyes: [85, 132, 163] },
  { head: "orbit", palette: "tidepool", color: "#8BE4CD", eyes: [100, 145, 117] },
  { head: "dune", palette: "honey", color: "#FFC658", eyes: [96, 147, 159] },
  { head: "brim", palette: "terracotta", color: "#F39E7C", eyes: [100, 146, 173] },
  { head: "drip", palette: "terracotta", color: "#FF9DBD", eyes: [84, 135, 163] },
  { head: "wisp", palette: "fig", color: "#C9B2F5", eyes: [104, 148, 176] },
  { head: "mallow", palette: "bluebell", color: "#9FC8FF", eyes: [106, 153, 140] },
] as const;
const [RIPPLE, ORBIT, DUNE, BRIM, DRIP, WISP, MALLOW] = CAST;

/** A color, or one the app's theme gives: the track, a line on it, a level not reached, a plain ball. */
export type Paint = `#${string}` | "$track" | "$line" | "$dot" | "$ball";
export type Pose = { x?: number; y?: number; /** Degrees. */ r?: number; sx?: number; sy?: number; o?: number };
export type Keyframe = Required<Pose> & { at: number };
export type Loop = { ms: number; delay: number; frames: Keyframe[] };
export type Shape =
  | { kind: "box" | "ellipse"; fill: Paint }
  | { kind: "path"; d: string; fill?: Paint; stroke?: Paint; width?: number }
  | { kind: "gradient"; stops: readonly Paint[] }
  | { kind: "face"; head: string; palette: string };
export type SceneNode = {
  key: string;
  x: number;
  y: number;
  w: number;
  h: number;
  radius?: number;
  clip?: boolean;
  pose?: Pose;
  loop?: Loop;
  shape?: Shape;
  children?: SceneNode[];
};

export type SceneOptions = { width: number; height?: number; count: number; index: number; /** The level in force is Off. */ off?: boolean };

/** Room kept at each end so nothing drawn at the first or last level is cut off. */
const PAD: Record<Exclude<ThinkingStyle, "bands">, number> = { peek: 30, crew: 20, juggle: 20, melt: 24 };

// Both run on the phone's UI thread too. There a default parameter can't read a constant of this file
// (it is evaluated before the worklet has it, and the app crashes), so the body fills in the height.

/** Where a level sits along the track. */
export function sceneStopX(style: ThinkingStyle, index: number, count: number, width: number, height?: number): number {
  "worklet";
  if (style === "bands") return (width / Math.max(1, count)) * (Math.max(0, Math.min(index, count - 1)) + 0.5);
  if (count <= 1) return width / 2;
  const pad = PAD[style] * ((height ?? SCENE_HEIGHT) / SCENE_HEIGHT);
  return pad + heatOf(index, count) * Math.max(0, width - 2 * pad);
}

/** The level a touch at `x` means. */
export function sceneStopAt(style: ThinkingStyle, x: number, count: number, width: number, height?: number): number {
  "worklet";
  if (count <= 1 || width <= 0) return 0;
  if (style === "bands") return Math.max(0, Math.min(count - 1, Math.floor((x / width) * count)));
  const pad = PAD[style] * ((height ?? SCENE_HEIGHT) / SCENE_HEIGHT);
  const along = width <= 2 * pad ? 0 : (x - pad) / (width - 2 * pad);
  return Math.round(Math.max(0, Math.min(1, along)) * (count - 1));
}

const still = { x: 0, y: 0, r: 0, sx: 1, sy: 1, o: 1 };
const round = (n: number) => Math.round(n * 100) / 100;
const TAU = Math.PI * 2;

/** An idle loop: `at` gives the pose through one turn (0 to 1), sampled so both apps play the same curve. */
function loop(ms: number, at: (u: number) => Pose, samples = 8, delay = 0): Loop {
  return {
    ms: Math.round(ms),
    delay: Math.round(delay),
    frames: Array.from({ length: samples + 1 }, (_, i) => {
      const u = i / samples;
      const pose = { ...still, ...at(u) };
      return { at: u, x: round(pose.x), y: round(pose.y), r: round(pose.r), sx: round(pose.sx), sy: round(pose.sy), o: round(pose.o) };
    }),
  };
}

/** A swing of `by` with a period of `ms`, started `turns` of a turn in. */
const swing = (ms: number, key: "x" | "y" | "r", by: number, turns = 0) => loop(ms, (u) => ({ [key]: by * Math.sin(TAU * (u + turns)) }));

function blink(seed: number): Loop {
  const shut = { ...still, sy: 0.12 };
  return {
    ms: 3700,
    delay: -Math.round(((seed * 1.37) % 3.7) * 1000),
    frames: [{ ...shut, at: 0 }, { ...shut, at: 0.038 }, { ...still, at: 0.05 }, { ...still, at: 0.988 }, { ...shut, at: 1 }],
  };
}

const group = (key: string, children: SceneNode[], more: Partial<SceneNode> = {}): SceneNode => ({ key, x: 0, y: 0, w: 0, h: 0, ...more, children });
const dot = (key: string, cx: number, cy: number, r: number, fill: Paint, more: Partial<SceneNode> = {}): SceneNode =>
  ({ key, x: round(cx - r), y: round(cy - r), w: round(2 * r), h: round(2 * r), shape: { kind: "ellipse", fill }, ...more });

/** Two oval eyes around (cx, cy). `open` squashes them; they blink when `seed` is given. */
function eyes(key: string, cx: number, cy: number, gap: number, rx: number, ry: number, fill: Paint,
  { open = 1, seed, sway, dy = 0, dx = 0 }: { open?: number; seed?: number; sway?: Loop; dx?: number; dy?: number } = {}): SceneNode {
  const box = { x: round(cx - gap - rx), y: round(cy - ry), w: round(2 * (gap + rx)), h: round(2 * ry) };
  const eye = (name: string, x: number): SceneNode => ({ key: name, x: round(x), y: 0, w: round(2 * rx), h: box.h, shape: { kind: "ellipse", fill } });
  return {
    key, ...box, pose: { x: round(dx), y: round(dy), sy: round(open) }, ...(sway && { loop: sway }),
    children: [{ key: "lids", x: 0, y: 0, w: box.w, h: box.h, ...(seed !== undefined && { loop: blink(seed) }), children: [eye("left", 0), eye("right", 2 * gap)] }],
  };
}

/** One of the characters, `size` across, centered on (cx, cy), with its own eyes. */
function face(key: string, member: (typeof CAST)[number], cx: number, cy: number, size: number,
  { open = 1, seed, sway, lookX = 0, lookY = 0, more }: { open?: number; seed?: number; sway?: Loop; lookX?: number; lookY?: number; more?: Partial<SceneNode> } = {}): SceneNode {
  const unit = size / 256;
  const [left, right, y] = member.eyes;
  return {
    key, x: round(cx - size / 2), y: round(cy - size / 2), w: round(size), h: round(size), ...more,
    shape: { kind: "face", head: member.head, palette: member.palette },
    children: [eyes("eyes", ((left + right) / 2) * unit, y * unit, ((right - left) / 2) * unit, 8.5 * unit, 17 * unit, "#593515",
      { open, seed, sway, dx: lookX * 9 * unit, dy: lookY * 11 * unit })],
  };
}

type Scene = {
  W: number; H: number;
  /** Points per point of the 58 high design. */ s: number;
  N: number; index: number; /** 0 at the first level, 1 at the last. */ e: number; off: boolean; speed: number;
  X: (i: number) => number;
};
/** Milliseconds for one turn of a wave whose angle moves `rate` radians a second at the first level. */
const turn = (c: Scene, rate: number) => (TAU / (rate * c.speed)) * 1000;

function bands(c: Scene): SceneNode[] {
  const k = Math.max(0.66, Math.min(1, c.H / 100));
  const w = c.W / c.N;
  const dots = Array.from({ length: c.N }, (_, i) => dot("dot" + i, w * (i + 0.5), c.H / 2, 2.5, "$dot", { pose: { o: i > c.index ? 1 : 0 } }));
  const hills = Array.from({ length: c.N }, (_, i) => {
    const up = i <= c.index;
    const asleep = c.off && i === 0;
    const tall = c.H * (0.38 + 0.52 * (c.N > 1 ? i / (c.N - 1) : 0.5));
    const top = c.H - tall;
    const width = round(w + 0.6);
    const height = round(tall + 19);
    const live = up && !c.off;
    return {
      key: "band" + i, x: round(w * i), y: round(top - 9), w: width, h: height,
      pose: { y: up ? 0 : round(tall + 12) },
      ...(live && { loop: swing(turn(c, 2.2), "y", 1.5 + 4 * c.e, (i * 0.8) / TAU) }),
      shape: { kind: "path" as const, d: `M0 13Q${round(width / 2)} 0 ${width} 13V${height}H0Z`, fill: asleep ? "$line" as const : CAST[i % CAST.length].color },
      children: [eyes("eyes", width / 2, Math.min(top + 21 * k, c.H - 15 * k) - (top - 9), 8 * k, 3.6 * k, 7.6 * k, "#241726",
        { open: asleep ? 0.14 : i === c.index ? 1 : 0.75, ...(live && { seed: i, sway: swing(turn(c, 0.9), "x", 3 * k, i / TAU) }) })],
    };
  });
  return [{ key: "track", x: 0, y: 0, w: c.W, h: c.H, radius: round(26 * k), clip: true, shape: { kind: "box", fill: "$track" }, children: [...dots, ...hills] }];
}

/** The pill track under Crew and Juggle, its line filled to the level, and the knob. */
function rail(c: Scene, color: Paint): SceneNode[] {
  const { s } = c;
  const top = c.H - 20 * s;
  const start = c.X(0) - 3.5 * s;
  const length = c.X(c.N - 1) - c.X(0) + 7 * s;
  const x = c.X(c.index);
  return [
    {
      key: "rail", x: 0, y: round(top), w: c.W, h: round(20 * s), radius: round(10 * s), shape: { kind: "box", fill: "$track" },
      children: [{
        key: "line", x: round(start), y: round(6.5 * s), w: round(length), h: round(7 * s), radius: round(3.5 * s), clip: true, shape: { kind: "box", fill: "$line" },
        children: [{ key: "fill", x: 0, y: 0, w: c.W, h: round(7 * s), radius: round(3.5 * s), pose: { x: round(x - start - c.W) }, shape: { kind: "box", fill: color } }],
      }],
    },
    group("knob", [
      dot("ring", 0, 0, 9.5 * s, "$line"),
      dot("face", 0, 0, 8.5 * s, "#FFFFFF"),
      eyes("eyes", 0, 0, 2.8 * s, 1.3 * s, 2.6 * s, "#1C2220"),
    ], { y: round(top + 10 * s), pose: { x: round(x) } }),
  ];
}

function peek(c: Scene): SceneNode[] {
  const { s } = c;
  const mid = c.H - 17 * s;
  const thick = 27 * s;
  const x = c.X(c.index);
  const track: SceneNode = {
    key: "track", x: 0, y: round(mid - thick / 2), w: c.W, h: round(thick), radius: round(thick / 2), clip: true, shape: { kind: "box", fill: "$track" },
    children: [
      { key: "fill", x: 0, y: 0, w: c.W, h: round(thick), radius: round(thick / 2), pose: { x: round(x + 18 * s - c.W) }, shape: { kind: "box", fill: RIPPLE.color } },
      ...Array.from({ length: c.N }, (_, i) => dot("dot" + i, c.X(i), thick / 2, 2 * s, "$dot", { pose: { o: i > c.index ? 1 : 0 } })),
    ],
  };
  const colors: Paint[] = [DUNE.color, DRIP.color, ORBIT.color, "$ball", BRIM.color];
  const count = c.off ? 0 : c.index + 1;
  const ms = 1000 / (0.16 * c.speed);
  const bubbles = group("bubbles", Array.from({ length: count }, (_, i) => {
    const side = i % 2 ? 1 : -1;
    return dot("bubble" + i, 0, 23 * s, 4.4 * s, colors[i % colors.length], {
      loop: loop(ms, (u) => ({ x: (side * (26 + 34 * u) * 0.52 + Math.sin(u * 6 + i) * 2.6) * s, y: -20 * u * s, sx: 0.4 + 0.6 * u, sy: 0.4 + 0.6 * u, o: Math.sin(u * Math.PI) }), 8, -(i / Math.max(1, count)) * ms),
    });
  }), { pose: { x: round(x) } });
  const size = 57 * s;
  const grown = (48 + 9 * c.e) / 57;
  const lead = group("lead", [
    group("bob", [
      face("face", RIPPLE, 0, 0, size, {
        open: c.off ? 0.12 : 0.28 + 0.85 * c.e, lookY: -0.2 - 0.7 * c.e,
        ...(!c.off && { seed: 0, sway: swing(turn(c, 0.8), "x", 0.5 * 9 * (size / 256)) }),
        more: c.off ? {} : { loop: swing(turn(c, 1.1), "r", 2.9) },
      }),
    ], c.off ? {} : { loop: swing(turn(c, 1.7), "y", 1.3 * s) }),
  ], { y: round(mid - 8 * s), pose: { x: round(x), sx: round(grown), sy: round(grown) } });
  return [track, bubbles, lead];
}

function crew(c: Scene): SceneNode[] {
  const { s } = c;
  const top = c.H - 20 * s;
  const x = c.X(c.index);
  const spacing = c.N > 1 ? (c.W - 2 * PAD.crew * s) / (c.N - 1) : c.W;
  const size = Math.min(38 * s, Math.max(24 * s, spacing * 1.25));
  const head = 8 * s;
  const mates = Array.from({ length: c.N }, (_, i) => {
    const up = i <= c.index;
    const live = up && !c.off;
    const hop = (3 + 17 * c.e * c.e) * 0.52 * s;
    const ms = turn(c, 1.9) / 2;
    return group("mate" + i, [
      group("hop", [
        face("face", CAST[i % CAST.length], c.X(i), head + top - size * 0.32, size, {
          open: c.off ? 0.12 : 1, lookX: Math.max(-1, Math.min(1, (x - c.X(i)) / 120)) * 0.7, lookY: -0.2,
          ...(live && { seed: i }),
          more: live ? { loop: swing(turn(c, 1.3), "r", 3.4 * (1 + c.e), i / TAU) } : {},
        }),
      ], live ? { loop: loop(ms, (u) => ({ y: -Math.abs(Math.sin(Math.PI * u)) * hop }), 8, -((i * 0.75) / Math.PI) * ms) } : {}),
    ], { pose: { y: up ? 0 : round(size + 6 * s) } });
  });
  const stage: SceneNode = { key: "stage", x: 0, y: round(-head), w: c.W, h: round(top + head), clip: true, children: mates };
  return [stage, ...rail(c, CAST[c.index % CAST.length].color)];
}

function juggle(c: Scene): SceneNode[] {
  const { s } = c;
  const cx = c.W / 2;
  const base = c.H - 38.5 * s;
  const ballMs = (2 / (0.42 * c.speed)) * 1000;
  const star = group("star", [
    face("face", ORBIT, cx, c.H - 37 * s, 42 * s, {
      open: c.off ? 0.12 : 1,
      ...(!c.off && { seed: 0, sway: swing(ballMs, "x", 1.2 * s, -0.25) }),
      more: c.off ? {} : { loop: swing(turn(c, 1.3), "r", 3.4) },
    }),
  ], c.off ? {} : { loop: swing(turn(c, 2.6), "y", s) });
  const hands = [-1, 1].map((side) => ({
    key: side < 0 ? "handL" : "handR", x: round(cx + side * 38 * s - 6 * s), y: round(base + 4.5 * s), w: round(12 * s), h: round(8 * s),
    ...(!c.off && { loop: swing(turn(c, 2.6), "y", 1.5 * s, side / TAU) }),
    shape: { kind: "ellipse" as const, fill: "#0F7566" as const },
  }));
  const colors: Paint[] = [DUNE.color, DRIP.color, RIPPLE.color, BRIM.color, "$ball", WISP.color, MALLOW.color];
  const count = c.off ? 0 : c.index + 1;
  const lift = Math.min((18 + 22 * c.e) * 0.7 * s, base - 3 * s);
  const balls = group("balls", Array.from({ length: count }, (_, i) =>
    group("ball" + i, [
      dot("skin", 0, 0, 5 * s, colors[i % colors.length]),
      eyes("eyes", 0, 0, 1.6 * s, 0.8 * s, 1.6 * s, "#241726"),
    ], {
      loop: loop(ballMs, (u) => {
        const along = (u * 2) % 2;
        const d = along % 1;
        const way = along < 1 ? -1 : 1;
        return { x: way * (38 - 76 * d) * s, y: -4 * d * (1 - d) * lift };
      }, 32, -(i / Math.max(1, count)) * ballMs),
    })), { x: round(cx), y: round(base + 3 * s) });
  return [star, ...hands, balls, ...rail(c, ORBIT.color)];
}

/** The color of Melt's liquid at `t` (0 to 1) across the track. */
const melted = (t: number) => (t < 0.55 ? mix(DUNE.color, BRIM.color, t / 0.55) : mix(BRIM.color, DRIP.color, (t - 0.55) / 0.45)) as Paint;

function melt(c: Scene): SceneNode[] {
  const { s, W } = c;
  const h = 48 * s;
  const front = c.X(c.index) + 4 * s + 13.5 * c.e * c.e * s;
  const color = melted(Math.max(0, Math.min(1, front / W)));
  const period = 23 * s;
  const amp = (1 + 3.6 * c.e) * s;
  const tall = h + 2 * period;
  const points = Math.ceil(tall / (period / 8));
  const wave = `M0 0${Array.from({ length: points + 1 }, (_, i) => {
    const y = (i / points) * tall;
    return `L${round(10 * s + amp * Math.sin((y / period) * TAU))} ${round(y)}`;
  }).join("")}L0 ${round(tall)}Z`;
  const body: SceneNode = {
    key: "liquid", x: 0, y: 0, w: W, h: round(h), clip: true, pose: { x: round(front - 4 * s - W) },
    // The colors stay put while the front moves: this box is moved back by the same amount.
    children: [{ key: "colors", x: 0, y: 0, w: W, h: round(h), pose: { x: round(W - front + 4 * s) }, shape: { kind: "gradient", stops: [DUNE.color, BRIM.color, DRIP.color] } }],
  };
  const edge: SceneNode = {
    key: "edge", x: 0, y: round(-period), w: round(16 * s), h: round(tall), pose: { x: round(front - 11 * s) },
    ...(!c.off && { loop: loop(turn(c, 2.4), (u) => ({ y: u * period }), 1) }),
    shape: { kind: "path", d: wave, fill: color },
  };
  const bubbles = Array.from({ length: c.off ? 0 : Math.min(12, 4 + Math.round(c.e * 12)) }, (_, i) => {
    const ms = 1000 / ((0.1 + 0.05 * (i % 3)) * c.speed);
    const r = (1.3 + (i % 4) * 0.8) * s;
    return dot("bubble" + i, ((i * 0.377) % 1) * Math.max(12 * s, front - 10 * s), h, r, "#FFFFFF",
      { loop: loop(ms, (u) => ({ y: -u * h, o: 0.42 * Math.sin(u * Math.PI) }), 8, -((i * 0.618) % 1) * ms) });
  });
  const drops = c.off || !c.e || front + 31 * s >= W ? [] : Array.from({ length: 3 }, (_, i) => {
    const ms = 1000 / (0.23 * c.speed);
    return dot("drop" + i, front + 8 * s, h / 2 + Math.sin(i * 2.1) * 11 * s, 4.7 * c.e * s, color,
      { loop: loop(ms, (u) => ({ x: u * 24 * s, sx: 1 - u, sy: 1 - u }), 4, -(i / 3) * ms) });
  });
  const fx = Math.min(front, W - 12 * s);
  const open = c.off ? 0.12 : 0.45 + 0.65 * c.e;
  const r = (4 + 3 * c.e) * 0.52 * s;
  const look = group("face", [
    eyes("eyes", -11.4 * s / 2, -1 * s, 5.7 * s, 2.7 * s, 5.7 * s, "#3B1420", { open, ...(!c.off && { seed: 0, sway: swing(turn(c, 0.8), "x", 1.5 * s) }) }),
    {
      key: "mouth", x: round(-5.7 * s - 6 * s), y: round(7 * s - 6 * s), w: round(12 * s), h: round(12 * s),
      shape: { kind: "path", d: `M${round(6 * s + r * Math.cos(0.25))} ${round(6 * s + r * Math.sin(0.25))}A${round(r)} ${round(r)} 0 0 1 ${round(6 * s - r * Math.cos(0.25))} ${round(6 * s + r * Math.sin(0.25))}`, stroke: "#3B1420", width: round(1.6 * s) },
    },
  ], { y: round(h / 2), pose: { x: round(fx - 3 * s) } });
  return [{
    key: "track", x: 0, y: round((c.H - h) / 2), w: W, h: round(h), radius: round(h / 2), clip: true, shape: { kind: "box", fill: "$track" },
    children: [body, edge, ...bubbles, ...drops, look],
  }];
}

const STYLES: Record<ThinkingStyle, (c: Scene) => SceneNode[]> = { bands, peek, crew, juggle, melt };

/** The picture of one style at one level. 2 to 7 levels; `index` is the level in force. */
export function thinkingScene(style: ThinkingStyle, { width, height = SCENE_HEIGHT, count, index, off = false }: SceneOptions): SceneNode[] {
  if (width <= 0 || count < 1) return [];
  const at = Math.max(0, Math.min(count - 1, index));
  const e = heatOf(at, count);
  return STYLES[style]({
    W: width, H: height, s: height / SCENE_HEIGHT, N: count, index: at, e, off, speed: off ? 0.5 : 0.8 + 2.6 * e,
    X: (i) => sceneStopX(style, i, count, width, height),
  });
}
