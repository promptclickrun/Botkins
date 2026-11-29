import { createStore } from "zustand/vanilla";

/** Rows from the bottom of the inverted list through the newest displayed message. */
export function latestMessageKeys(rows: readonly { key: string; kind: string }[], pendingId?: string): string[] {
  if (pendingId) return ["pending:" + pendingId];
  const index = rows.findIndex(row => row.kind === "message" || row.kind === "live" || row.kind === "text");
  return rows.slice(0, index + 1).map(row => row.key);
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

  const update = (movingBack = false) => {
    if (edge === undefined && reading && keys.length) return; // wait for the new rows to lay out
    const away = reading && edge !== undefined && offset > 0 && offset >= edge;
    const before = controls.getState();
    const tucked = away && (before.tucked || movingBack);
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
      update();
    },
    followLatest() {
      gesture = false;
      reading = false;
      update();
    },
  };
}

/** Each mounted chat has its own viewport. Only rows interested in their own visibility subscribe. */
export function createChatViewport() {
  const latest = createLatestMessageScroll();
  const rows = createStore<ReadonlySet<string>>(() => new Set());
  const onViewableItemsChanged = ({ viewableItems }: { viewableItems: { key: string }[] }) => {
    const previous = rows.getState();
    if (previous.size === viewableItems.length && viewableItems.every(({ key }) => previous.has(key))) return;
    rows.setState(new Set(viewableItems.map(({ key }) => key)), true);
  };
  // The live island as the newest row (islandModel.ts): whether enough of it is above the message box.
  // The list runs on under the message box, so the list's own viewability counts a row hidden there
  // as seen. Worked out from the scroll offset the list already reports and the island's height, so
  // nothing is measured while scrolling. `undefined`: the island isn't the newest row; ask `rows`.
  const island = createStore<boolean | undefined>(() => undefined);
  let offset = 0;
  let height = 0;
  let tracking = false;
  const check = () => {
    const seen = tracking ? islandAboveDock({ offset, height }) : undefined;
    if (island.getState() !== seen) island.setState(seen, true);
  };
  return {
    rows, latest,
    onViewableItemsChanged,
    island,
    scrolled: (y: number) => {
      offset = y;
      latest.scrolled(y);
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

/** The newest row of an inverted list, `height` tall, scrolled `offset` away from the latest: is enough of it above the message box? */
export const islandAboveDock = ({ offset, height }: { offset: number; height: number }): boolean => height <= 0 || ISLAND_LEAD + height - offset > ISLAND_SEEN;
