import { useSyncExternalStore } from "react";
import { inboxDay } from "../../../desktop/src/shared/inboxUpdates";

// Screens and badges share one local-midnight timer. Resume also covers a suspended timer or a time zone change.
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
const today = () => inboxDay(Date.now()).start;
const skip = () => () => {};

export function refreshInboxDay() {
  clearTimeout(timer);
  if (!listeners.size) return;
  const now = Date.now();
  timer = setTimeout(refreshInboxDay, Math.max(1, inboxDay(now).end - now));
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) refreshInboxDay();
  return () => {
    listeners.delete(listener);
    if (!listeners.size) clearTimeout(timer);
  };
}

export function useInboxDay(enabled = true) {
  return useSyncExternalStore(enabled ? subscribe : skip, today);
}
