// The shape of the screen the app lays out on, as plain logic (tested in tests/shape.test.ts).
//
// On iPhone Duo (iOS 27.1) the system moves the status bar, the navigation bar's items and the tab
// bar into one vertical bar on an edge, the side rail, and adds its width to the safe area on that
// edge. Content must stay out of it, and nothing needs room for a tab bar at the bottom any more.
// Opened, the inner display has room for two panes (a list beside what it opens). Partly folded,
// the fold is a band to keep taps and text out of: upright (book) it splits left from right, flat
// on a table (laptop) it splits top from bottom.

import type { FoldRect, NativeFold } from "../../modules/botkins-fold";

export type Insets = { top: number; right: number; bottom: number; left: number };
export type Rect = FoldRect;
export type NativeFoldState = NativeFold;

export type Shape = {
  /** The side the system's vertical bar is on, when there is one. */
  rail: "left" | "right" | null;
  /** Room to leave on each side: the safe area, which holds the rail. */
  left: number;
  right: number;
  /** Room to leave at the bottom for the tab bar: none when the tab bar is in the rail. */
  tabRoom: number;
  /** Room for a list beside what it opens. */
  wide: boolean;
  /** "book": the fold runs top to bottom; "laptop": it runs side to side. "flat": nothing in the way. */
  pose: "flat" | "book" | "laptop";
  /** The fold's band, in window points, while the hinge is partly open. */
  fold: Rect | null;
  occlusions?: Rect[];
};

/** The iPad bar floats above the home indicator, within the window's content. */
export const IPAD_TAB_HEIGHT = 56;
export const iPadTabBottom = (safeBottom: number) => Math.max(6, safeBottom - 12);

/** The composer and the floating bar must agree on the bar's top edge. */
export function phoneDockMetrics(width: number, insets: Insets) {
  const narrow = width - insets.left - insets.right < 375;
  const size = narrow ? 52 : 56;
  const bottom = Math.max(6, insets.bottom - 8);
  return { size, bottom, pad: narrow ? 8 : 16, tabRoom: size + bottom - insets.bottom };
}

/** The narrowest content that gets a second pane: the opened iPhone Duo (669 points upright) and up. */
export const WIDE_MIN = 640;
/** And the least height: a phone on its side is wide enough but too short for a list beside a chat. */
const TALL_MIN = 500;

export function hasWideRoom(contentWidth: number, height: number) {
  return contentWidth >= WIDE_MIN && height >= TALL_MIN;
}
/** The narrowest window that gets the tablet layout (the floating bottom bar, the Threads split). */
export const TABLET_MIN = 700;

/**
 * The tablet layout: every iPad, and any other window at least `TABLET_MIN` wide and `TALL_MIN`
 * tall (an Android tablet, an opened foldable). An iPhone keeps its own: on its side it is too
 * short, and the iPhone Duo has its rail (shapeOf), which the tablet bar would fight.
 */
export function isTablet(input: { width: number; height: number; ios: boolean; pad: boolean }): boolean {
  if (input.pad) return true;
  if (input.ios) return false;
  return input.width >= TABLET_MIN && input.height >= TALL_MIN;
}
/** A side inset this big on one side only is the rail; the notch's inset in landscape is on both. */
const RAIL_MIN = 44;

function matchesWindow(frame: NativeFoldState["window"], width: number, height: number) {
  return !frame || (Math.abs(frame.width - width) <= 1 && Math.abs(frame.height - height) <= 1);
}

/** An inset alone can belong to the previous display. Wait for both the current bar edge and
 * its space before installing navigation items. Older builds only provide the insets. */
export function workRailReady(rail: Shape["rail"], insets: Insets, width: number, height: number, native: NativeFoldState | null) {
  return !!rail && insets[rail] >= RAIL_MIN && (!native?.window || (!!native.edge && matchesWindow(native.window, width, height)));
}

/**
 * `ios` false (Android, iPad): the inset is not guessed to be a vertical bar. Android's own buttons
 * can sit on one side in landscape, and an iPad window can have a one-sided inset, with the tab bar
 * still at the bottom. The system's own word (`native.edge`) counts everywhere.
 */
