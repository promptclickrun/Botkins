// What the person has typed in each chat's message box, kept outside React's state of the whole
// window: a keystroke tells only the message box of that chat, so the window does not draw again for
// every letter. Kept for the window's session only, as the drafts always were.
import { useCallback, useSyncExternalStore } from "react";

type Drafts = Record<string, string>;

export class DraftStore {
  private values: Drafts = {};
  private listeners = new Map<string, Set<() => void>>();

  /** Every draft, by chat id ("home" for Home's box). */
  all = (): Readonly<Drafts> => this.values;
  get = (key: string) => this.values[key] ?? "";
  /** Changes the drafts as a state setter would: `next` is the new drafts, or makes them from the old. */
  set = (next: Drafts | ((prev: Readonly<Drafts>) => Drafts)) => {
    const prev = this.values;
    const made = typeof next === "function" ? next(prev) : next;
    if (made === prev) return;
    this.values = made;
    for (const [key, listeners] of this.listeners) if ((prev[key] ?? "") !== (made[key] ?? "")) for (const fn of [...listeners]) fn();
  };
  subscribe = (key: string, fn: () => void) => {
    const listeners = this.listeners.get(key) ?? new Set();
    this.listeners.set(key, listeners);
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
      if (!listeners.size) this.listeners.delete(key);
    };
  };
}

/** One chat's draft, read so that only the component that shows it draws again when it changes. */
export function useDraft(store: DraftStore, key: string) {
  const subscribe = useCallback((fn: () => void) => store.subscribe(key, fn), [store, key]);
  return useSyncExternalStore(subscribe, () => store.get(key));
}
