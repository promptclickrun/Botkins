// The open chat's list as plain rules (no React Native imports; tests/feed-model.test.ts runs them):
// what a row's type is, which rows have a height known before they are drawn, how far from the top
// earlier messages are asked for, when the list is first shown, and where a fold's line is held.
// ChatFeed.tsx is the list itself.
//
// The list's shape follows T3 Code's thread feed (apps/mobile/src/features/threads/ThreadFeed.tsx,
// threadFeedEndFollow.ts and packages/client-runtime/src/state/threadHistoryAutoLoad.ts, MIT; see
// THIRD-PARTY-NOTICES.txt): oldest to newest, resting at its end, following the end while the
// reader is there, hidden until it has landed, and loading earlier pages a distance ahead.
import type { Message } from "@/link/types";
import { isAgentMessage, isAnswerReceipt } from "./agentRailModel";
import { authorOf } from "./chatSides";
import { isModelSwitch } from "./modelSwitch";
import type { Item } from "./turn";

/** A message sent from this phone that the computer hasn't listed yet: it is drawn after the chat's own rows. */
export type PendingRow = { kind: "pending"; key: string; message: Message & { clientMessageId: string } };
export type FeedRow = Item | PendingRow;

export const FEED = {
  /** The space under every row (the theme's `space.xl`). It is part of the row, so a row's height never depends on its neighbours. */
  GAP: 20,
  /** The working bubble is a fixed footer, outside the message and live-text rows. */
  RIPPLE_HEIGHT: 42,
  /** A first guess at a row's height; the list then goes by the average of each type it has drawn. */
  ESTIMATED_ROW: 160,
  /** How far past the screen rows are drawn ahead. */
  DRAW_DISTANCE: 500,
  /** At most this far from the end still counts as there, for the first show. */
  LANDED_WITHIN: 2,
  /** The list is shown this long after it said it was ready, landed or not. */
  LAND_AFTER_READY_MS: 1000,
  /** And this long after it was mounted, whatever it said: it is never left hidden. */
  LAND_LIMIT_MS: 1800,
  /** This many of the newest rows that hold a card stay mounted wherever the reader scrolls. */
  KEEP_CARDS: 6,
} as const;

/** Follow from the end only. The working footer can arrive before the first live text row. */
export const FEED_FOLLOW = { animated: false, on: { dataChange: true, itemLayout: true, layout: true, footerLayout: true } } as const;
/** Following starts again only at the end itself: letting go a little short of it must not snap back (T3 Code's value). */
export const FEED_FOLLOW_THRESHOLD = 0;

const pendingRows = new WeakMap<object, PendingRow>();
/** The chat's rows and then the messages still on their way, each kept as the same object from one render to the next. */
export function feedRows(items: readonly Item[], pending: readonly (Message & { clientMessageId: string })[]): readonly FeedRow[] {
  if (!pending.length) return items;
  const rows: FeedRow[] = items.slice();
  for (const message of pending) {
    let row = pendingRows.get(message);
    if (!row) pendingRows.set(message, (row = { kind: "pending", key: "pending:" + message.clientMessageId, message }));
    rows.push(row);
  }
  return rows;
}

/**
 * A row's type: rows of one type are alike enough to reuse each other's place and to guess each
 * other's height. A person's bubble, a reply, a card and a divider are different rows.
 */
export function feedItemType(row: FeedRow): string {
  if (row.kind === "pending") return "message:user";
  if (row.kind !== "message") return row.kind;
  const message = row.message;
  if (message.projectCard) return "message:card";
  if (message.role === "user") return isAgentMessage(message) ? "message:agent" : row.receipt || isAnswerReceipt(message) ? "message:receipt" : "message:user";
  if (message.role === "command") return "message:command";
  if (isModelSwitch(message)) return "message:divider";
  if (message.actionCard || message.a2uiSurfaces?.length) return "message:card";
  return row.end ? "message:reply" : "message:assistant";
}

/**
 * A row that holds something the person works in: an A2UI surface, an MCP App's view, a Connect
 * card, a workflow's action card. What they typed or picked there lives in the mounted row (and an MCP App's page in
 * its web view), so such a row must not be let go like a row of text.
 */
