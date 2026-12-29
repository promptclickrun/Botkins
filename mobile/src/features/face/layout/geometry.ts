// Where a Face screen may draw, and which arrangement it takes (Face spec pages 8 to 23; the rules are
// page 15's). Everything is in window points, from the window's own size, safe area, rail and fold. No
// device name, orientation flag or model decides anything here.
//
// In order: clip once to the safe rectangle, accept the fold only when it really divides that rectangle
// (`foldPages`), and otherwise put work beside the chat only where both keep a useful width. The answer
// is a function of the window alone, never of a pane's own width, so a split can't undo itself.
import { foldPages, safeRect, type WindowBox } from "../../../ui/duoLayout";
import type { Rect } from "../../../ui/shape";

/**
 * `single`: one page. `short`: one page with little height (a phone on its side). `book`: a page on
 * each side of the fold. `table`: output over the fold, input under it. `pair` and `wide`: a chat with
 * work beside it on one flat surface; `wide` gives the work the larger share.
 */
export type FaceKind = "single" | "short" | "book" | "table" | "pair" | "wide";

/** A document asks for more room than an inspector (activity, todos, agents). */
export type WorkPurpose = "document" | "inspector";

export type FaceLayout = {
  kind: FaceKind;
  /** The window less its safe area, rail and camera. */
  usable: Rect;
  /** Where the conversation and its one message box go. */
  chat: Rect;
  /** Where work, a profile or a sheet goes beside the chat. None: it goes over the chat, or on its own page. */
  work: Rect | null;
  /** The part of the fold nothing may cross. */
  fold: Rect | null;
};

export const SPLIT = { width: 720, height: 500 } as const;
/** From here on there is room to give the work the larger share (spec page 24). */
const WIDE = 1280;
/** The width of a list beside a chat: activity, todos, agents (spec page 14). */
export const INSPECTOR = 326;
const SHORT = 500;
/** Long lines stop here, on any screen (spec page 22). */
export const MEASURE = 720;

export const right = (r: Rect) => r.x + r.width;
export const bottom = (r: Rect) => r.y + r.height;

export function faceLayout(box: WindowBox, work?: WorkPurpose, rtl = false): FaceLayout {
  const usable = safeRect(box);
  const pages = foldPages(box);
  if (pages) {
    const { first, second } = pages;
    if (pages.axis === "column") {
      return { kind: "table", usable, chat: second, work: first, fold: { x: usable.x, y: bottom(first), width: usable.width, height: second.y - bottom(first) } };
    }
    // Reading order picks the page, not the rail: the conversation is where reading starts.
    const [chat, beside] = rtl ? [second, first] : [first, second];
    return { kind: "book", usable, chat, work: beside, fold: { x: right(first), y: usable.y, width: second.x - right(first), height: usable.height } };
  }
  const landscape = box.width > box.height;
  if (work && landscape && usable.width >= SPLIT.width && usable.height >= SPLIT.height) {
    const wide = usable.width >= WIDE;
    const chatWidth = work === "inspector" ? usable.width - INSPECTOR : Math.round(wide ? usable.width * 0.42 : box.width * 0.46);
    const start = { ...usable, width: rtl ? usable.width - chatWidth : chatWidth };
    const end = { ...usable, x: right(start), width: usable.width - start.width };
    return { kind: wide ? "wide" : "pair", usable, chat: rtl ? end : start, work: rtl ? start : end, fold: null };
  }
  return { kind: landscape && usable.height < SHORT ? "short" : "single", usable, chat: usable, work: null, fold: null };
}

/** Whether opening work now would put it beside the chat. */
export const worksBeside = (box: WindowBox) => faceLayout(box, "document").work !== null;

/**
 * The window to lay out for. A size, an inset and the fold arrive in separate callbacks, so one sample
 * can mix two postures. A sample that says so keeps the last window it still fits, or stands as a plain
 * safe page (`shapeOf` has already dropped its fold); a later callback replaces it.
 */
export function settle<T extends WindowBox>(held: T, next: T): T {
  if (held === next) return held;
  const { width, height, insets } = next;
  const sound = [width, height, insets.top, insets.right, insets.bottom, insets.left].every(Number.isFinite)
    && width > insets.left + insets.right && height > insets.top + insets.bottom;
  if (!sound) return held;
  return next.shape.stale && !held.shape.stale && held.width === width && held.height === height ? held : next;
}

/**
 * How something shared by two arrangements gets from where it is on screen now to its new place. It
 * slides unless that would carry it through the fold: then it fades in where it belongs.
 */
