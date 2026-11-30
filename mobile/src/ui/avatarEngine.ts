// Pure, clock-free expressive animation engine for Botkins avatars.
// Shared identically between desktop (React web) and mobile (React Native) so every
// AvatarState performs the exact same choreography: depth-sorted 3D back/front FX layers,
// volume-preserving squash-and-stretch head physics, living eye gaze, and rosy cheek blush.

export type EngineAvatarState =
  | "idle"
  | "listening"
  | "thinking"
  | "planning"
  | "browsing"
  | "coding"
  | "working"
  | "needs-input"
  | "retrying"
  | "completed"
  | "error"
  | "like"
  | "love"
  | "laugh"
  | "sad"
  | "waiting"
  | "pending"
  | "talking"
  | "happy"
  | "sleeping"
  | "wave";

export interface AvatarPose {
  /** Horizontal translation in 256-artboard units. */
  tx: number;
  /** Vertical translation in 256-artboard units. */
  ty: number;
  /** Head rotation in degrees around pivot (128, 172). */
  rot: number;
  /** Horizontal squash/stretch scale around pivot. */
  scaleX: number;
  /** Vertical squash/stretch scale around pivot. */
  scaleY: number;
  /** Eye gaze horizontal offset in 256-artboard units. */
  eyeX: number;
  /** Eye gaze vertical offset in 256-artboard units. */
  eyeY: number;
  /** Eye horizontal micro-scale (1 = neutral). */
  eyeScaleX: number;
  /** Eye vertical micro-scale (1 = neutral, multiplies blink). */
  eyeScaleY: number;
  /** Warm cheek blush opacity (0..1). */
  blush: number;
}

export interface FxPath {
  kind: "path";
  layer: "back" | "front";
  d: string;
  stroke?: string;
  fill?: string;
  strokeWidth?: number;
  opacity: number;
  dash?: string;
  lineCap?: "round" | "butt" | "square";
}

export interface FxCircle {
  kind: "circle";
  layer: "back" | "front";
  cx: number;
  cy: number;
  r: number;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  opacity: number;
}

export interface FxText {
  kind: "text";
  layer: "back" | "front";
  x: number;
  y: number;
  text: string;
  fill: string;
  fontSize: number;
  opacity: number;
  rot?: number;
}

export type FxPrimitive = FxPath | FxCircle | FxText;

export interface AvatarFrame {
  pose: AvatarPose;
  back: FxPrimitive[];
  front: FxPrimitive[];
  /** Normalized 0..1 progress within the active cycle or one-shot clip. */
  progress: number;
  /** True once a one-shot outcome/reaction has finished its active choreography. */
  settled: boolean;
}

export interface SampleOptions {
  /** Primary character/palette accent color (e.g. shell color). */
  accent?: string;
  /** Deterministic seed per character name for phase variety. */
  seed?: number;
  /** When true, returns a still resting pose with no FX motion. */
  reducedMotion?: boolean;
}

export interface StateMeta {
  /** Active choreography duration in ms (cycle length for loops/rest, active span for once). */
  durationMs: number;
  /** Playback kind: continuous loop, periodic rest beat, or one-shot outcome/reaction. */
  mode: "rest" | "loop" | "once";
  /** Primary thematic accent color for FX layers. */
  fxPrimary: string;
  /** Secondary highlight color for layered ribbons & sparks. */
  fxSecondary: string;
  /** Tertiary sparkle color for celebratory / iridescent highlights. */
  fxSpark: string;
}

export const AVATAR_STATES: readonly EngineAvatarState[] = [
  "idle",
  "listening",
  "talking",
  "thinking",
  "planning",
  "browsing",
  "coding",
  "working",
  "retrying",
  "needs-input",
  "waiting",
  "pending",
  "sleeping",
  "completed",
  "happy",
  "error",
  "like",
  "love",
  "laugh",
  "sad",
  "wave",
] as const;

export const STATE_META: Record<EngineAvatarState, StateMeta> = {
  idle: { durationMs: 4200, mode: "rest", fxPrimary: "#70834B", fxSecondary: "#E8A945", fxSpark: "#FFF3D2" },
  listening: { durationMs: 1800, mode: "loop", fxPrimary: "#3D9A8B", fxSecondary: "#7ED3C4", fxSpark: "#DDFBF5" },
  talking: { durationMs: 1100, mode: "loop", fxPrimary: "#548376", fxSecondary: "#F2B857", fxSpark: "#FFF1CF" },
  thinking: { durationMs: 2600, mode: "loop", fxPrimary: "#E8A945", fxSecondary: "#6DA9D2", fxSpark: "#FFF2C2" },
  planning: { durationMs: 2200, mode: "loop", fxPrimary: "#70834B", fxSecondary: "#A8C66C", fxSpark: "#EEF8D6" },
  browsing: { durationMs: 1900, mode: "loop", fxPrimary: "#3E8FB0", fxSecondary: "#7FD1EA", fxSpark: "#E4F8FF" },
  coding: { durationMs: 1050, mode: "loop", fxPrimary: "#D2693E", fxSecondary: "#F3B652", fxSpark: "#FFE9C4" },
  working: { durationMs: 1650, mode: "loop", fxPrimary: "#E8A945", fxSecondary: "#D46A43", fxSpark: "#FFF0C7" },
  retrying: { durationMs: 1500, mode: "loop", fxPrimary: "#C95D3A", fxSecondary: "#F2A94F", fxSpark: "#FFE5C7" },
  "needs-input": { durationMs: 2200, mode: "rest", fxPrimary: "#D96B38", fxSecondary: "#F4BE58", fxSpark: "#FFF1CE" },
  waiting: { durationMs: 2800, mode: "rest", fxPrimary: "#E09B3D", fxSecondary: "#F6CE7B", fxSpark: "#FFF4D9" },
  pending: { durationMs: 3200, mode: "rest", fxPrimary: "#D19A45", fxSecondary: "#8FA8B8", fxSpark: "#F7EFE0" },
  sleeping: { durationMs: 4000, mode: "rest", fxPrimary: "#6B7FA8", fxSecondary: "#A4B7DD", fxSpark: "#E6EEFF" },
  completed: { durationMs: 1450, mode: "once", fxPrimary: "#63A355", fxSecondary: "#F2C14E", fxSpark: "#8BD9C7" },
  happy: { durationMs: 1500, mode: "once", fxPrimary: "#F0B43F", fxSecondary: "#EE7D67", fxSpark: "#7CC78A" },
  error: { durationMs: 1150, mode: "once", fxPrimary: "#D1493A", fxSecondary: "#F39A4A", fxSpark: "#FFD6C9" },
  like: { durationMs: 1200, mode: "once", fxPrimary: "#E8A945", fxSecondary: "#F6D472", fxSpark: "#FFF6D6" },
  love: { durationMs: 1650, mode: "once", fxPrimary: "#E05A7A", fxSecondary: "#F598AE", fxSpark: "#FFDCE6" },
  laugh: { durationMs: 1450, mode: "once", fxPrimary: "#F0AF3A", fxSecondary: "#F27D52", fxSpark: "#FFF0B8" },
  sad: { durationMs: 1850, mode: "once", fxPrimary: "#5886A8", fxSecondary: "#95BDD9", fxSpark: "#DCEEFF" },
  wave: { durationMs: 1650, mode: "once", fxPrimary: "#F0A842", fxSecondary: "#62C2A2", fxSpark: "#FFF5D4" },
};

