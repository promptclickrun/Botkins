// Where each bot goes on Face Home, for every window (Face spec pages 9 to 14, 18 to 23 and 26). The
// roster keeps the person's order: cells are listed, focused and read in it whatever the arrangement.
// A cell's `paint` is its color and its tap target, out to the edge of the screen. Its `safe` part is
// where a name, eyes or a control may be: clear of the camera, the rail and the fold.
import type { Rect } from "../../../ui/shape";
import { bottom, type FaceLayout, right } from "./geometry";

export type HomeCell = { id: string; paint: Rect; safe: Rect };
/** A part of the window with its own cells, in its own coordinates. It scrolls when `height` is more than its frame's. */
export type HomeArea = { frame: Rect; height: number; cells: HomeCell[] };
export type HomePlan = { areas: HomeArea[]; menu: { x: number; y: number } };

type Edges = { top: number; right: number; bottom: number; left: number };
type Line = { ids: string[]; height: number };

/** Relative weights for a stack of four to six bands (spec page 26). */
const STACK = [276, 152, 128, 108, 94, 86];
/** No band is shorter than this. It grows with the text size, and a longer roster scrolls. */
export const BAND = 80;
/** How much of the next band shows at the end of a roster that scrolls. */
const PEEK = 36;
/** The menu button's side. */
export const MENU = 48;
/** Names and bands grow with the text size up to this. */
export const TYPE_MOST = 2;

const chunk = (ids: string[], size: number) => {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
};

/** Shares `room` by weight, with nobody under `min`. The total is more than `room` when it has to be. */
export function share(weights: number[], room: number, min: number): number[] {
  const small = new Set<number>();
  for (;;) {
    const left = room - small.size * min;
    const total = weights.reduce((sum, w, i) => sum + (small.has(i) ? 0 : w), 0);
    const under = weights.findIndex((w, i) => !small.has(i) && (w / total) * left < min);
    if (under < 0) return weights.map((w, i) => (small.has(i) ? min : (w / total) * left));
    small.add(under);
  }
}

/** Lines of cells down a page. The first and last cells paint out to the window's edge. */
function area(page: Rect, edges: Edges, lines: Line[], safe?: Rect): HomeArea {
  const frame = { x: page.x - edges.left, y: page.y - edges.top, width: page.width + edges.left + edges.right, height: page.height + edges.top + edges.bottom };
  const cells: HomeCell[] = [];
  let y = edges.top;
  lines.forEach((line, row) => {
    const width = page.width / line.ids.length;
    line.ids.forEach((id, col) => {
      const inner = { x: edges.left + col * width, y, width, height: line.height };
      const l = col === 0 ? edges.left : 0, r = col === line.ids.length - 1 ? edges.right : 0;
      const t = row === 0 ? edges.top : 0, b = row === lines.length - 1 ? edges.bottom : 0;
      cells.push({
        id, paint: { x: inner.x - l, y: inner.y - t, width: width + l + r, height: line.height + t + b },
        safe: safe ? { ...safe, x: safe.x - frame.x, y: safe.y - frame.y } : inner,
      });
    });
    y += line.height;
  });
  return { frame, height: y + edges.bottom, cells };
}

function stack(ids: string[], room: number, min: number, weights = STACK): Line[] {
  const scrolls = ids.length > weights.length;
  const heights = share(weights.slice(0, ids.length), scrolls ? room - PEEK : room, min);
  return ids.map((id, i) => ({ ids: [id], height: heights[Math.min(i, heights.length - 1)]! }));
}

/** Rows of equal cells. Two rows show at once, and a third is hinted at. */
function field(ids: string[], perRow: number, room: number, min: number): Line[] {
  const rows = chunk(ids, perRow);
  const height = Math.max(min, rows.length === 1 ? room : rows.length === 2 ? room / 2 : (room - PEEK) / 2);
  return rows.map((row) => ({ ids: row, height }));
}

type HomeFrame = { width: number; height: number; rail: "left" | "right" | null };

/** Every rectangle it answers with is physical: `x` counts from the left whatever the text's direction. */
export function homePlan(ids: string[], layout: FaceLayout, window: HomeFrame, typeScale = 1, rtl = false): HomePlan {
  if (!rtl) return planFor(ids, layout, window, typeScale);
  // Right-to-left text reads the same arrangement from the other side.
  const flip = <R extends Rect | null>(r: R, width = window.width): R => r && { ...r, x: width - right(r) };
  const mirrored = { ...layout, usable: flip(layout.usable), chat: flip(layout.chat), work: flip(layout.work), fold: flip(layout.fold) };
  const { areas, menu } = planFor(ids, mirrored, { ...window, rail: window.rail && (window.rail === "left" ? "right" : "left") }, typeScale);
  return {
    areas: areas.map((part) => ({ ...part, frame: flip(part.frame),
      cells: part.cells.map((cell) => ({ ...cell, paint: flip(cell.paint, part.frame.width), safe: flip(cell.safe, part.frame.width) })) })),
    menu: { x: window.width - menu.x - MENU, y: menu.y },
  };
}

