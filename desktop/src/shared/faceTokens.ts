// Face's design tokens for both apps: type, spacing, corners, target sizes and the color roles a
// bot's accent becomes in light, dark, high contrast and reduced transparency (Face spec pages 35,
// 36 and 39; the kit's source/tokens.json). Pure, with no React, DOM or native APIs.
//
// The desktop reads the roles as CSS variables (src/face/faceTokens.css); the phone calls faceRoles
// through useFaceRoles (mobile/src/features/face/tokens.ts). Timings are FACE_MOTION in face.ts.
import { contrast, mix, type FaceColors } from "./face.ts";

/* ------------------------------------------------------------------ type, space, size */

/** The product's display family. System text and the person's own font choice stay for long prose. */
export const FACE_FAMILY = "Gabarito";

/** Size, line height and weight in logical units, before the person's text size applies. */
export const FACE_TYPE = {
  /** A bot's name on its band. `faceDisplay` scales it with the band. */
  display: { size: 56, line: 54, weight: 800, tracking: -0.045 },
  /** A page or sheet title. */
  title: { size: 32, line: 34, weight: 760, tracking: -0.035 },
  /** Assistant prose. */
  read: { size: 17, line: 24, weight: 450, tracking: 0 },
  /** A label, a state or a caption. Use tabular figures for limits and durations. */
  label: { size: 14, line: 18, weight: 520, tracking: 0 },
  /** A place in the menu. */
  menu: { size: 22, line: 28, weight: 600, tracking: -0.01 },
} as const;

/**
 * Letter spacing in logical units for the size in use. A style's tight spacing is made for large type:
 * under 30 points it is never tighter than -0.02 em, or the letters run into each other.
 */
export const faceTracking = (size: number, tracking: number) => size * (size < 30 ? Math.max(tracking, -0.02) : tracking);

/** The smallest and largest a name is drawn on a band. */
export const FACE_DISPLAY_RANGE = { min: 34, max: 86 } as const;

export const FACE_SPACE = [4, 8, 12, 16, 20, 24, 32, 48, 64] as const;

export const FACE_RADIUS = { bubble: 24, card: 22, sheet: 32, pill: 999 } as const;

/** The least a control's target may measure on each side. An icon can be smaller inside it. */
export const FACE_TARGET = { ios: 44, android: 48, pointer: 32 } as const;

/* ------------------------------------------------------------------ color roles */

export type FaceMode = {
  dark: boolean;
  /** The person asked for more contrast: text at 7:1, controls at 4.5:1 and no tinted base. */
  contrast?: boolean;
  /** The person asked for less transparency: glass becomes a solid surface. */
  opaque?: boolean;
};

export type FaceRoles = {
  /** The page: the bot's ambient wash. */
  base: string;
  /** A card, sheet or menu on the page. */
  surface: string;
  /** A control floating over content. Solid with reduced transparency or more contrast. */
  glass: string;
  /** Text. */
  ink: string;
  /** Quiet text, still readable at 4.5:1 or better on base and surface. */
  muted: string;
  /** A decorative divider. Never the only edge of a control. */
  hairline: string;
  /** A control's edge or an essential icon: 3:1 or better on base and surface. */
  boundary: string;
  /** The keyboard focus ring: 3:1 or better on base and surface. On a band, use the band's ink. */
  focus: string;
  /** The bot's color as a mark or fill edge, darkened or lightened until it reads at 3:1. */
  accent: string;
  /** The bot's color as text: 4.5:1 or better. */
  accentText: string;
  /** A filled button and its label. */
  solid: string;
  inverse: string;
  /** A selected row or quiet fill, about half the accent, and its text. */
  selection: string;
  onSelection: string;
  /** The person's own message and its text. */
  bubble: string;
  onBubble: string;
  /** Send in the bot's chat: a darker shade of its color under white in light, a lighter one under a dark icon in dark. */
  send: string;
  onSend: string;
};

/** What each role must reach, as [role, the colors it is drawn on, ratio, ratio with more contrast]. */
export const FACE_CONTRAST: readonly [keyof FaceRoles, readonly (keyof FaceRoles)[], number, number][] = [
  ["ink", ["base", "surface"], 4.5, 7],
  ["muted", ["base", "surface"], 4.5, 7],
  ["accentText", ["base", "surface"], 4.5, 7],
  ["boundary", ["base", "surface"], 3, 4.5],
  ["accent", ["base", "surface"], 3, 4.5],
  ["focus", ["base", "surface"], 3, 4.5],
  ["inverse", ["solid"], 4.5, 7],
  ["onSelection", ["selection"], 4.5, 7],
  ["onBubble", ["bubble"], 4.5, 7],
  ["onSend", ["send"], 4.5, 7],
];

/** `color` moved toward `end` only as far as it needs to reach `ratio` on every background. */
export function readable(color: string, on: readonly string[], ratio: number, end: string): string {
  for (let step = 0; step < 20; step++) {
    const next = mix(color, end, step / 20);
    if (on.every((bg) => contrast(next, bg) >= ratio)) return next;
  }
  return end;
}

