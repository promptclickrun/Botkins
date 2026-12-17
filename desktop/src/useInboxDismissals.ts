import { useMemo, useSyncExternalStore } from "react";
import { storageKey } from "./storage";
import type { State } from "./types";

// The sidebar and Inbox mount separately. Storage events only reach *other* windows.
const listeners = new Set<() => void>();
const unsaved = new Map<string, string>();
let version = 0;
function changed() {
  version++;
  for (const notify of listeners) notify();
}
function storageChanged(event: StorageEvent) {
  if (!event.key || event.key.includes(".inbox.dismissed.")) {
    if (event.key) unsaved.delete(event.key);
    else unsaved.clear();
    changed();
  }
}
function subscribe(notify: () => void) {
  if (!listeners.size) window.addEventListener("storage", storageChanged);
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
    if (!listeners.size) window.removeEventListener("storage", storageChanged);
  };
}

function read(key: string, day: number): Set<string> {
  try {
    const saved = JSON.parse(unsaved.get(key) ?? localStorage.getItem(key) ?? "null");
    if (saved?.day === day && Array.isArray(saved.refs)) return new Set(saved.refs.filter((ref: unknown) => typeof ref === "string"));
  } catch { /* A missing preference must never hide an actionable request. */ }
  return new Set();
}

export function useInboxDismissals(state: State | null | undefined, day: number) {
  const profile = state?.profile?.profile?.profileId;
  const key = useMemo(() => storageKey(`inbox.dismissed.${JSON.stringify(profile ?? null)}`), [profile]);
  const revision = useSyncExternalStore(subscribe, () => version);
  const dismissed = useMemo(() => read(key, day), [key, day, revision]);
  // Keep just today's opaque references. Merge with the latest view, including changes
  // from other windows. Each reference already carries its source computer and person.
  function setDismissed(refs: string[], hide: boolean) {
    const next = read(key, day);
    for (const ref of refs) {
      if (hide) next.add(ref);
      else next.delete(ref);
    }
    const value = JSON.stringify({ day, refs: [...next] });
    try {
      localStorage.setItem(key, value);
      unsaved.delete(key);
    } catch { unsaved.set(key, value); }
    changed();
  }
  return { dismissed, setDismissed };
}
