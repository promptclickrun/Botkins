// The rule is shared with the desktop (desktop/src/shared/dismissals.ts). This is where the phone keeps it: today's
// fingerprints in `inboxDismissed`, as before Face, so what was put aside before an update stays aside that day.
import { useMemo, useSyncExternalStore } from "react";
import { dismissedRefs, UNDO_MS, withDismissals } from "../../../desktop/src/shared/dismissals";
import { fingerprint } from "./fingerprint";
import { setPrefs, usePrefs } from "./prefs";
import { useInboxDay } from "./useInboxDay";

export const useSavedDismissals = () => usePrefs((prefs) => prefs.inboxDismissed);

/** What this phone hides on `day`. Nothing is hashed while nothing is hidden. */
export function hiddenRefs(saved: unknown, day: number): (ref: string) => boolean {
  const kept = dismissedRefs(saved, day);
  return kept.size ? (ref) => kept.has(fingerprint(ref)) : () => false;
}

/** Saves fingerprints put aside, or brought back. A press that was made before midnight does nothing after it. */
export function saveDismissals(day: number, keys: readonly string[], hide: boolean) {
  if (!keys.length || day !== new Date().setHours(0, 0, 0, 0)) return;
  setPrefs({ inboxDismissed: withDismissals(usePrefs.getState().inboxDismissed, day, keys, hide) });
}

// Undo outlives the row that was pressed, and the list with it when that was its last row.
let undo: readonly string[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();
function offerUndo(refs: readonly string[]) {
  clearTimeout(timer);
  undo = refs;
  if (refs.length) timer = setTimeout(offerUndo, UNDO_MS, []);
  for (const notify of listeners) notify();
}
function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

export type Dismissals = { hides: (ref: string) => boolean; /** Just put aside. */ undo: readonly string[]; dismiss: (ref: string) => void; restore: (refs: readonly string[]) => void };
export function useDismissals(): Dismissals {
  const day = useInboxDay();
  const recent = useSyncExternalStore(subscribe, () => undo);
  const saved = useSavedDismissals();
  return useMemo(() => ({
    hides: hiddenRefs(saved, day),
    undo: recent,
    dismiss: (ref) => { saveDismissals(day, [fingerprint(ref)], true); offerUndo([ref]); },
    restore: (refs) => { saveDismissals(day, refs.map(fingerprint), false); offerUndo([]); },
  }), [day, recent, saved]);
}