const TAU = Math.PI * 2;
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smoothstep = (a: number, b: number, x: number) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const easeOutCubic = (t: number) => 1 - Math.pow(1 - clamp(t, 0, 1), 3);
const round1 = (n: number) => Math.round(n * 10) / 10;

/** True when a bot is actively working (shows the animated typing dots underneath the avatar). */
export function isWorkingState(state: EngineAvatarState): boolean {
  return (STATE_META[state] ?? STATE_META.idle).mode === "loop";
}

/** Proportional sizing for the Liquid Glass typing dots underneath an avatar of `avatarSize` px. */
export function typingDotSize(avatarSize: number): { dot: number; gap: number } | null {
  if (avatarSize < 20) return null;
  if (avatarSize < 34) return { dot: 3.5, gap: 2.5 };
  if (avatarSize < 56) return { dot: 4.5, gap: 3.5 };
  if (avatarSize < 96) return { dot: 6, gap: 5 };
  return { dot: 7.5, gap: 6.5 };
}

export const NEUTRAL_POSE: AvatarPose = {
  tx: 0,
  ty: 0,
  rot: 0,
  scaleX: 1,
  scaleY: 1,
  eyeX: 0,
  eyeY: 0,
  eyeScaleX: 1,
  eyeScaleY: 1,
  blush: 0,
};

/**
 * 3D orthographic orbital ribbon projection (inspired by jeremy-prt/bloub).
 * Splits a tilted 3D elliptical arc into depth-sorted `back` (z < 0, occluded behind the Botkin)
 * and `front` (z >= 0, passing across the front of the Botkin) SVG path primitives.
 */
function emitOrbitArc(
  out: FxPrimitive[],
  opts: {
    cx: number;
    cy: number;
    rx: number;
    ry: number;
    tilt: number;
    startAngle: number;
    span: number;
    steps?: number;
    stroke: string;
    strokeWidth: number;
    opacity: number;
    dash?: string;
    taper?: boolean;
  },
) {
  const steps = opts.steps ?? 20;
  const cosT = Math.cos(opts.tilt);
  const sinT = Math.sin(opts.tilt);

  // Split into contiguous runs of back (z < 0) and front (z >= 0) segments.
  type Pt = { x: number; y: number; z: number; frac: number };
  const pts: Pt[] = [];
  for (let i = 0; i <= steps; i++) {
    const frac = i / steps;
    const a = opts.startAngle + opts.span * frac;
    const lx = Math.cos(a) * opts.rx;
    const ly = Math.sin(a) * opts.ry;
    const x = opts.cx + lx * cosT - ly * sinT;
    const y = opts.cy + lx * sinT + ly * cosT;
    // z > 0 on the lower/front half of the tilted ring so it wraps cleanly across the bot's front.
    const z = Math.sin(a);
    pts.push({ x, y, z, frac });
  }

  if (opts.taper) {
    // Emit short tapered comet segments so tail fades smoothly to the bright head.
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i];
      const p1 = pts[i + 1];
      const midZ = (p0.z + p1.z) * 0.5;
      const layer: "back" | "front" = midZ >= 0 ? "front" : "back";
      const depthFade = layer === "back" ? 0.52 : 1;
      const tail = Math.pow((i + 1) / (pts.length - 1), 1.35);
      const opacity = opts.opacity * depthFade * tail;
      if (opacity < 0.03) continue;
      out.push({
        kind: "path",
        layer,
        d: `M${round1(p0.x)} ${round1(p0.y)}L${round1(p1.x)} ${round1(p1.y)}`,
        stroke: opts.stroke,
        fill: "none",
        strokeWidth: round1(opts.strokeWidth * (0.32 + 0.68 * tail)),
        opacity: round1(opacity * 100) / 100,
        lineCap: "round",
      });
    }
    return;
  }

  let runLayer: "back" | "front" = pts[0].z >= 0 ? "front" : "back";
  let run: Pt[] = [pts[0]];
  const flush = () => {
    if (run.length < 2) return;
    const d = run.map((p, idx) => `${idx === 0 ? "M" : "L"}${round1(p.x)} ${round1(p.y)}`).join("");
    out.push({
      kind: "path",
      layer: runLayer,
      d,
      stroke: opts.stroke,
      fill: "none",
      strokeWidth: opts.strokeWidth,
      opacity: round1(opts.opacity * (runLayer === "back" ? 0.48 : 0.96) * 100) / 100,
      dash: opts.dash,
      lineCap: "round",
    });
  };
  for (let i = 1; i < pts.length; i++) {
    const p = pts[i];
    const nextLayer: "back" | "front" = p.z >= 0 ? "front" : "back";
    if (nextLayer !== runLayer) {
      // Interpolate crossing point where z = 0 for a seamless seam around the silhouette.
      const prev = pts[i - 1];
      const alpha = prev.z === p.z ? 0.5 : clamp(-prev.z / (p.z - prev.z), 0, 1);
      const cross: Pt = { x: lerp(prev.x, p.x, alpha), y: lerp(prev.y, p.y, alpha), z: 0, frac: lerp(prev.frac, p.frac, alpha) };
      run.push(cross);
      flush();
      runLayer = nextLayer;
      run = [cross, p];
    } else {
      run.push(p);
    }
  }
  flush();
}

/** Position of a point on a tilted 3D orbit, returning projected 2D coords + depth layer. */
function orbitPoint(cx: number, cy: number, rx: number, ry: number, tilt: number, angle: number) {
  const cosT = Math.cos(tilt);
  const sinT = Math.sin(tilt);
  const lx = Math.cos(angle) * rx;
  const ly = Math.sin(angle) * ry;
  const z = Math.sin(angle);
  return {
    x: round1(cx + lx * cosT - ly * sinT),
    y: round1(cy + lx * sinT + ly * cosT),
    z,
    layer: (z >= 0 ? "front" : "back") as "back" | "front",
  };
}

/** Draw a 4-point star path centered at (cx, cy) with radius r. */
function starPath(cx: number, cy: number, r: number, rot = 0): string {
  const inner = r * 0.34;
  const pts: string[] = [];
  for (let i = 0; i < 8; i++) {
    const rad = i % 2 === 0 ? r : inner;
    const a = rot + (i * Math.PI) / 4;
    pts.push(`${i === 0 ? "M" : "L"}${round1(cx + Math.cos(a) * rad)} ${round1(cy + Math.sin(a) * rad)}`);
  }
  return pts.join("") + "Z";
}

/** Draw a plump heart path centered at (cx, cy) with scale s. */
function heartPath(cx: number, cy: number, s: number): string {
  const w = s;
  const h = s * 0.92;
  return (
    `M${round1(cx)} ${round1(cy + h * 0.65)}` +
    `C${round1(cx - w * 1.1)} ${round1(cy + h * 0.05)} ${round1(cx - w * 1.05)} ${round1(cy - h * 0.95)} ${round1(cx)} ${round1(cy - h * 0.28)}` +
    `C${round1(cx + w * 1.05)} ${round1(cy - h * 0.95)} ${round1(cx + w * 1.1)} ${round1(cy + h * 0.05)} ${round1(cx)} ${round1(cy + h * 0.65)}Z`
  );
}

/** Draw a droplet path centered at (cx, cy) with radius r. */
function dropPath(cx: number, cy: number, r: number): string {
  return (
    `M${round1(cx)} ${round1(cy - r * 1.45)}` +
    `C${round1(cx + r * 0.95)} ${round1(cy - r * 0.25)} ${round1(cx + r)} ${round1(cy + r * 0.7)} ${round1(cx)} ${round1(cy + r)}` +
    `C${round1(cx - r)} ${round1(cy + r * 0.7)} ${round1(cx - r * 0.95)} ${round1(cy - r * 0.25)} ${round1(cx)} ${round1(cy - r * 1.45)}Z`
  );
}