export function holdsCard(row: FeedRow): boolean {
  if (row.kind === "mcp-app") return !row.card.quiet;
  if (row.kind !== "message") return false;
  const { message, run } = row;
  if (message.a2uiSurfaces?.length || message.actionCard) return true;
  // A run's own cards are drawn under its last reply (`Cards` in Messages.tsx).
  // A Connect card waits on a sign-in in the browser and must still be there when the person comes back.
  return row.end && !!run && !!(run.a2uiSurfaces?.length || run.connects?.length);
}

/**
 * The rows the list keeps mounted when they scroll out of view (its `alwaysRender` keys), oldest
 * first: the newest `FEED.KEEP_CARDS` rows that hold a card, where an answer is most often still
 * owed, and every row with a card the person touched since the chat was opened, so nothing they
 * entered is lost by scrolling away and back. Every other row is mounted only near the screen.
 */
export function keptCardRows(rows: readonly FeedRow[], touched: ReadonlySet<string>): string[] {
  const kept: string[] = [];
  let newest = 0;
  let owed = touched.size;
  for (let at = rows.length - 1; at >= 0 && (newest < FEED.KEEP_CARDS || owed > 0); at--) {
    const row = rows[at]!;
    const wasTouched = touched.has(row.key);
    if (wasTouched) owed--;
    if (!holdsCard(row)) continue;
    if (newest < FEED.KEEP_CARDS) {
      newest++;
      kept.push(row.key);
    } else if (wasTouched) kept.push(row.key);
  }
  return kept.reverse();
}

/**
 * A row's whole height where it is known before the row is drawn, else undefined. None is now: the
 * one row that had a set height, a turn's activity line, became the turn's quiet line under its
 * reply (FoldRow.tsx), which opens in place, so its height is never promised. Kept so the list asks
 * one place, should a row of a truly fixed height come back. `line` is the tallest one line of
 * text can be at the phone's text size.
 */
export function feedFixedSize(_row: FeedRow, _line: number): number | undefined {
  return undefined;
}

/** How far the list is from its end: 0 at the newest message. What scroll.ts calls the offset. */
export function fromEnd({ offset, viewport, content }: { offset: number; viewport: number; content: number }): number {
  return Math.max(0, content - viewport - offset);
}

/** It follows a message by the same person with nothing between: no name or badge again (the pair rule of `continuingKeys` in chatSides.ts). */
export function continuesPerson(previous: FeedRow | undefined, row: FeedRow, me: string): boolean {
  const person = (one: FeedRow | undefined): string | null => {
    if (!one || one.kind !== "message") return null;
    const message = one.message;
    if (message.role !== "user" || isAgentMessage(message) || one.receipt || isAnswerReceipt(message)) return null;
    return authorOf(message);
  };
  const who = person(row);
  return who !== null && who !== me && who === person(previous);
}

// ── Earlier pages ────────────────────────────────────────────────────────────────────────────────
// Adapted from T3 Code's resolveThreadHistoryPrefetchDistance (threadHistoryAutoLoad.ts).

const PREFETCH_VIEWPORTS = 1.25;
const PREFETCH_MIN = 700;
const PREFETCH_MAX_VIEWPORTS = 3;
const PREFETCH_MAX = 2400;
const PREFETCH_SCROLL_SHARE = 0.65;
const PREFETCH_LOOKAHEAD_S = 0.6;
const SPEED_MAX = 8000;

/**
 * How near the top (in points) the reader must be for the page before it to be asked for: a
 * viewport and a quarter, further when they scroll fast, and never most of a chat that is itself short.
 */
export function earlierPageDistance(viewport: number, speed = 0, maxOffset?: number): number {
  const raw = Math.max(viewport * PREFETCH_VIEWPORTS, PREFETCH_MIN);
  const base = maxOffset !== undefined && Number.isFinite(maxOffset) && maxOffset > 0 ? Math.min(raw, maxOffset * PREFETCH_SCROLL_SHARE) : raw;
  const most = Math.max(viewport * PREFETCH_MAX_VIEWPORTS, PREFETCH_MAX);
  return Math.min(most, base + Math.max(0, Math.min(SPEED_MAX, speed)) * PREFETCH_LOOKAHEAD_S);
}