function planFor(ids: string[], layout: FaceLayout, window: HomeFrame, typeScale: number): HomePlan {
  const { usable, kind } = layout;
  const [hero, ...rest] = ids;
  const menu = { x: usable.x + 6, y: usable.y + 4 };
  if (!hero) return { areas: [], menu };
  const min = Math.round(BAND * Math.min(TYPE_MOST, Math.max(1, typeScale)));
  // Color runs under the clock and the home indicator. The rail stays the system's.
  const out: Edges = {
    top: usable.y, bottom: window.height - bottom(usable),
    left: window.rail === "left" ? 0 : usable.x, right: window.rail === "right" ? 0 : window.width - right(usable),
  };
  const whole = (lines: Line[], safe?: Rect) => ({ areas: [area(usable, out, lines, safe)], menu });
  const pages = kind === "book" || kind === "table" ? [layout.chat, layout.work!].sort((a, b) => a.x - b.x || a.y - b.y) as [Rect, Rect] : null;
  // One bot owns the canvas, with its face and name on one side of a fold.
  if (!rest.length) return whole([{ ids, height: usable.height }], pages?.[0]);

  if (pages && kind === "book") {
    // The primary is on the page where reading starts, the others in one list on the facing one.
    const others = layout.work!;
    const at = (page: Rect): Edges => page === pages[0] ? { ...out, right: 0 } : { ...out, left: 0 };
    return { areas: [
      area(layout.chat, at(layout.chat), [{ ids: [hero], height: layout.chat.height }]),
      area(others, at(others), stack(rest, others.height, min, STACK.slice(1))),
    ], menu: { x: layout.chat.x + 6, y: menu.y } };
  }
  if (pages) {
    const [upper, lower] = pages;
    const above = Math.min(3, Math.ceil(ids.length / 2));
    return { areas: [
      area(upper, { ...out, bottom: 0 }, [{ ids: ids.slice(0, above), height: upper.height }]),
      area(lower, { ...out, top: 0 }, field(ids.slice(above), 3, lower.height, min * 2)),
    ], menu };
  }
  if (kind === "short") return whole(field(ids, ids.length === 4 ? 2 : 3, usable.height, Math.round(min * 1.4)));

  const { width, height } = usable;
  if (window.width > window.height && width >= 600) {
    // A hero column beside unequal columns. A roster too long for them scrolls beside the hero.
    const tile = Math.round(min * 1.5);
    const heroWidth = Math.round(width * (rest.length === 1 ? 0.54 : rest.length === 2 ? 0.5 : 0.39));
    const heroPage = { ...usable, width: heroWidth };
    const side = { ...usable, x: right(heroPage), width: width - heroWidth };
    const heroArea = area(heroPage, { ...out, right: 0 }, [{ ids: [hero], height }]);
    if (rest.length > 6 || height / Math.min(3, rest.length) < tile) {
      const rows = chunk(rest, 2);
      const row = rows.length * tile <= height ? height / rows.length : Math.max(tile, (height - PEEK) / 3);
      return { areas: [heroArea, area(side, { ...out, left: 0 }, rows.map((line) => ({ ids: line, height: row })))], menu };
    }
    const split = rest.length <= 2 ? rest.length : Math.floor(rest.length / 2);
    const columns = [rest.slice(0, split), rest.slice(split)].filter((column) => column.length);
    const each = side.width / columns.length;
    return { areas: [heroArea, ...columns.map((column, i) => area({ ...side, x: side.x + i * each, width: each },
      { ...out, left: 0, right: i === columns.length - 1 ? out.right : 0 }, column.map((id) => ({ ids: [id], height: height / column.length }))))], menu };
  }
  if (width >= 600) {
    // A generous primary, supporting faces in pairs, and an odd one across the whole width.
    const rows = chunk(rest, 2);
    const unit = height / (rows.length + 2);
    const row = Math.max(unit, Math.max(160, min * 2));
    const top = row > unit ? row * 2 : unit * 2;
    return whole([{ ids: [hero], height: top }, ...rows.map((line) => ({ ids: line, height: row }))]);
  }
  // In large text the first band is taller by the Menu button, so its name keeps the size of the others.
  const over = typeScale > 1.2 ? MENU : 0;
  const [first, ...bands] = stack(ids, height - over, min);
  return whole([{ ...first!, height: first!.height + over }, ...bands]);
}

/** The first bot showing at scroll offset `y`: what a new arrangement scrolls back to. */
export const firstShown = (part: HomeArea, y: number) => part.cells.find((cell) => bottom(cell.paint) > y + 1)?.id;

/** The scroll offset that shows `id` first, as far as the list allows. */
export function offsetOf(part: HomeArea, id: string | undefined): number {
  const cell = part.cells.find((item) => item.id === id);
  return Math.max(0, Math.min(cell?.paint.y ?? 0, part.height - part.frame.height));
}

/** How a face and a name share a cell. A tall or square cell stacks them, a band puts them side by side. */
export function cellArt({ paint, safe }: Pick<HomeCell, "paint" | "safe">, hero: boolean) {
  const tile = safe.width / safe.height < 1.3;
  const name = Math.round(tile ? Math.min(safe.width * (hero ? 0.175 : 0.14), safe.height * 0.2, hero ? 112 : 64)
    : Math.min(safe.width * 0.12, safe.height * (hero ? 0.24 : 0.3), hero ? 112 : 56));
  const size = Math.round(tile ? Math.min(safe.width * 0.94, safe.height * 0.62, 520) : Math.min(safe.height * (hero ? 0.95 : 1.05), safe.width * 0.5, 420));
  const x = safe.x - paint.x, y = safe.y - paint.y;
  const left = tile ? x + (safe.width - size) / 2 : x + safe.width - size * 1.02;
  const top = tile ? y + Math.max(0, safe.height * 0.42 - size / 2) : y + (safe.height - size) / 2;
  return { tile, size, left: Math.round(left), top: Math.round(top), name: Math.max(hero ? 30 : 22, name) };
}