export function shapeOf(input: { width: number; height: number; insets: Insets; tabBar: number; native?: NativeFoldState | null; rtl?: boolean; ios?: boolean }): Shape {
  const { width, height, insets, tabBar, native, rtl = false, ios = true } = input;
  const left = Math.max(0, insets.left);
  const right = Math.max(0, insets.right);
  let rail: Shape["rail"] = null;
  // A bounds change and a hinge event arrive independently. Never mix coordinate spaces.
  const sample = matchesWindow(native?.window, width, height) ? native : null;
  if (sample?.edge) rail = (sample.edge === "leading") !== rtl ? "left" : "right";
  else if (ios && right >= RAIL_MIN && left < RAIL_MIN / 2) rail = "right";
  else if (ios && left >= RAIL_MIN && right < RAIL_MIN / 2) rail = "left";
  const regions = sample?.regions;
  // UIKit activates the division independently of the hinge sensor. Only older builds need both.
  const band = regions ? regions.find(r => r.active && r.kind === "division")?.frame
    : sample?.hinge === "partial" ? sample.fold : null;
  const fold = band && band.width >= 0 && band.height >= 0 ? band : null;
  const occlusions = regions?.filter(r => r.active && r.kind === "occlusion").map(r => r.frame);
  const pose = !fold ? "flat" : fold.height >= fold.width ? "book" : "laptop";
  return { rail, left, right, tabRoom: rail ? 0 : tabBar, wide: hasWideRoom(width - left - right, height), pose, fold, ...(occlusions?.length && { occlusions }) };
}

/** The list's width beside what it opens: a list column while flat, and the page before the fold in
 * book pose (both panes snap to the fold, then relax again when the phone lies flat).
 */
export function listWidth(shape: Shape, width: number): number {
  const content = width - shape.left - shape.right;
  if (shape.pose === "book" && shape.fold) return Math.max(0, shape.fold.x - shape.left);
  return Math.round(Math.min(380, Math.max(280, content * 0.36)));
}

export const THREADS_MENU_MIN_WIDTH = 240;
export const THREADS_MENU_MAX_WIDTH = 520;
export const THREADS_MENU_CHAT_MIN_WIDTH = 340;

/**
 * Clamps a user-adjusted Threads side menu width to safe bounds for the current window and mode.
 * In book pose, the fold owns the split. In sticky mode, leaves enough room for the chat pane;
 * in overlay (auto-close) mode, caps at 72% of the content width so the dismiss scrim stays easy to tap.
 */
export function clampThreadsMenuWidth(
  savedWidth: number | null | undefined,
  shape: Shape,
  windowWidth: number,
  mode: "auto-close" | "sticky",
): number {
  if (shape.pose === "book" && shape.fold) return listWidth(shape, windowWidth);
  const content = Math.max(0, windowWidth - shape.left - shape.right);
  const maxForMode =
    mode === "sticky"
      ? Math.max(THREADS_MENU_MIN_WIDTH, content - THREADS_MENU_CHAT_MIN_WIDTH)
      : Math.max(THREADS_MENU_MIN_WIDTH, Math.round(content * 0.72));
  const max = Math.min(THREADS_MENU_MAX_WIDTH, maxForMode);
  const raw = typeof savedWidth === "number" && Number.isFinite(savedWidth) ? savedWidth : listWidth(shape, windowWidth);
  return Math.round(Math.max(THREADS_MENU_MIN_WIDTH, Math.min(max, raw)));
}

/** The gap the fold leaves between two panes in book pose; none while flat. */
export function foldGap(shape: Shape): number {
  return shape.pose === "book" && shape.fold ? shape.fold.width : 0;
}

/** The gap iOS leaves under the tabs in the iPhone Duo's rail, on both displays. */
export const RAIL_BOTTOM = 24;

/**
 * The room under a chat's message box while the keyboard is down, from the bottom of the screen.
 *
 * A chat in a tab (`pane`): on an iPhone every native tab screen measures its own safe
 * area, and that already holds the tab bar, so `bottom` is all the room there is to leave. Adding
 * the bar's room again put the message box a bar's height too high (2026-11-28). Elsewhere the safe
 * area is the screen's, and the bar's room is added.
 *
 * A chat on a page of its own: the message box brings `pad` of space under itself, and that space
 * sits inside the home indicator's room, so the box rests just clear of the indicator.
 *
 * Beside the iPhone Duo's rail (`rail`) the box lines up with the rail's tabs, on either kind of page.
 */
export function chatDockRoom(input: { bottom: number; tabRoom: number; pane: boolean; nativeTabInset: boolean; pad: number; rail?: boolean }): number {
  if (input.rail) return RAIL_BOTTOM - dockGap(input.pane, input.pad);
  if (!input.pane) return Math.max(0, input.bottom - input.pad);
  return input.bottom + (input.nativeTabInset ? 0 : input.tabRoom);
}

/**
 * The space the message box keeps under itself. Over a tab bar it is 4 points: the bar is its own
 * edge, and every point goes to the chat (Guardrail 3). On a page it is `pad`, which chatDockRoom
 * already takes out of the home indicator's room, so the box rests just clear of the indicator.
 */
export const dockGap = (pane: boolean, pad: number) => (pane ? Math.min(4, pad) : pad);