/** Whether to ask for the page before the ones held. Never while the list is first settling or going to a message: that asks by itself. */
export function wantsEarlierPage({ offset, viewport, content, speed = 0, hasEarlier, loading, settling, jumping }: { offset: number; viewport: number; content: number; /** Points a second toward the top. */ speed?: number; hasEarlier: boolean; loading: boolean; settling: boolean; jumping: boolean }): boolean {
  if (!hasEarlier || loading || settling || jumping || viewport <= 0) return false;
  return Math.max(0, offset) <= earlierPageDistance(viewport, speed, Math.max(0, content - viewport));
}

// ── The first show ───────────────────────────────────────────────────────────────────────────────

export type FeedTimers = { setTimeout: (fn: () => void, ms: number) => unknown; clearTimeout: (id: never) => void };

/**
 * When a chat's list is first shown. The list says it is ready while rows measured during its first
 * scroll can still leave it short of the end, so it stays hidden until it is at the end (or was
 * told to open somewhere else), with two time limits so it is never left hidden.
 */
export function createFeedLanding(show: () => void, timers: FeedTimers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) }) {
  let shown = false;
  let ready = false;
  let afterReady: unknown;
  const land = () => {
    if (shown) return;
    shown = true;
    timers.clearTimeout(limit as never);
    timers.clearTimeout(afterReady as never);
    show();
  };
  const limit = timers.setTimeout(land, FEED.LAND_LIMIT_MS);
  return {
    get shown() {
      return shown;
    },
    /** The list finished its first layout and scroll. `distance` is how far it is from its end, when known. */
    ready(distance?: number) {
      if (shown || ready) return;
      ready = true;
      if (distance !== undefined && distance <= FEED.LANDED_WITHIN) return land();
      afterReady = timers.setTimeout(land, FEED.LAND_AFTER_READY_MS);
    },
    /** A scroll or a size change: how far from the end now. */
    moved(distance: number) {
      if (ready && distance <= FEED.LANDED_WITHIN) land();
    },
    /** The list is going to a message, not to its end: it has landed where it is. */
    elsewhere() {
      if (ready) land();
    },
    /** A chat with nothing to draw has nothing to wait for. */
    empty: land,
    dispose() {
      timers.clearTimeout(limit as never);
      timers.clearTimeout(afterReady as never);
    },
  };
}

// ── A fold that opens or closes ──────────────────────────────────────────────────────────────────

/**
 * How far the content must move down (in points) so that a fold's line stays where it was tapped
 * while the fold's end stays in view, and never past the top of what shows. `was` and `top` are the
 * line's place before and after, `bottom` the fold's end, `box` the part of the list not covered.
 */
export function foldShift({ was, top, bottom, box }: { was: number; top: number; bottom: number; box: { top: number; height: number } }): number {
  if (box.height <= 0 || !Number.isFinite(was + top + bottom)) return 0;
  let shift = was - top;
  shift = Math.min(shift, box.top + box.height - bottom);
  shift = Math.max(shift, box.top - top);
  return shift;
}

/**
 * Where to put a reader when every row they could see left the list: a turn closed and folded a long
 * update that filled the screen. That is the row now in their place, such as the reply with the line
 * that holds what they were reading. Undefined while any row in view survives: the list holds its
 * place by that one.
 */
export function placeAfterFold(before: readonly { key: string }[], after: readonly { key: string }[], inView: readonly string[]): string | undefined {
  const at = new Map(after.map((row, index) => [row.key, index]));
  if (!inView.length || inView.some((key) => at.has(key))) return undefined;
  const first = before.findIndex((row) => row.key === inView[0]);
  if (first < 0) return undefined;
  const above = before.slice(0, first).findLast((row) => at.has(row.key));
  return (after[above ? at.get(above.key)! + 1 : 0] ?? after.at(-1))?.key;
}
