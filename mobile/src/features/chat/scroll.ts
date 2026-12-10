import { createStore } from "zustand/vanilla";
import {
  createTimelineVisibilityController,
  TIMELINE_IDLE_HIDE_MS,
  type TimelineVisibilityTimers,
} from "./scrollTimelineModel";

// Where the reader is in the open chat. Every offset here is the distance from the list's end, 0 at
// the newest message and larger toward older ones (`fromEnd` in feedModel.ts): the list runs oldest
// to newest and rests at its end (ChatFeed.tsx).

/** Distance from the list's end within which ending a scroll resumes following latest content. */
export const FOLLOW_LATEST_SLOP = 48;

export type ChatPosition = "latest" | "completion" | "history";

/**
 * Whether ending a drag or momentum scroll should resume following the latest content.
 * Only triggers once scrolling has actually settled near the bottom, never mid-coast on
 * `targetContentOffset`, so the list finishes its native deceleration instead of snapping.
 */
export function shouldResumeLatest({ position, offset, coasting = false }: {
  position: ChatPosition;
  offset: number;
  coasting?: boolean;
}): boolean {
  if (position !== "history") return false;
  if (coasting && offset > 0) return false;
  return offset <= FOLLOW_LATEST_SLOP;
}

/**
 * Bottom padding reserved for the list at rest. Excludes the scroll-up-only status line so
 * mounting or unmounting it never changes the list's padding or moves what is near the end.
 */
export function restingDockHeight({ composerDock, slotDock, hasSlot, pad }: {
  composerDock: number;
  slotDock: number;
  hasSlot: boolean;
  pad: number;
}): number {
  if (composerDock <= 0 && (!hasSlot || slotDock <= 0)) return 0;
  return pad + (hasSlot && slotDock > 0 ? slotDock + pad : 0) + composerDock;
}

/** The rows from the newest displayed message through the list's end, newest first. `rows` are oldest first. */
export function latestMessageKeys(rows: readonly { key: string; kind: string }[], pendingId?: string): string[] {
  if (pendingId) return ["pending:" + pendingId];
  const keys: string[] = [];
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    keys.push(row.key);
    if (row.kind === "message" || row.kind === "live" || row.kind === "text") return keys;
  }
  return [];
}

function createLatestMessageScroll() {
  const controls = createStore(() => ({ away: false, tucked: false }));
  const heights = new Map<string, number>();
  let keys: string[] = [];
  let clearance = 0;
  let edge: number | undefined;
  let offset = 0;
  let gesture = false;
  let reading = false;
  let jumped = false;

  const update = (movingBack = false) => {
    if (edge === undefined && reading && keys.length) return; // wait for the new rows to lay out
    const away = reading && edge !== undefined && offset > 0 && offset >= edge;
    const before = controls.getState();
    const tucked = away && (before.tucked || movingBack || jumped);
    if (away && jumped) jumped = false;
    if (!away && !reading) jumped = false;
    if (away !== before.away || tucked !== before.tucked) controls.setState({ away, tucked });
  };
  // A layout pass computes the boundary once. Scroll events only compare against it.
  const layout = () => {
    let total = clearance;
    for (const key of keys) {
      const height = heights.get(key);
      if (height === undefined) {
        edge = undefined;
        return;
      }
      total += height;
    }
    edge = keys.length ? total : undefined;
    update();
  };
  const scrolled = (y: number) => {
    const movingBack = gesture && y > offset;
    offset = y;
    if (movingBack) reading = true;
    update(movingBack);
  };
  return {
    controls, scrolled,
    track(next: string[], paddingAndGaps: number) {
      keys = next;
      clearance = paddingAndGaps;
      for (const key of heights.keys()) if (!keys.includes(key)) heights.delete(key);
      layout();
    },
    measure(key: string, height: number) {
      if (!keys.includes(key) || heights.get(key) === height) return;
      heights.set(key, height);
      layout();
    },
    beginDrag(y: number) {
      offset = y;
      gesture = true;
    },
    endDrag(y: number, coasts: boolean) {
      scrolled(y);
      gesture = gesture && coasts;
    },
    endMomentum() { gesture = false; },
    openCarousel() {
      gesture = false;
      controls.setState({ tucked: false });
    },
    jumpToMessage() {
      gesture = false;
      reading = true;
      jumped = true;
      update(true);
    },
    followLatest() {
      gesture = false;
      reading = false;
      jumped = false;
      update();
    },
  };
}

export type ChatViewportOptions = {
  timelineIdleMs?: number;
  highlightMs?: number;
  timers?: TimelineVisibilityTimers;
};

export type HighlightTarget = { key: string; seq: number };

const DEFAULT_HIGHLIGHT_MS = 1800;

