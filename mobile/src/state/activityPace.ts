// Coalescing + minimum-interval pacer for expensive native bridges (WidgetKit timeline reloads
// and ActivityKit Live Activity updates). Pure TypeScript so it is directly unit-tested.
export type PacerOptions = {
  /** Debounce quiet window after a burst of triggers (ms). */
  quietMs: number;
  /** Minimum interval between consecutive runs while in the foreground (ms). */
  minIntervalMs: number;
  /** Callback invoked when the pacer fires. */
  run: () => void;
  /** Optional clock for tests. */
  now?: () => number;
  /** Run at once when nothing ran for `minIntervalMs` (the first change after a quiet spell). */
  leading?: boolean;
};

export type CoalescedPacer = {
  /** Request a run, coalesced by `quietMs` and rate-limited by `minIntervalMs`. */
  schedule: () => void;
  /** Cancel any pending timer and run immediately (e.g. on background transition). */
  flushNow: () => void;
  /** Cancel any pending timer without running. */
  cancel: () => void;
  /** True when a trailing timer is scheduled. */
  pending: () => boolean;
};

export const WIDGET_QUIET_MS = 3000;
export const WIDGET_MIN_INTERVAL_MS = 15_000;
export const ACTIVITY_QUIET_MS = 250;
export const ACTIVITY_MIN_INTERVAL_MS = 2000;

/**
 * Whether a Live Activity must change now while the app is in front. iOS hides the Lock Screen card
 * and the Dynamic Island then, so only a milestone goes (a new phase: working, needs you, done,
 * failed). Everything else waits for the full update when the app leaves the foreground.
 */
export function activityMilestone(shown: { phase: string } | null | undefined, next: { phase: string }): boolean {
  return !shown || shown.phase !== next.phase;
}

/** The milestones a card for several chats shows: which chats it has, in which phase, and how many more. */
export function cardMarks(state: { chats: { id: string; phase: string }[]; more?: number }): string {
  return state.chats.map((chat) => chat.id + ":" + chat.phase).join(",") + "+" + (state.more ?? 0);
}

export function createCoalescedPacer({ quietMs, minIntervalMs, run, now = Date.now, leading = false }: PacerOptions): CoalescedPacer {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastRun = -Infinity;

  const fire = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    lastRun = now();
    run();
  };

  return {
    schedule() {
      if (timer) return;
      const elapsed = now() - lastRun;
      if (leading && elapsed >= minIntervalMs) {
        fire();
        return;
      }
      const wait = Math.max(quietMs, elapsed < minIntervalMs ? minIntervalMs - elapsed : 0);
      if (wait <= 0) {
        fire();
        return;
      }
      timer = setTimeout(fire, wait);
    },
    flushNow() {
      fire();
    },
    cancel() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
    pending() {
      return timer !== null;
    },
  };
}
