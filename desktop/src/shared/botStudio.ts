// Bot Studio on both apps: what a tap on the drawing picks, the colors each part offers, and undo.

/** The parts of a drawing that take a color of their own, in the order of a look's four colors. */
export const PARTS = ["Body", "Accent", "Face", "Eyes"] as const;

const BRIGHT = ["#d9463e", "#e8743b", "#dfa12e", "#e9c63b", "#8fae3f", "#4c9a5b", "#3fa796", "#2f8fc0", "#3e5fb8", "#7a5cc0", "#b05ab0", "#d9678f", "#8a5a3c", "#6c7a89", "#3b3b3b", "#f4f4f4"];
const PALE = ["#ffe5b7", "#ffebc5", "#fdeaea", "#ffe8cf", "#effaf1", "#e6f3f7", "#e8ecf6", "#f6eefb", "#f4f4f4", "#ffffff", "#cfe8d4", "#c9dcf2", "#3b3b3b", "#151a2e"];
const DARK = ["#593515", "#111111", "#151a2e", "#21423a", "#4a2430", "#352a46", "#132f3d", "#373722", "#2f6fd0", "#c0392b", "#2e8b57", "#f4f4f4"];

/** A part's swatches: what the person used last, then colors that suit the part. */
export const swatchesFor = (part: number, recent: readonly string[] = []) => [...new Set([...recent, ...(part === 2 ? PALE : part === 3 ? DARK : BRIGHT)])];
export const recentColors = (recent: readonly string[], color: string) => [color, ...recent.filter((item) => item !== color)].slice(0, 3);

export type Draft<L> = { look: L; past: readonly L[] };
type Same<L> = (a: L, b: L) => boolean;
export const startDraft = <L>(look: L): Draft<L> => ({ look, past: [] });
export const editDraft = <L>(draft: Draft<L>, look: L, same: Same<L>): Draft<L> => (same(draft.look, look) ? draft : { look, past: [...draft.past, draft.look] });
/** A drag shows each color as it passes and counts as one step: this records where it began. */
export const settleDrag = <L>(draft: Draft<L>, from: L, same: Same<L>): Draft<L> => (same(from, draft.look) ? draft : { look: draft.look, past: [...draft.past, from] });
export const undoDraft = <L>(draft: Draft<L>): Draft<L> => (draft.past.length ? { look: draft.past[draft.past.length - 1], past: draft.past.slice(0, -1) } : draft);

/** Where a character's eyes sit, as a look's head says (see BotkinHead). */
export type EyePlaces = { left: number; right: number; y: number; tx: number; ty: number; scale: number };
/** How solid a color part's layer is at a point of the 256-unit drawing, from 0 to 255. */
export type PartAlpha = (part: 0 | 1 | 2, x: number, y: number) => number;

const NEAR = [[0, 0], [-9, 0], [9, 0], [0, -9], [0, 9]] as const;

/**
 * The part under a tap, as an index of PARTS, or -1 for bare page. Eyes come first. A finger is
 * wide, so a layer a few units away counts too, for less. Where layers overlap the one on top wins.
 */
export function partAt(x: number, y: number, eyes: EyePlaces, alpha: PartAlpha): number {
  const { tx, ty, scale } = eyes;
  if ([eyes.left, eyes.right].some((eye) => Math.hypot((x - tx - eye * scale) / (16 * scale), (y - ty - eyes.y * scale) / (22 * scale)) < 1)) return 3;
  let best = 60;
  let found = -1;
  const inside = (value: number) => Math.min(255, Math.max(0, value));
  for (const part of [0, 1, 2] as const) {
    let solid = 0;
    for (const [dx, dy] of NEAR) solid = Math.max(solid, alpha(part, inside(x + dx), inside(y + dy)) * (dx || dy ? 0.4 : 1));
    if (solid >= best) {
      best = solid;
      found = part;
    }
  }
  return found;
}
