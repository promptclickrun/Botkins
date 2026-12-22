import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { dismissedRefs, UNDO_MS, withDismissals } from "./shared/dismissals.ts";
import { storageKey } from "./storage";
import type { State } from "./types";

// The rule is shared with the phone (shared/dismissals.ts). This is where this window keeps it: the key
// the old Inbox saved under, so what was put aside before an update stays aside for the rest of the day.
const listeners = new Set<() => void>();
/** A choice the store had no room for still counts while the window is open. */
const unsaved = new Map<string, string>();
let version = 0;
const changed = () => {
  version++;
  for (const notify of listeners) notify();
};
/** Another window of this computer. */
function stored(event: StorageEvent) {
  if (event.key && !event.key.includes(".inbox.dismissed.")) return;
  if (event.key) unsaved.delete(event.key);
  else unsaved.clear();
  changed();
}
function subscribe(notify: () => void) {
  if (!listeners.size) window.addEventListener("storage", stored);
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
    if (!listeners.size) window.removeEventListener("storage", stored);
  };
}
function read(key: string): unknown {
  try {
    return JSON.parse(unsaved.get(key) ?? localStorage.getItem(key) ?? "null");
  } catch {
    return null; // A lost preference must never hide a request.
  }
}

export type Dismissals = {
  hides: (ref: string) => boolean;
  /** Just put aside: Undo is offered for these. */
  undo: readonly string[];
  dismiss: (ref: string) => void;
  restore: (refs: readonly string[]) => void;
};

export function useDismissals(state: State | null | undefined, day: number): Dismissals {
  const profile = state?.profile?.profile?.profileId;
  const key = useMemo(() => storageKey(`inbox.dismissed.${JSON.stringify(profile ?? null)}`), [profile]);
  const revision = useSyncExternalStore(subscribe, () => version);
  const refs = useMemo(() => dismissedRefs(read(key), day), [key, day, revision]);
  const [undo, setUndo] = useState<readonly string[]>([]);
  useEffect(() => {
    if (!undo.length) return;
    const timer = setTimeout(() => setUndo([]), UNDO_MS);
    return () => clearTimeout(timer);
  }, [undo]);
  return useMemo(() => {
    const save = (list: readonly string[], hide: boolean) => {
      const value = JSON.stringify(withDismissals(read(key), day, list, hide));
      try {
        localStorage.setItem(key, value);
        unsaved.delete(key);
      } catch {
        unsaved.set(key, value);
      }
      changed();
    };
    return {
      hides: (ref) => refs.has(ref),
      undo,
      dismiss: (ref) => { save([ref], true); setUndo([ref]); },
      restore: (list) => { save(list, false); setUndo([]); },
    };
  }, [key, day, refs, undo]);
}
