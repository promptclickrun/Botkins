// The numbers of the handoff between Face Home and a bot's Main chat (Face spec page 37): where the
// color and the face go, when, and where the other bands leave to. No React and no native calls.
// FaceFlight.tsx draws it.
import { FACE_MOTION } from "../../../../desktop/src/shared/face";
import type { Rect } from "../../ui/shape";

/** What the overlay shows at one moment, in window points. */
export type FlightPose = {
  /** The color, which starts as the band and fills the page. */
  sheet: Rect;
  /** The face on it. Always square. */
  face: { x: number; y: number; size: number };
  /** From the band's own color, 0, to the chat's wash, 1. */
  wash: number;
};

export const FLIGHT = {
  /** The band takes the press before anything travels. */
  lift: 90,
  /** The color covers the page by now, so the chat can appear under it. */
  covered: 280,
  enter: FACE_MOTION.home,
  home: FACE_MOTION.reverse,
  /** The overlay hands over to what is under it. */
  handover: 120,
  /** The longest to wait for the chat's header to say where its face is. */
  patience: 900,
  /** The longest to wait for a view to say where it is. After that the page just changes. */
  answer: 150,
  /** The size and the place of the header's face until the header has said. */
  size: 60,
} as const;

/** Where a chat's header puts its face when nobody has measured it yet: the top middle of its page. */
export const headerGuess = (page: Rect, top: number): FlightPose["face"] =>
  ({ x: page.x + page.width / 2 - FLIGHT.size / 2, y: Math.max(page.y, top) + 4, size: FLIGHT.size });

/** Whether two parts of the window share more than an edge. */
export const overlaps = (a: Rect, b: Rect) =>
  a.x + 1 < b.x + b.width && a.x + a.width > b.x + 1 && a.y + 1 < b.y + b.height && a.y + a.height > b.y + 1;

/**
 * How far a cell moves to leave the page when `band` grows to fill it: pushed out by the edge of the
 * band that is next to it, so nothing overlaps on the way.
 */
export function exitOf(cell: Rect, band: Rect, page: Rect): { x: number; y: number } {
  if (cell.y + cell.height <= band.y + 1) return { x: 0, y: page.y - band.y };
  if (cell.y >= band.y + band.height - 1) return { x: 0, y: page.y + page.height - band.y - band.height };
  if (cell.x + cell.width <= band.x + 1) return { x: page.x - band.x, y: 0 };
  if (cell.x >= band.x + band.width - 1) return { x: page.x + page.width - band.x - band.width, y: 0 };
  return { x: 0, y: 0 };
}

/** The part of a list to have ready: what shows, and one more screen each way. */
export function windowOf(cells: readonly { paint: Rect }[], offset: number, height: number): { first: number; last: number } {
  let first = -1, last = -1;
  cells.forEach(({ paint }, i) => {
    if (paint.y + paint.height <= offset - height || paint.y >= offset + 2 * height) return;
    if (first < 0) first = i;
    last = i;
  });
  return { first, last };
}
