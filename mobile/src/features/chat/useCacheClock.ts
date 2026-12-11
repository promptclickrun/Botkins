// One timeout for all visible prompt cache labels, including individual rows in Usage.
import { useMemo, useSyncExternalStore } from "react";
import { useAppActive } from "@/state/useAppActive";
import { useOnShow } from "@/ui/useOnShow";
import { type ChatCacheState, resolveCacheState } from "./cacheWindow";

type Cache = ChatCacheState | null | undefined;

/** The first instant at which the rounded minutes, warning colour or status changes. */
export function nextCacheChange(cache: Cache, now: number): number {
  const { status, expiresAt, ttlMismatch } = resolveCacheState(cache, now);
  if (expiresAt === null || expiresAt <= now) return Infinity;
  if (status === "estimated") return expiresAt;
  if (status !== "warm") return Infinity;
  const left = expiresAt - now;
  if (left < 60_000) return expiresAt;
  // Math.round(1.5) is still 2. The "<1m" label also starts strictly below one minute.
  const rounded = Math.round(left / 60_000);
  const label = expiresAt - Math.max(60_000, (rounded - 0.5) * 60_000) + 1;
  return !ttlMismatch && left > 120_000 ? Math.min(label, expiresAt - 120_000) : label;
}

const deadlines = new Map<() => void, number>();
let timer: ReturnType<typeof setTimeout> | undefined;
let armed = Infinity;

function schedule() {
  let first = Infinity;
  for (const at of deadlines.values()) first = Math.min(first, at);
  if (first === armed) return;
  clearTimeout(timer);
  armed = first;
  if (!Number.isFinite(first)) return;
  timer = setTimeout(() => {
    armed = Infinity;
    const now = Date.now();
    for (const [notify, at] of deadlines) {
      if (at <= now) {
        deadlines.delete(notify);
        notify();
      }
    }
    schedule();
  }, Math.max(0, Math.min(first - Date.now(), 2_147_483_647)));
}

function reader(cache: Cache, active: boolean) {
  let now = Date.now();
  return {
    get: () => now,
    subscribe(notify: () => void) {
      if (!active) return () => {};
      const tick = () => {
        now = Date.now();
        const next = nextCacheChange(cache, now);
        if (Number.isFinite(next)) deadlines.set(tick, next);
        notify();
      };
      // Keep the render snapshot unless a boundary passed before the effect ran.
      const first = nextCacheChange(cache, now);
      if (first <= Date.now()) tick();
      else if (Number.isFinite(first)) deadlines.set(tick, first);
      if ((deadlines.get(tick) ?? Infinity) < armed) schedule();
      return () => {
        const earliest = deadlines.get(tick) === armed;
        if (deadlines.delete(tick) && earliest) schedule();
      };
    },
  };
}

export function useCacheVisible() {
  return useAppActive(useOnShow());
}

export function useCacheClock(cache: Cache, visible: boolean) {
  const clock = useMemo(() => reader(cache, visible), [cache, visible]);
  return useSyncExternalStore(clock.subscribe, clock.get);
}