/** How solid glass is before the blur. */
const GLASS = 0.89;
/** Text on a bot's band: its own ink, or a stronger one at 7:1 when the person asks for more contrast. */
export const bandInk = ({ fill, ink }: Pick<FaceColors, "fill" | "ink">, more: boolean) =>
  more ? readable(ink, [fill], 7, contrast("#000000", fill) > contrast("#ffffff", fill) ? "#000000" : "#ffffff") : ink;

/** Send's circle and its icon in a bot's chat. The shade moves until the icon reads on it. */
export function sendColors({ fill, ink }: Pick<FaceColors, "fill" | "ink">, dark: boolean, more = false): { send: string; onSend: string } {
  const ratio = more ? 7 : 4.5;
  if (!dark) return { send: readable(mix(fill, "#000000", 0.3), ["#ffffff"], ratio, "#000000"), onSend: "#ffffff" };
  const send = mix(fill, "#ffffff", 0.3);
  return { send, onSend: readable(ink, [send], ratio, "#000000") };
}

const alpha = (hex: string, amount: number) => hex + Math.round(amount * 255).toString(16).padStart(2, "0");

/**
 * The roles for one bot's colors in one mode. Every pair in FACE_CONTRAST holds for any accent,
 * and what is drawn on surface also holds on glass whatever scrolls under it.
 */
export function faceRoles(colors: Pick<FaceColors, "fill" | "ink" | "wash" | "washDark">, { dark, contrast: more = false, opaque = false }: FaceMode): FaceRoles {
  const { fill } = colors;
  const end = dark ? "#ffffff" : "#000000";
  const base = more ? (dark ? "#000000" : "#ffffff") : dark ? colors.washDark : colors.wash;
  const surface = dark ? mix(more ? "#141218" : "#26222c", fill, 0.05) : "#ffffff";
  // Text and controls also sit on glass, so they are checked over the worst thing that can scroll under it.
  const page = more ? [base, surface] : [base, surface, mix("#000000", surface, GLASS), mix("#ffffff", surface, GLASS)];
  const text = more ? 7 : 4.5;
  const control = more ? 4.5 : 3;
  const ink = readable(more ? end : dark ? mix("#ffffff", fill, 0.12) : colors.ink, page, text, end);
  const solid = more ? end : dark ? "#ffffff" : "#1d161f";
  const selection = more ? mix(base, fill, dark ? 0.25 : 0.35) : dark ? mix(base, fill, 0.32) : mix("#ffffff", fill, 0.5);
  const bubble = more ? mix(base, fill, dark ? 0.2 : 0.3) : dark ? mix(base, fill, 0.3) : mix(base, fill, 0.55);
  return {
    base,
    surface,
    glass: opaque || more ? surface : alpha(surface, GLASS),
    ink,
    muted: readable(mix(ink, base, 0.3), page, text, end),
    hairline: mix(base, ink, more ? 0.4 : 0.13),
    boundary: readable(mix(base, ink, 0.45), page, control, end),
    focus: readable(dark ? fill : colors.ink, page, control, end),
    accent: readable(fill, page, control, end),
    accentText: readable(fill, page, text, end),
    solid,
    inverse: dark ? "#141018" : "#ffffff",
    selection,
    onSelection: readable(ink, [selection], text, end),
    bubble,
    onBubble: readable(ink, [bubble], text, end),
    ...sendColors(colors, dark, more),
  };
}

/**
 * Every role as a CSS variable for both appearances: `--fr-<role>` as drawn, `--fm-<role>` with more
 * contrast. src/face/faceTokens.css turns them into `--face-<role>` on `.face-roles`.
 */
export function faceRoleVars(colors: Parameters<typeof faceRoles>[0]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [prefix, more] of [["--fr-", false], ["--fm-", true]] as const) {
    const light = faceRoles(colors, { dark: false, contrast: more });
    const dark = faceRoles(colors, { dark: true, contrast: more });
    for (const role of Object.keys(light) as (keyof FaceRoles)[]) {
      const name = role.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
      out[prefix + name] = `light-dark(${light[role]}, ${dark[role]})`;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ motion */

export type FaceMotionInputs = {
  /** The app is in front and its window shows. */
  foreground: boolean;
  /** The element's page is the one on show. */
  route: boolean;
  /** Some of the element is inside every scroller and the window. */
  intersecting: boolean;
  /** A modal, sheet or inert parent covers it. */
  covered: boolean;
  /** Reduce Motion is off and the person left animations on. */
  allowed: boolean;
};

/** The one rule for whether anything on Face may animate now (spec page 39). */
export const faceMayMove = ({ foreground, route, intersecting, covered, allowed }: FaceMotionInputs) =>
  foreground && route && intersecting && !covered && allowed;