/**
 * Evaluate the exact animation frame for any Botkins AvatarState at time `elapsedMs`.
 * Pure & deterministic: safe to call in requestAnimationFrame, unit tests, or previews.
 */
export function sampleAvatarFrame(
  state: EngineAvatarState,
  elapsedMs: number,
  options: SampleOptions = {},
): AvatarFrame {
  const meta = STATE_META[state] ?? STATE_META.idle;
  const seed = options.seed ?? 0;
  const primary = meta.fxPrimary;
  const secondary = meta.fxSecondary;
  const spark = meta.fxSpark;
  const accent = options.accent ?? primary;

  if (options.reducedMotion) {
    return { pose: { ...NEUTRAL_POSE }, back: [], front: [], progress: 0, settled: true };
  }

  const ms = Math.max(0, elapsedMs);
  const isOnce = meta.mode === "once";
  const progress = isOnce ? clamp(ms / meta.durationMs, 0, 1) : ((ms % meta.durationMs) / meta.durationMs);
  const settled = isOnce && ms >= meta.durationMs;
  const theta = progress * TAU;
  const fx: FxPrimitive[] = [];
  const pose: AvatarPose = { ...NEUTRAL_POSE };

  switch (state) {
    case "idle": {
      // Gentle living breath (volume-preserving squash & stretch) + subtle organic gaze wander.
      const breath = Math.sin(theta);
      const sway = Math.sin(theta * 0.5 + (seed % 7));
      pose.ty = -2.4 * (0.5 - 0.5 * Math.cos(theta));
      pose.rot = 1.4 * Math.sin(theta);
      pose.scaleX = 1 - 0.022 * breath;
      pose.scaleY = 1 + 0.026 * breath;
      pose.eyeX = 3.2 * Math.sin(theta + 0.6) * (0.6 + 0.4 * sway);
      pose.eyeY = -1.2 * Math.sin(theta * 2);
      // Soft floating ambient dust motes behind the Botkin.
      for (let i = 0; i < 3; i++) {
        const p = (progress + i * 0.33 + (seed % 11) * 0.07) % 1;
        const fade = Math.sin(p * Math.PI);
        const angle = -0.6 + i * 2.1 + p * 0.7;
        const dist = 86 + Math.sin(p * Math.PI) * 14;
        fx.push({
          kind: "circle",
          layer: "back",
          cx: round1(128 + Math.cos(angle) * dist),
          cy: round1(126 + Math.sin(angle) * dist * 0.72 - p * 14),
          r: round1(2.2 + 1.6 * fade),
          fill: i === 1 ? secondary : accent,
          opacity: round1(0.32 * fade * 100) / 100,
        });
      }
      break;
    }

    case "listening": {
      // Attentive lean-in, bright perked eyes, expanding 3D acoustic soundwave arcs.
      const beat = Math.sin(theta);
      const pulse = Math.sin(theta * 2);
      pose.tx = -2.5 + 2.2 * beat;
      pose.ty = -3.8 - 2.2 * Math.abs(beat);
      pose.rot = -6.2 - 2.8 * beat;
      pose.scaleX = 1 - 0.03 * pulse;
      pose.scaleY = 1 + 0.036 * pulse;
      pose.eyeX = -2.5 + 1.8 * beat;
      pose.eyeY = -2.0;
      pose.eyeScaleY = 1.07;

      // Dual expanding acoustic wave arcs radiating from both sides (depth-sorted).
      for (let i = 0; i < 3; i++) {
        const w = (progress + i / 3) % 1;
        const fade = Math.sin(w * Math.PI);
        const radius = 78 + w * 40;
        const arcH = 26 + w * 22;
        const lx = round1(128 - radius);
        const rx = round1(128 + radius);
        const cy = 128;
        fx.push({
          kind: "path",
          layer: i === 0 ? "front" : "back",
          d: `M${round1(lx + 10)} ${round1(cy - arcH)}Q${lx - 6} ${cy} ${round1(lx + 10)} ${round1(cy + arcH)}`,
          stroke: i % 2 === 0 ? primary : secondary,
          fill: "none",
          strokeWidth: round1(4.2 - w * 2),
          opacity: round1(0.75 * fade * 100) / 100,
          lineCap: "round",
        });
        fx.push({
          kind: "path",
          layer: "back",
          d: `M${round1(rx - 10)} ${round1(cy - arcH)}Q${rx + 6} ${cy} ${round1(rx - 10)} ${round1(cy + arcH)}`,
          stroke: i % 2 === 0 ? secondary : primary,
          fill: "none",
          strokeWidth: round1(4.2 - w * 2),
          opacity: round1(0.68 * fade * 100) / 100,
          lineCap: "round",
        });
      }
      // Subtle tilted acoustic ring wrapping around.
      emitOrbitArc(fx, {
        cx: 128,
        cy: 136,
        rx: 108,
        ry: 32,
        tilt: -0.18,
        startAngle: theta,
        span: Math.PI * 1.15,
        stroke: secondary,
        strokeWidth: 3.4,
        opacity: 0.62,
        taper: true,
      });
      break;
    }

    case "talking": {
      // Lively vocal cadence: expressive double-beat bounce + kinetic equalizer arcs & warm halo.
      const syllable = Math.sin(theta * 2);
      const accentBeat = Math.sin(theta * 3);
      pose.tx = 2.4 * Math.sin(theta);
      pose.ty = -4.2 * Math.abs(syllable) - 1.2 * Math.max(0, accentBeat);
      pose.rot = 4.5 * Math.sin(theta);
      pose.scaleX = 1 - 0.048 * Math.abs(syllable) + 0.025 * Math.cos(theta * 2);
      pose.scaleY = 1 + 0.056 * Math.abs(syllable) - 0.02 * Math.cos(theta * 2);
      pose.eyeX = 2.8 * Math.sin(theta);
      pose.eyeY = -1.6 * Math.abs(syllable);
      pose.blush = 0.22;

      // Rhythmic voice-wave ribbon orbiting front-to-back.
      emitOrbitArc(fx, {
        cx: 128,
        cy: 144,
        rx: 108,
        ry: 30,
        tilt: 0.12 * Math.sin(theta),
        startAngle: theta * 1.2,
        span: Math.PI * 1.25,
        stroke: secondary,
        strokeWidth: 4.5,
        opacity: 0.78,
        taper: true,
      });
      // Expressive equalizer bars floating beside the upper-right cheek.
      for (let i = 0; i < 4; i++) {
        const amp = 8 + 14 * Math.abs(Math.sin(theta * 2 + i * 0.95));
        const bx = 204 + i * 10;
        const by = 68;
        fx.push({
          kind: "path",
          layer: "front",
          d: `M${bx} ${round1(by - amp * 0.5)}L${bx} ${round1(by + amp * 0.5)}`,
          stroke: i % 2 === 0 ? primary : secondary,
          fill: "none",
          strokeWidth: 4.4,
          opacity: 0.88,
          lineCap: "round",
        });
      }
      break;
    }

    case "thinking": {
      // Bloub-signature tilted 3D dual orbital comets + mulling gaze up-right + glowing thought motes!
      const mull = Math.sin(theta);
      pose.tx = 2.6 * mull;
      pose.ty = -5.2 + 2.8 * Math.sin(theta * 2);
      pose.rot = 5.5 + 3.2 * mull;
      pose.scaleX = 1 - 0.028 * Math.sin(theta * 2);
      pose.scaleY = 1 + 0.032 * Math.sin(theta * 2);
      pose.eyeX = 6.2 + 3.2 * Math.sin(theta * 0.5);
      pose.eyeY = -5.2 + 1.4 * Math.cos(theta);

      // Primary golden 3D comet wrapping behind and in front of the Botkin.
      emitOrbitArc(fx, {
        cx: 128,
        cy: 132,
        rx: 112,
        ry: 36,
        tilt: -0.34,
        startAngle: theta,
        span: Math.PI * 1.25,
        steps: 22,
        stroke: primary,
        strokeWidth: 5.4,
        opacity: 0.92,
        taper: true,
      });
      // Counter-tilted sky-blue 3D comet ring.
      emitOrbitArc(fx, {
        cx: 128,
        cy: 130,
        rx: 104,
        ry: 32,
        tilt: 0.42,
        startAngle: -theta + Math.PI,
        span: Math.PI * 0.95,
        steps: 18,
        stroke: secondary,
        strokeWidth: 4.2,
        opacity: 0.78,
        taper: true,
      });
      // Bright orbiting comet heads & floating thought sparks.
      const head1 = orbitPoint(128, 132, 112, 36, -0.34, theta + Math.PI * 1.25);
      fx.push({
        kind: "circle",
        layer: head1.layer,
        cx: head1.x,
        cy: head1.y,
        r: head1.layer === "front" ? 5.6 : 3.8,
        fill: spark,
        stroke: primary,
        strokeWidth: 2,
        opacity: head1.layer === "front" ? 0.98 : 0.65,
      });
      for (let i = 0; i < 3; i++) {
        const p = (progress + i * 0.33) % 1;
        const rise = easeOutCubic(p);
        const fade = Math.sin(p * Math.PI);
        fx.push({
          kind: "circle",
          layer: "front",
          cx: round1(188 + i * 11 + Math.sin(p * TAU) * 4),
          cy: round1(78 - rise * 46 - i * 8),
          r: round1(3.2 + i * 1.6),
          fill: i === 2 ? spark : primary,
          stroke: primary,
          strokeWidth: 1.4,
          opacity: round1(0.85 * fade * 100) / 100,
        });
      }
      break;
    }

    case "planning": {
      // Crisp rhythmic nod beats + 3 structured orbiting milestone nodes locking along a blueprint ring.
      const step3 = (progress * 3) % 1;
      const nod = Math.sin(step3 * Math.PI);
      pose.tx = 4.2 * Math.sin(theta);
      pose.ty = -3.4 * nod;
      pose.rot = 4.4 * Math.sin(theta);
      pose.scaleX = 1 + 0.025 * (1 - nod);
      pose.scaleY = 1 - 0.02 * (1 - nod) + 0.03 * nod;
      pose.eyeX = 5.5 * Math.sin(theta);
      pose.eyeY = -2.2 + 2.4 * nod;

      // Blueprint dashed 3D ring.
      emitOrbitArc(fx, {
        cx: 128,
        cy: 136,
        rx: 110,
        ry: 34,
        tilt: -0.22,
        startAngle: 0,
        span: TAU,
        steps: 28,
        stroke: primary,
        strokeWidth: 2.8,
        opacity: 0.55,
        dash: "6 7",
      });
      // Active sweeping progress ribbon.
      emitOrbitArc(fx, {
        cx: 128,
        cy: 136,
        rx: 110,
        ry: 34,
        tilt: -0.22,
        startAngle: theta,
        span: Math.PI * 0.85,
        steps: 18,
        stroke: secondary,
        strokeWidth: 5,
        opacity: 0.92,
        taper: true,
      });
      // 3 glowing milestone nodes orbiting in 3D depth.
      for (let i = 0; i < 3; i++) {
        const pt = orbitPoint(128, 136, 110, 34, -0.22, theta + (i * TAU) / 3);
        const pulse = 1 + 0.25 * Math.sin(theta * 3 - i * 2);
        fx.push({
          kind: "circle",
          layer: pt.layer,
          cx: pt.x,
          cy: pt.y,
          r: round1((pt.layer === "front" ? 6.4 : 4.2) * pulse),
          fill: i === 0 ? spark : secondary,
          stroke: primary,
          strokeWidth: 2,
          opacity: pt.layer === "front" ? 0.96 : 0.62,
        });
      }
      break;
    }

    case "browsing": {
      // Rapid darting left-to-right scanning eyes + high-speed cyan 3D data comets + search sweep!
      const sweep = Math.sin(theta);
      const dart = Math.tanh(Math.sin(theta * 2) * 2.6);
      pose.tx = 6.5 * sweep;
      pose.ty = -3.6 - 2.2 * Math.cos(theta * 2);
      pose.rot = 6.8 * sweep;
      pose.scaleX = 1 - 0.032 * Math.abs(sweep);
      pose.scaleY = 1 + 0.034 * Math.abs(sweep);
      pose.eyeX = 9.2 * dart;
      pose.eyeY = -1.6 + 2.2 * Math.sin(theta * 3);

      // Dual high-speed data-stream 3D comets.
      emitOrbitArc(fx, {
        cx: 128,
        cy: 130,
        rx: 114,
        ry: 38,
        tilt: 0.26,
        startAngle: theta * 2,
        span: Math.PI * 1.1,
        steps: 20,
        stroke: primary,
        strokeWidth: 5,
        opacity: 0.92,
        taper: true,
      });
      emitOrbitArc(fx, {
        cx: 128,
        cy: 138,
        rx: 108,
        ry: 30,
        tilt: -0.32,
        startAngle: -theta * 2 + 1.4,
        span: Math.PI * 0.9,
        steps: 18,
        stroke: secondary,
        strokeWidth: 4,
        opacity: 0.8,
        taper: true,
      });
      // Sweeping radar/scan spotlight glint across the top arc.
      const glintX = round1(128 + 84 * sweep);
      const glintY = round1(44 + 14 * Math.abs(sweep));
      fx.push({
        kind: "path",
        layer: "front",
        d: starPath(glintX, glintY, 9.5, theta),
        fill: spark,
        stroke: primary,
        strokeWidth: 1.6,
        opacity: 0.92,
      });
      break;
    }

    case "coding": {
      // Snappy rhythmic typing bounce + rapid left-to-right eye scan + rising syntax sparks!
      const tap = Math.abs(Math.sin(theta * 4));
      const lineScan = (progress * 2) % 1;
      pose.tx = 2.6 * Math.sin(theta * 2);
      pose.ty = 3.2 * tap - 2.6;
      pose.rot = 3.6 * Math.sin(theta * 2);
      pose.scaleX = 1 + 0.048 * tap;
      pose.scaleY = 1 - 0.044 * tap;
      pose.eyeX = lerp(-7.5, 7.5, easeOutCubic(lineScan));
      pose.eyeY = 1.8 - 1.2 * tap;

      // Orbiting warm terminal energy arc.
      emitOrbitArc(fx, {
        cx: 128,
        cy: 146,
        rx: 108,
        ry: 28,
        tilt: -0.14,
        startAngle: theta * 1.5,
        span: Math.PI * 1.05,
        steps: 18,
        stroke: primary,
        strokeWidth: 4.4,
        opacity: 0.82,
        taper: true,
      });
      // Rising glowing code glyphs & terminal sparks popping up around the Botkin!
      const glyphs = ["<", "/", ">", "{", "}"];
      for (let i = 0; i < 4; i++) {
        const p = (progress * 1.4 + i * 0.25) % 1;
        const fade = Math.sin(p * Math.PI);
        const side = i % 2 === 0 ? -1 : 1;
        const x = round1(128 + side * (62 + i * 10) + Math.sin(p * TAU + i) * 7);
        const y = round1(108 - easeOutCubic(p) * 76);
        fx.push({
          kind: "text",
          layer: i < 2 ? "front" : "back",
          x,
          y,
          text: glyphs[(i + Math.floor(seed)) % glyphs.length],
          fill: i % 2 === 0 ? primary : secondary,
          fontSize: 19,
          opacity: round1(0.92 * fade * 100) / 100,
          rot: side * (12 * (1 - p)),
        });
      }
      break;
    }

    case "working": {
      // High-energy upbeat groove + counter-rotating 3D orbital energy rings + spiraling work-sparks!
      const hop = Math.abs(Math.sin(theta * 2));
      pose.tx = 4.0 * Math.sin(theta);
      pose.ty = -8.5 * hop;
      pose.rot = 5.8 * Math.sin(theta);
      pose.scaleX = 1 - 0.055 * hop + 0.045 * (1 - hop);
      pose.scaleY = 1 + 0.065 * hop - 0.04 * (1 - hop);
      pose.eyeX = 4.2 * Math.sin(theta);
      pose.eyeY = -2.4 * hop;

      // Counter-rotating 3D orbital ribbons (bloub-style!).
      emitOrbitArc(fx, {
        cx: 128,
        cy: 132,
        rx: 112,
        ry: 38,
        tilt: -0.45,
        startAngle: theta,
        span: Math.PI * 1.3,
        steps: 22,
        stroke: primary,
        strokeWidth: 5.4,
        opacity: 0.94,
        taper: true,
      });
      emitOrbitArc(fx, {
        cx: 128,
        cy: 134,
        rx: 112,
        ry: 38,
        tilt: 0.45,
        startAngle: -theta + 0.8,
        span: Math.PI * 1.2,
        steps: 22,
        stroke: secondary,
        strokeWidth: 4.8,
        opacity: 0.86,
        taper: true,
      });
      // Spiraling spark particles orbiting both front & back.
      for (let i = 0; i < 4; i++) {
        const pt = orbitPoint(128, 132, 114, 40, i % 2 === 0 ? -0.45 : 0.45, theta + (i * TAU) / 4);
        fx.push({
          kind: "path",
          layer: pt.layer,
          d: starPath(pt.x, pt.y, pt.layer === "front" ? 7.5 : 5, theta * 2 + i),
          fill: spark,
          stroke: primary,
          strokeWidth: 1.4,
          opacity: pt.layer === "front" ? 0.96 : 0.58,
        });
      }
      break;
    }

    case "retrying": {
      // Determined elastic wind-up & spin-tug + fast 3D comet lasso!
      const tug = Math.sin(theta * 2);
      const brace = Math.cos(theta);
      pose.tx = -4.5 * Math.sin(theta);
      pose.ty = -3.8 * Math.abs(tug) + 1.5;
      pose.rot = -8.2 * Math.sin(theta);
      pose.scaleX = 1 + 0.055 * brace;
      pose.scaleY = 1 - 0.048 * brace;
      pose.eyeX = -4.0 * Math.sin(theta);
      pose.eyeY = 1.0;
      pose.eyeScaleY = 0.86;

      // Fast double-headed 3D retry lasso wrapping around the Botkin.
      for (let k = 0; k < 2; k++) {
        const start = theta * 2 + k * Math.PI;
        emitOrbitArc(fx, {
          cx: 128,
          cy: 132,
          rx: 112,
          ry: 36,
          tilt: -0.28,
          startAngle: start,
          span: Math.PI * 0.78,
          steps: 18,
          stroke: k === 0 ? primary : secondary,
          strokeWidth: 5.6,
          opacity: 0.94,
          taper: true,
        });
        const tip = orbitPoint(128, 132, 112, 36, -0.28, start + Math.PI * 0.78);
        fx.push({
          kind: "circle",
          layer: tip.layer,
          cx: tip.x,
          cy: tip.y,
          r: tip.layer === "front" ? 5.8 : 4,
          fill: spark,
          stroke: primary,
          strokeWidth: 2,
          opacity: tip.layer === "front" ? 0.98 : 0.6,
        });
      }
      break;
    }

    case "needs-input": {
      // Eager friendly attention hop + curious tilt + pulsing golden beacon & bouncing '?'!
      const hopWindow = smoothstep(0.05, 0.28, progress) * (1 - smoothstep(0.28, 0.52, progress));
      const hop = Math.sin(hopWindow * Math.PI);
      const tilt = Math.sin(theta);
      pose.ty = -11 * hop - 1.5 * Math.abs(tilt);
      pose.rot = -7.5 * hop - 3.5 * tilt;
      pose.scaleX = 1 - 0.065 * hop;
      pose.scaleY = 1 + 0.075 * hop;
      pose.eyeX = -2.2 * tilt;
      pose.eyeY = -2.8 * hop;
      pose.eyeScaleX = 1 + 0.08 * hop;
      pose.eyeScaleY = 1 + 0.1 * hop;

      // Expanding golden attention ring behind the Botkin.
      const ringW = (progress * 1.5) % 1;
      const ringFade = 1 - ringW;
      fx.push({
        kind: "circle",
        layer: "back",
        cx: 128,
        cy: 132,
        r: round1(78 + ringW * 42),
        fill: "none",
        stroke: secondary,
        strokeWidth: round1(5 * ringFade + 1.5),
        opacity: round1(0.75 * ringFade * 100) / 100,
      });
      // Friendly floating '?' bobbing above upper-right.
      const qy = round1(52 - 12 * hop - 4 * Math.sin(theta * 2));
      fx.push({
        kind: "text",
        layer: "front",
        x: 204,
        y: qy,
        text: "?",
        fill: primary,
        fontSize: 34,
        opacity: round1((0.78 + 0.22 * hop) * 100) / 100,
        rot: round1(10 * Math.sin(theta * 2)),
      });
      break;
    }

    case "waiting": {
      // Polite expectant sway + gentle glance + warm breathing ping halo.
      const sway = Math.sin(theta);
      pose.tx = 3.2 * sway;
      pose.ty = -3.0 * Math.abs(sway);
      pose.rot = -4.2 * sway;
      pose.scaleX = 1 - 0.025 * Math.cos(theta);
      pose.scaleY = 1 + 0.028 * Math.cos(theta);
      pose.eyeX = 4.8 * Math.sin(theta * 0.5);
      pose.eyeY = -1.6;

      const ping = progress;
      fx.push({
        kind: "circle",
        layer: "back",
        cx: 128,
        cy: 132,
        r: round1(82 + ping * 36),
        fill: "none",
        stroke: primary,
        strokeWidth: round1(4 * (1 - ping) + 1.2),
        opacity: round1(0.62 * Math.sin(ping * Math.PI) * 100) / 100,
      });
      // Three polite waiting dots floating gently at the top.
      for (let i = 0; i < 3; i++) {
        const bounce = Math.max(0, Math.sin(theta * 2 - i * 0.75));
        fx.push({
          kind: "circle",
          layer: "front",
          cx: 108 + i * 20,
          cy: round1(32 - bounce * 10),
          r: round1(4.2 + bounce * 1.6),
          fill: i === 1 ? secondary : primary,
          opacity: round1((0.5 + 0.45 * bounce) * 100) / 100,
        });
      }
      break;
    }

    case "pending": {
      // Calm slow float + 3D orbital hourglass sweep arc + drifting time motes.
      const drift = Math.sin(theta);
      pose.ty = 3.2 * drift;
      pose.rot = -2.4 * Math.sin(theta * 0.5);
      pose.scaleX = 1 + 0.024 * drift;
      pose.scaleY = 1 - 0.026 * drift;
      pose.eyeY = 1.8 * drift;

      emitOrbitArc(fx, {
        cx: 128,
        cy: 136,
        rx: 106,
        ry: 30,
        tilt: 0.16,
        startAngle: theta,
        span: Math.PI * 1.0,
        steps: 18,
        stroke: primary,
        strokeWidth: 4,
        opacity: 0.68,
        taper: true,
      });
      const mote = orbitPoint(128, 136, 106, 30, 0.16, theta + Math.PI);
      fx.push({
        kind: "circle",
        layer: mote.layer,
        cx: mote.x,
        cy: mote.y,
        r: mote.layer === "front" ? 5 : 3.5,
        fill: spark,
        stroke: secondary,
        strokeWidth: 1.8,
        opacity: mote.layer === "front" ? 0.9 : 0.55,
      });
      break;
    }

    case "sleeping": {
      // Deep cozy slow breathing squash-stretch + relaxed slump + rising dreamy Z · z · z bubbles!
      const inhale = 0.5 - 0.5 * Math.cos(theta);
      pose.ty = 5.5 - 4.2 * inhale;
      pose.rot = -4.5 + 2.2 * inhale;
      pose.scaleX = 1.045 - 0.065 * inhale;
      pose.scaleY = 0.945 + 0.08 * inhale;
      pose.eyeY = 2.5;

      // Soft twilight halo breathing gently behind the Botkin.
      fx.push({
        kind: "circle",
        layer: "back",
        cx: 128,
        cy: 134,
        r: round1(84 + 12 * inhale),
        fill: primary,
        opacity: round1((0.12 + 0.08 * inhale) * 100) / 100,
      });
      // Rising dreamy Z · z · z letters drifting upward & fading!
      const zs = ["z", "Z", "z"];
      for (let i = 0; i < 3; i++) {
        const p = (progress + i / 3) % 1;
        const fade = Math.sin(p * Math.PI);
        fx.push({
          kind: "text",
          layer: "front",
          x: round1(178 + i * 10 + Math.sin(p * TAU) * 8 + p * 22),
          y: round1(104 - p * 74),
          text: zs[i],
          fill: i === 1 ? primary : secondary,
          fontSize: round1(16 + p * 14),
          opacity: round1(0.92 * fade * 100) / 100,
          rot: round1(-10 + 18 * Math.sin(p * Math.PI)),
        });
      }
      break;
    }

    case "completed": {
      // Anticipation crouch (0..0.16) -> joyful spring leap (0.16..0.52) -> squash landing (0.52..0.76) -> proud settle!
      let ty = 0;
      let sx = 1;
      let sy = 1;
      let rot = 0;
      if (progress < 0.16) {
        const u = smoothstep(0, 0.16, progress);
        ty = 8 * u;
        sx = 1 + 0.12 * u;
        sy = 1 - 0.11 * u;
        rot = -3 * u;
      } else if (progress < 0.52) {
        const u = (progress - 0.16) / 0.36;
        const arc = Math.sin(u * Math.PI);
        ty = 8 * (1 - u) - 24 * arc;
        sx = 1 - 0.11 * arc;
        sy = 1 + 0.14 * arc;
        rot = -6 * Math.sin(u * TAU);
      } else if (progress < 0.76) {
        const u = (progress - 0.52) / 0.24;
        const squish = Math.sin(u * Math.PI);
        ty = 5.5 * squish;
        sx = 1 + 0.09 * squish;
        sy = 1 - 0.08 * squish;
        rot = 3 * squish;
      } else {
        const u = (progress - 0.76) / 0.24;
        const bounce = Math.sin(u * Math.PI) * 0.35;
        ty = -4 * bounce;
        sx = 1 - 0.02 * bounce;
        sy = 1 + 0.025 * bounce;
      }
      pose.ty = ty;
      pose.scaleX = sx;
      pose.scaleY = sy;
      pose.rot = rot;
      pose.blush = 0.42 * (1 - smoothstep(0.82, 1, progress));

      // Celebratory shockwave ring + 3D confetti & star burst!
      if (progress > 0.12 && progress < 0.96) {
        const b = clamp((progress - 0.12) / 0.84, 0, 1);
        const burstEase = easeOutCubic(b);
        const fade = 1 - smoothstep(0.55, 1, b);
        fx.push({
          kind: "circle",
          layer: "back",
          cx: 128,
          cy: 124,
          r: round1(48 + burstEase * 72),
          fill: "none",
          stroke: primary,
          strokeWidth: round1(6 * (1 - b) + 1),
          opacity: round1(0.72 * fade * 100) / 100,
        });
        const colors = [primary, secondary, spark, accent];
        for (let i = 0; i < 10; i++) {
          const angle = (i / 10) * TAU - Math.PI / 2 + (seed % 5) * 0.12;
          const dist = 32 + burstEase * (74 + (i % 3) * 14);
          const gravity = b * b * 24;
          const px = round1(128 + Math.cos(angle) * dist);
          const py = round1(118 + Math.sin(angle) * dist * 0.88 + gravity);
          const layer: "back" | "front" = i % 3 === 0 ? "back" : "front";
          if (i % 2 === 0) {
            fx.push({
              kind: "path",
              layer,
              d: starPath(px, py, round1((8.5 - b * 3) * (layer === "front" ? 1 : 0.8)), b * 3 + i),
              fill: colors[i % colors.length],
              opacity: round1(0.95 * fade * 100) / 100,
            });
          } else {
            fx.push({
              kind: "circle",
              layer,
              cx: px,
              cy: py,
              r: round1(4.8 - b * 2.2),
              fill: colors[i % colors.length],
              opacity: round1(0.92 * fade * 100) / 100,
            });
          }
        }
      }
      break;
    }

    case "happy": {
      // Joyful double-hop dance + radiant warm sunbeam sparkles + rosy cheek glow!
      const hop1 = Math.sin(clamp(progress / 0.45, 0, 1) * Math.PI);
      const hop2 = Math.sin(clamp((progress - 0.42) / 0.45, 0, 1) * Math.PI);
      const hop = Math.max(hop1, hop2 * 0.82);
      pose.ty = -18 * hop;
      pose.rot = 8 * Math.sin(progress * TAU * 1.5) * (1 - progress * 0.35);
      pose.scaleX = 1 - 0.09 * hop;
      pose.scaleY = 1 + 0.11 * hop;
      pose.blush = 0.55 * (1 - smoothstep(0.85, 1, progress));

      if (progress < 0.96) {
        const fade = Math.sin(clamp(progress / 0.96, 0, 1) * Math.PI);
        // Radiant sunburst rays behind the head.
        for (let i = 0; i < 8; i++) {
          const a = (i / 8) * TAU + progress * 0.9;
          const r0 = 76;
          const r1 = 96 + 18 * fade;
          fx.push({
            kind: "path",
            layer: "back",
            d: `M${round1(128 + Math.cos(a) * r0)} ${round1(126 + Math.sin(a) * r0)}L${round1(128 + Math.cos(a) * r1)} ${round1(126 + Math.sin(a) * r1)}`,
            stroke: i % 2 === 0 ? primary : secondary,
            fill: "none",
            strokeWidth: 4.4,
            opacity: round1(0.78 * fade * 100) / 100,
            lineCap: "round",
          });
        }
        // Shimmering foreground stars.
        for (let i = 0; i < 5; i++) {
          const a = -2.4 + i * 1.15;
          const dist = 66 + easeOutCubic(progress) * 42;
          fx.push({
            kind: "path",
            layer: "front",
            d: starPath(round1(128 + Math.cos(a) * dist), round1(106 + Math.sin(a) * dist * 0.75 - progress * 16), 8.2 * fade + 1.5, progress * 3 + i),
            fill: i % 2 === 0 ? primary : spark,
            opacity: round1(0.95 * fade * 100) / 100,
          });
        }
      }
      break;
    }

    case "error": {
      // Startled recoil + rapid damped horizontal buzz shake + crackling crimson shockwave & sparks!
      const decay = Math.exp(-progress * 3.8);
      const buzz = Math.sin(progress * TAU * 4.5) * decay;
      const recoil = Math.sin(clamp(progress / 0.28, 0, 1) * Math.PI);
      pose.tx = 13 * buzz;
      pose.ty = -5 * recoil + 3.5 * Math.sin(progress * Math.PI) * (1 - recoil);
      pose.rot = 9.5 * buzz;
      pose.scaleX = 1 + 0.08 * recoil - 0.04 * Math.abs(buzz);
      pose.scaleY = 1 - 0.07 * recoil + 0.04 * Math.abs(buzz);
      pose.eyeX = 4.5 * buzz;
      pose.eyeScaleX = 1 + 0.14 * decay;
      pose.eyeScaleY = 1 + 0.14 * decay;

      if (progress < 0.92) {
        const b = clamp(progress / 0.92, 0, 1);
        const fade = 1 - smoothstep(0.45, 1, b);
        fx.push({
          kind: "circle",
          layer: "back",
          cx: 128,
          cy: 130,
          r: round1(64 + easeOutCubic(b) * 56),
          fill: "none",
          stroke: primary,
          strokeWidth: round1(6.5 * (1 - b) + 1),
          opacity: round1(0.84 * fade * 100) / 100,
        });
        // Crackling electric zig-zag zaps!
        const zaps = [
          [56, 62, 42, 46, 52, 40, 34, 24],
          [202, 58, 216, 44, 206, 36, 224, 22],
          [48, 174, 30, 168, 38, 158, 22, 150],
        ];
        for (let i = 0; i < zaps.length; i++) {
          const z = zaps[i];
          const jitter = (i % 2 === 0 ? 1 : -1) * 4 * buzz;
          fx.push({
            kind: "path",
            layer: "front",
            d: `M${round1(z[0] + jitter)} ${z[1]}L${round1(z[2] + jitter)} ${z[3]}L${round1(z[4] + jitter)} ${z[5]}L${round1(z[6] + jitter)} ${z[7]}`,
            stroke: i === 1 ? secondary : primary,
            fill: "none",
            strokeWidth: 4.4,
            opacity: round1(0.95 * fade * 100) / 100,
            lineCap: "round",
          });
        }
      }
      break;
    }

    case "like": {
      // Snappy cool nod -> buoyant pop -> golden thumbs-up / star burst shimmer!
      let ty = 0;
      let rot = 0;
      let sx = 1;
      let sy = 1;
      if (progress < 0.25) {
        const u = smoothstep(0, 0.25, progress);
        ty = 7 * u;
        rot = 7 * u;
        sx = 1 + 0.08 * u;
        sy = 1 - 0.08 * u;
      } else if (progress < 0.68) {
        const u = (progress - 0.25) / 0.43;
        const arc = Math.sin(u * Math.PI);
        ty = -14 * arc;
        rot = -8 * arc;
        sx = 1 - 0.07 * arc;
        sy = 1 + 0.09 * arc;
      } else {
        const u = (progress - 0.68) / 0.32;
        const settle = Math.sin(u * Math.PI) * 0.3;
        ty = 3 * settle;
        rot = 2 * settle;
      }
      pose.ty = ty;
      pose.rot = rot;
      pose.scaleX = sx;
      pose.scaleY = sy;
      pose.blush = 0.28 * (1 - smoothstep(0.75, 1, progress));

      if (progress > 0.14 && progress < 0.96) {
        const b = clamp((progress - 0.14) / 0.82, 0, 1);
        const fade = 1 - smoothstep(0.55, 1, b);
        for (let i = 0; i < 6; i++) {
          const a = -Math.PI * 0.9 + (i / 5) * Math.PI * 0.9;
          const dist = 62 + easeOutCubic(b) * 48;
          fx.push({
            kind: "path",
            layer: i % 2 === 0 ? "front" : "back",
            d: starPath(round1(128 + Math.cos(a) * dist), round1(112 + Math.sin(a) * dist - b * 12), round1(9 - b * 4), b * 2.4 + i),
            fill: i % 2 === 0 ? primary : secondary,
            opacity: round1(0.95 * fade * 100) / 100,
          });
        }
      }
      break;
    }

    case "love": {
      // Dreamy heartbeat double-pulse ("lub-dub") + 3D spiraling rising hearts wrapping front & back + warm blush!
      const lub = Math.sin(clamp(progress / 0.26, 0, 1) * Math.PI);
      const dub = Math.sin(clamp((progress - 0.24) / 0.28, 0, 1) * Math.PI) * 0.78;
      const beat = Math.max(lub, dub);
      const sway = Math.sin(progress * TAU) * (1 - progress * 0.4);
      pose.ty = -9.5 * beat - 4 * Math.sin(progress * Math.PI);
      pose.rot = -7.5 * sway;
      pose.scaleX = 1 + 0.085 * beat;
      pose.scaleY = 1 + 0.095 * beat;
      pose.blush = 0.7 * (1 - smoothstep(0.84, 1, progress));

      // Warm rosy aura behind the Botkin.
      if (progress < 0.96) {
        const auraFade = Math.sin(clamp(progress / 0.96, 0, 1) * Math.PI);
        fx.push({
          kind: "circle",
          layer: "back",
          cx: 128,
          cy: 128,
          r: round1(84 + 24 * beat),
          fill: secondary,
          opacity: round1(0.24 * auraFade * 100) / 100,
        });
        // Spiraling 3D rising hearts wrapping front & back!
        for (let i = 0; i < 6; i++) {
          const p = clamp((progress - i * 0.08) / 0.72, 0, 1);
          if (p <= 0 || p >= 1) continue;
          const fade = Math.sin(p * Math.PI);
          const angle = i * 1.15 + p * 3.8;
          const pt = orbitPoint(128, 146 - easeOutCubic(p) * 108, 92 + i * 4, 26, -0.15, angle);
          fx.push({
            kind: "path",
            layer: pt.layer,
            d: heartPath(pt.x, pt.y, round1((8.5 + (i % 2) * 3) * (0.65 + 0.35 * fade))),
            fill: i % 2 === 0 ? primary : secondary,
            stroke: spark,
            strokeWidth: 1.2,
            opacity: round1(0.95 * fade * 100) / 100,
          });
        }
      }
      break;
    }

    case "laugh": {
      // Infectious triple belly-laugh bounce with squash-stretch giggles + mirth arcs & popping stars!
      const giggle = Math.abs(Math.sin(progress * Math.PI * 3.5)) * (1 - progress * 0.25);
      const tilt = Math.sin(progress * Math.PI * 3.5) * (1 - progress * 0.2);
      pose.ty = -14 * giggle + 3 * (1 - giggle);
      pose.rot = 8.5 * tilt;
      pose.scaleX = 1 - 0.08 * giggle + 0.07 * (1 - giggle) * (1 - progress);
      pose.scaleY = 1 + 0.1 * giggle - 0.06 * (1 - giggle) * (1 - progress);
      pose.blush = 0.52 * (1 - smoothstep(0.84, 1, progress));

      if (progress < 0.94) {
        const fade = Math.sin(clamp(progress / 0.94, 0, 1) * Math.PI);
        // Joyful comic mirth lines popping near cheeks/crown.
        const lines = [
          [56, 78, 36, 62],
          [48, 108, 26, 104],
          [200, 78, 220, 62],
          [208, 108, 230, 104],
        ];
        for (let i = 0; i < lines.length; i++) {
          const [x1, y1, x2, y2] = lines[i];
          const pop = 1 + 0.18 * giggle;
          fx.push({
            kind: "path",
            layer: "front",
            d: `M${x1} ${y1}L${round1(x1 + (x2 - x1) * pop)} ${round1(y1 + (y2 - y1) * pop)}`,
            stroke: i % 2 === 0 ? primary : secondary,
            fill: "none",
            strokeWidth: 4.6,
            opacity: round1(0.88 * fade * 100) / 100,
            lineCap: "round",
          });
        }
        for (let i = 0; i < 4; i++) {
          const p = clamp((progress - i * 0.09) / 0.72, 0, 1);
          if (p <= 0 || p >= 1) continue;
          const sf = Math.sin(p * Math.PI);
          const side = i % 2 === 0 ? -1 : 1;
          fx.push({
            kind: "path",
            layer: "front",
            d: starPath(round1(128 + side * (62 + p * 42)), round1(84 - p * 48 + i * 8), 8.5 * sf + 1, p * 4),
            fill: i % 2 === 0 ? primary : spark,
            opacity: round1(0.95 * sf * 100) / 100,
          });
        }
      }
      break;
    }

    case "sad": {
      // Heavy exhale slump & drooping tilt + shimmering falling teardrops & soft rain motes!
      const slump = smoothstep(0, 0.35, progress);
      const sigh = Math.sin(progress * Math.PI);
      pose.ty = 8.5 * slump + 2.5 * sigh;
      pose.rot = -8.5 * slump - 2 * Math.sin(progress * TAU * 0.75) * slump;
      pose.scaleX = 1 + 0.055 * slump;
      pose.scaleY = 1 - 0.065 * slump;
      pose.eyeY = 3.5 * slump;

      if (progress < 0.96) {
        // Soft moody mist behind the Botkin.
        const mistFade = Math.sin(clamp(progress / 0.96, 0, 1) * Math.PI);
        fx.push({
          kind: "circle",
          layer: "back",
          cx: 128,
          cy: 120,
          r: 86,
          fill: primary,
          opacity: round1(0.14 * mistFade * 100) / 100,
        });
        // Falling shimmering teardrops & rain motes!
        const drops = [
          { x: 76, y0: 98, delay: 0.06, r: 6.2, layer: "front" as const },
          { x: 184, y0: 94, delay: 0.22, r: 5.8, layer: "front" as const },
          { x: 52, y0: 52, delay: 0.14, r: 4.4, layer: "back" as const },
          { x: 204, y0: 48, delay: 0.32, r: 4.6, layer: "back" as const },
        ];
        for (const d of drops) {
          const p = clamp((progress - d.delay) / 0.65, 0, 1);
          if (p <= 0 || p >= 1) continue;
          const df = Math.sin(p * Math.PI);
          fx.push({
            kind: "path",
            layer: d.layer,
            d: dropPath(d.x, round1(d.y0 + p * p * 116), d.r),
            fill: d.layer === "front" ? secondary : primary,
            stroke: spark,
            strokeWidth: 1.2,
            opacity: round1(0.92 * df * 100) / 100,
          });
        }
      }
      break;
    }

    case "wave": {
      // Friendly hello hop + enthusiastic side-to-side wave sway + shimmering greeting arcs & stars!
      const env = Math.sin(clamp(progress / 0.94, 0, 1) * Math.PI);
      const sway = Math.sin(progress * Math.PI * 4.5) * env;
      const hop = Math.sin(clamp(progress / 0.42, 0, 1) * Math.PI);
      pose.tx = 6.5 * sway;
      pose.ty = -14 * hop - 3 * Math.abs(sway);
      pose.rot = 11.5 * sway;
      pose.scaleX = 1 - 0.065 * hop + 0.03 * Math.abs(sway);
      pose.scaleY = 1 + 0.08 * hop - 0.025 * Math.abs(sway);
      pose.eyeX = 4.5 * sway;
      pose.eyeY = -2.2 * hop;
      pose.blush = 0.46 * env;

      if (progress < 0.95) {
        const fade = Math.sin(clamp(progress / 0.95, 0, 1) * Math.PI);
        // Warm greeting halo behind the Botkin.
        fx.push({
          kind: "circle",
          layer: "back",
          cx: 128,
          cy: 128,
          r: round1(66 + easeOutCubic(progress) * 48),
          fill: "none",
          stroke: secondary,
          strokeWidth: round1(5 * (1 - progress * 0.7) + 1.2),
          opacity: round1(0.68 * fade * 100) / 100,
        });
        // Concentric animated waving arcs sweeping on the upper right!
        const wag = Math.sin(progress * Math.PI * 6) * 8;
        for (let i = 0; i < 3; i++) {
          const offset = i * 14;
          const x0 = round1(194 + offset * 0.55);
          const y0 = round1(52 + offset * 0.45 + wag * (0.4 + i * 0.2));
          const cx = round1(214 + offset * 0.75);
          const cy = round1(76 + offset * 0.45 + wag * (0.4 + i * 0.2));
          const x1 = round1(198 + offset * 0.55);
          const y1 = round1(104 + offset * 0.4 + wag * (0.4 + i * 0.2));
          fx.push({
            kind: "path",
            layer: "front",
            d: `M${x0} ${y0}Q${cx} ${cy} ${x1} ${y1}`,
            stroke: i === 1 ? secondary : primary,
            fill: "none",
            strokeWidth: round1(5.2 - i * 0.9),
            opacity: round1((0.92 - i * 0.16) * fade * 100) / 100,
            lineCap: "round",
          });
        }
        // Twinkling welcome sparkles around the crown.
        for (let i = 0; i < 4; i++) {
          const p = clamp((progress - i * 0.08) / 0.76, 0, 1);
          if (p <= 0 || p >= 1) continue;
          const sf = Math.sin(p * Math.PI);
          const angle = -2.55 + i * 0.72;
          const dist = 74 + easeOutCubic(p) * 34;
          fx.push({
            kind: "path",
            layer: i % 2 === 0 ? "front" : "back",
            d: starPath(round1(128 + Math.cos(angle) * dist), round1(112 + Math.sin(angle) * dist - p * 14), round1(7.8 * sf + 1.4), p * 3 + i),
            fill: i % 2 === 0 ? primary : spark,
            opacity: round1(0.94 * sf * 100) / 100,
          });
        }
      }
      break;
    }
  }

  const back: FxPrimitive[] = [];
  const front: FxPrimitive[] = [];
  for (const item of fx) {
    if (item.layer === "back") back.push(item);
    else front.push(item);
  }

  return { pose, back, front, progress, settled };
}

/** Deterministic integer seed from a character name. */
export function seedFromName(name: string): number {
  let h = 7;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return h;
}