/** Each mounted chat has its own viewport. Only rows interested in their own visibility subscribe. */
export function createChatViewport(options: ChatViewportOptions = {}) {
  const latest = createLatestMessageScroll();
  const rows = createStore<ReadonlySet<string>>(() => new Set());
  // The first and last rows on screen by their place in the list (-1 before any is known): the scroll timeline reads it.
  const span = createStore<{ first: number; last: number }>(() => ({ first: -1, last: -1 }));
  const onViewableItemsChanged = ({ viewableItems }: { viewableItems: { key: string; index?: number }[] }) => {
    let first = -1;
    let last = -1;
    for (const { index } of viewableItems) {
      if (typeof index !== "number") continue;
      if (first < 0 || index < first) first = index;
      if (index > last) last = index;
    }
    const held = span.getState();
    if (held.first !== first || held.last !== last) span.setState({ first, last }, true);
    const previous = rows.getState();
    if (previous.size === viewableItems.length && viewableItems.every(({ key }) => previous.has(key))) return;
    rows.setState(new Set(viewableItems.map(({ key }) => key)), true);
  };
  // The live island as the newest row (islandModel.ts): whether enough of it is above the message box.
  // The list runs on under the message box, so the list's own viewability counts a row hidden there
  // as seen. Worked out from the distance from the end the list already reports and the island's height, so
  // nothing is measured while scrolling. `undefined`: the island isn't the newest row; ask `rows`.
  const island = createStore<boolean | undefined>(() => undefined);
  let offset = 0;
  let height = 0;
  let tracking = false;
  const check = () => {
    const seen = tracking ? islandAboveDock({ offset, height }) : undefined;
    if (island.getState() !== seen) island.setState(seen, true);
  };

  // Auto-show/hide state for the chat scroll timeline rail. Kept separate from `latest` so
  // programmatic jumps, streaming updates, and layout changes never reveal the rail.
  const timelineVisible = createStore<boolean>(() => false);
  const visibility = createTimelineVisibilityController({
    idleMs: options.timelineIdleMs ?? TIMELINE_IDLE_HIDE_MS,
    timers: options.timers,
    onChange: (next) => {
      if (timelineVisible.getState() !== next) timelineVisible.setState(next, true);
    },
  });
  let coasting = false;
  const timeline = {
    visible: timelineVisible,
    poke: () => visibility.poke(),
    hold: (reason: string) => visibility.hold(reason),
    release: (reason: string) => visibility.release(reason),
    beginDrag: () => {
      coasting = false;
      visibility.hold("drag");
    },
    endDrag: (coasts: boolean) => {
      coasting = coasts;
      visibility.release("drag");
    },
    beginMomentum: () => {
      coasting = true;
      visibility.poke();
    },
    endMomentum: () => {
      coasting = false;
      if (visibility.isVisible()) visibility.poke();
    },
    hide: () => {
      coasting = false;
      visibility.hide();
    },
    dispose: () => {
      coasting = false;
      visibility.dispose();
    },
  };

  // Per-row reactive jump highlight so only the targeted cell updates and highlights always clear.
  const timers: TimelineVisibilityTimers = options.timers ?? {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  };
  const highlightMs = Math.max(0, options.highlightMs ?? DEFAULT_HIGHLIGHT_MS);
  const highlight = createStore<HighlightTarget | null>(() => null);
  let highlightSeq = 0;
  let highlightTimer: ReturnType<typeof setTimeout> | undefined;
  const clearHighlightTimer = () => {
    if (highlightTimer !== undefined) {
      timers.clearTimeout(highlightTimer);
      highlightTimer = undefined;
    }
  };
  const clearHighlight = () => {
    clearHighlightTimer();
    if (highlight.getState() !== null) highlight.setState(null, true);
  };
  const flashHighlight = (key: string, durationMs = highlightMs) => {
    clearHighlightTimer();
    const seq = ++highlightSeq;
    highlight.setState({ key, seq }, true);
    const id = timers.setTimeout(() => {
      highlightTimer = undefined;
      if (highlight.getState()?.seq === seq) highlight.setState(null, true);
    }, Math.max(0, durationMs));
    (id as { unref?: () => void } | null)?.unref?.();
    highlightTimer = id;
  };

  return {
    rows, span, latest,
    onViewableItemsChanged,
    island,
    timeline,
    highlight,
    flashHighlight,
    clearHighlight,
    dispose: () => {
      timeline.dispose();
      clearHighlightTimer();
    },
    scrolled: (y: number) => {
      offset = y;
      latest.scrolled(y);
      if (coasting) visibility.poke();
      if (tracking) check();
    },
    islandHeight: (h: number) => {
      height = h;
      check();
    },
    trackIsland: (on: boolean) => {
      tracking = on;
      check();
    },
  };
}

/** The list's own padding above the message box's room (space.lg): the newest row starts this far up. */
export const ISLAND_LEAD = 16;
/** At least this much of the island shows above the message box for it to count as in view. */
export const ISLAND_SEEN = 32;

/** The list's newest row, `height` tall, scrolled `offset` away from the latest: is enough of it above the message box? */
export const islandAboveDock = ({ offset, height }: { offset: number; height: number }): boolean => height <= 0 || ISLAND_LEAD + height - offset > ISLAND_SEEN;