export function carry(from: Rect, to: Rect, fold: Rect | null): { x: number; y: number; fade: boolean } {
  const x = from.x + from.width / 2 - (to.x + to.width / 2);
  const y = from.y + from.height / 2 - (to.y + to.height / 2);
  const crosses = !!fold && (fold.width >= fold.height
    ? Math.min(from.y, to.y) < bottom(fold) && Math.max(bottom(from), bottom(to)) > fold.y
    : Math.min(from.x, to.x) < right(fold) && Math.max(right(from), right(to)) > fold.x);
  return crosses ? { x: 0, y: 0, fade: true } : { x, y, fade: false };
}

/** Styles are mirrored in right-to-left text, and these rectangles are not: undo it for a placed view. */
export const place = (r: Rect, windowWidth: number, rtl = false) =>
  ({ position: "absolute" as const, left: rtl ? windowWidth - right(r) : r.x, top: r.y, width: r.width, height: r.height });

/**
 * Where a tabletop's conversation goes while the keyboard is up. The transcript takes the upper page and
 * the message box stays under the fold with the keyboard. When the two don't fit there, everything moves
 * to the upper page. `foot` is the space from the bottom of the window to the bottom of the chat.
 */
export function tabletopTyping(layout: FaceLayout, windowHeight: number, keyboard: number, dock: number): { transcript: number; foot: number } | null {
  if (layout.kind !== "table" || keyboard <= 0 || !layout.fold) return null;
  const under = windowHeight - keyboard - bottom(layout.fold);
  if (under >= dock) return { transcript: layout.fold.y, foot: keyboard };
  const foot = Math.max(keyboard, windowHeight - layout.fold.y);
  return { transcript: windowHeight - foot - dock, foot };
}

/** A phone on its side with the keyboard up has no room for a header, a transcript and a message box. */
export const editingOnly = (layout: FaceLayout, keyboard: number) =>
  layout.kind === "short" && keyboard > 0 && bottom(layout.usable) - keyboard - layout.usable.y < 260;

/** What a chat's color fills: the whole window, or with a fold its own side of it. Out to the edges, under a rail too. */
export function chatPage({ width, height }: { width: number; height: number }, { chat, fold }: FaceLayout): Rect {
  if (!fold) return { x: 0, y: 0, width, height };
  if (fold.width > fold.height) return { x: 0, y: chat.y, width, height: height - chat.y };
  return chat.x < fold.x ? { x: 0, y: 0, width: fold.x, height } : { x: right(fold), y: 0, width: width - right(fold), height };
}

/**
 * The menu drawer: at the edge where reading starts, on one page of a folded screen, and never over the
 * rail. Its color reaches the edge of the window, and `pad` keeps its rows in the safe area.
 */
export function drawerPlace(box: WindowBox, { fold, chat, usable }: FaceLayout, rtl = false, minReveal = 0) {
  const page = fold ? chat : usable;
  const width = Math.min(380, Math.round(page.width * 0.86), Math.max(0, page.width - minReveal));
  const edge = rtl ? box.width - right(page) : page.x;
  const bleeds = box.shape.rail !== (rtl ? "right" : "left") && edge === (rtl ? box.width - right(usable) : usable.x);
  const start = bleeds ? edge : 0;
  const top = page.y === usable.y ? page.y : 0, foot = bottom(page) === bottom(usable) ? box.height - bottom(usable) : 0;
  const drawer = { x: rtl ? right(page) - width : page.x - start, y: page.y - top, width: width + start, height: page.height + top + foot };
  return { drawer, pad: { top, bottom: foot, start } };
}

/**
 * Where a sheet floats when the app places it itself (iPhone Duo). One page of a folded screen holds the
 * whole sheet. A tall open screen shows it as a bounded card, and anything smaller lets it rise from the foot.
 */
export function sheetPlace(box: WindowBox, layout: FaceLayout): Rect & { floats: boolean } {
  const page = layout.fold ? layout.work! : layout.usable;
  const width = Math.min(476, page.width);
  const x = page.x + (page.width - width) / 2;
  if (!layout.fold && page.width >= 600 && page.height > page.width) {
    const height = Math.min(815, page.height - 32);
    return { x, y: page.y + (page.height - height) / 2, width, height, floats: true };
  }
  const y = page.y + (layout.kind === "table" ? 0 : 8);
  const end = layout.kind === "table" ? bottom(page) : box.height;
  return { x, y, width, height: end - y, floats: layout.kind === "table" };
}
