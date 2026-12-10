// Whether a list is being scrolled right now, so work that can wait (writing the chat cache and the
// boot cache) waits until it stops instead of taking the JS thread from a scroll. A list reports
// itself: `setListScrolling(true, owner)` when a drag or a fling starts, `false` when it ends and when
// the list goes away. Plain logic with no React Native imports, so tests run it.
//
// A list that forgets to say it stopped (it was unmounted mid-fling) would hold every write for
// good, so a mark older than `SCROLL_STALE_MS` no longer counts. A list that keeps scrolling longer
// than that renews its mark with each `true`.

/** A scrolling mark not renewed for this long is taken to be over. */
export const SCROLL_STALE_MS = 8_000;

const DEFAULT_OWNER = {};
/** Each scrolling list, by its owner, and when it last said it was scrolling. */
const scrollers = new Map<object, number>();
const waiters = new Set<() => void>();
let staleTimer: ReturnType<typeof setTimeout> | undefined;
let clock = () => Date.now();

function dropStale(now: number) {
  for (const [owner, at] of scrollers) if (now - at >= SCROLL_STALE_MS) scrollers.delete(owner);
}

function settle() {
  dropStale(clock());
  if (scrollers.size > 0) {
    armStaleTimer();
    return;
  }
  clearTimeout(staleTimer);
  staleTimer = undefined;
  if (!waiters.size) return;
  const ready = [...waiters];
  waiters.clear();
  for (const done of ready) done();
}

// Only while someone waits: a gate nobody waits on keeps no timer.
function armStaleTimer() {
  if (!waiters.size || !scrollers.size) return;
  const oldest = Math.min(...scrollers.values());
  clearTimeout(staleTimer);
  staleTimer = setTimeout(settle, Math.max(0, oldest + SCROLL_STALE_MS - clock()));
}

/** True while at least one list says it is scrolling. */
export function isListScrolling(): boolean {
  dropStale(clock());
  return scrollers.size > 0;
}

/**
 * A list starts or stops scrolling. `owner` tells lists apart (pass the list's ref or any object
 * that lives as long as it): writes wait until every owner has stopped.
 */
export function setListScrolling(scrolling: boolean, owner: object = DEFAULT_OWNER): void {
  if (scrolling) {
    scrollers.set(owner, clock());
    armStaleTimer();
    return;
  }
  if (!scrollers.delete(owner)) return;
  settle();
}

/** Resolves at once when no list is scrolling, else as soon as the last one stops. */
export function whenScrollIdle(): Promise<void> {
  if (!isListScrolling()) return Promise.resolve();
  return new Promise((resolve) => {
    waiters.add(resolve);
    armStaleTimer();
  });
}

/** After a drag ends a fling may follow a moment later: the list still counts as scrolling this long. */
const END_DRAG_GRACE_MS = 120;

/**
 * The handlers a list spreads onto itself so the gate knows when it scrolls: a drag or a fling
 * marks it, the end of both clears it. `renew` goes in the list's own `onScroll` (it is throttled
 * already) so a scroll longer than `SCROLL_STALE_MS` keeps its mark; `stop` is for the unmount.
 * One set per list (`useScrollGate` in src/ui makes and keeps it).
 */
export function scrollGateHandlers(owner: object = {}, graceMs = END_DRAG_GRACE_MS) {
  let dragging = false;
  let flinging = false;
  let ending: ReturnType<typeof setTimeout> | undefined;
  const mark = () => setListScrolling(dragging || flinging, owner);
  const endDrag = () => {
    clearTimeout(ending);
    ending = undefined;
    dragging = false;
  };
  return {
    onScrollBeginDrag() {
      clearTimeout(ending);
      ending = undefined;
      dragging = true;
      mark();
    },
    onScrollEndDrag() {
      // A fling says so right after this: without the wait the gate would open between the two.
      clearTimeout(ending);
      ending = setTimeout(() => {
        endDrag();
        mark();
      }, graceMs);
    },
    onMomentumScrollBegin() {
      endDrag();
      flinging = true;
      mark();
    },
    onMomentumScrollEnd() {
      flinging = false;
      mark();
    },
    renew() {
      if (dragging || flinging) setListScrolling(true, owner);
    },
    stop() {
      endDrag();
      flinging = false;
      setListScrolling(false, owner);
    },
  };
}

/** Forgets every mark: nothing scrolls while the app is in the background. */
export function clearListScrolling(): void {
  scrollers.clear();
  settle();
}

/** Tests: read time from another clock. */
export function setScrollClock(now: () => number): void {
  clock = now;
}
