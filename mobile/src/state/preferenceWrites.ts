import type { StoreApi } from "zustand";
import { showToast } from "./store";

export type PreferenceEdit<T> = {
  current: () => boolean;
  done: (ok: boolean, before: T) => void;
};

/** Draw immediately, but serialize only confirmed choices plus the single edit being saved. */
export function preferenceWrites<T extends object>(
  store: StoreApi<T>,
  persist: (value: T) => Promise<void>,
  publish: (patch: Partial<T>, before: T) => void,
) {
  let confirmed = store.getState();
  let tail: Promise<void> | undefined;
  const pending: Partial<T>[] = [];

  function hydrate(value: T) {
    confirmed = value;
    store.setState(Object.assign({}, value, ...pending), true);
  }

  function write(patch: Partial<T>, edit?: PreferenceEdit<T>, ready?: Promise<void>) {
    const previous = store.getState();
    if (!pending.length) confirmed = previous;
    pending.push(patch);
    tail = (tail ?? ready ?? Promise.resolve()).then(async () => {
      const before = confirmed;
      const next = { ...before, ...patch };
      try {
        await persist(next);
      } catch {
        pending.shift();
        // A later edit may cover only part of this one, e.g. the dark half of a theme.
        const rollback: Partial<T> = {};
        for (const key of Object.keys(patch) as (keyof T)[]) {
          if (!pending.some(later => key in later) && store.getState()[key] === patch[key]) rollback[key] = before[key];
        }
        if (Object.keys(rollback).length) store.setState(rollback);
        if (edit) edit.done(false, before);
        else showToast("Couldn't save this preference on this phone.", "error");
        return;
      }
      pending.shift();
      confirmed = next;
      if (edit?.current()) publish(patch, before);
      edit?.done(true, before);
    });
    store.setState(patch);
    // Non-editor callers include remote sync: its no-echo guard is synchronous.
    if (!edit) publish(patch, previous);
  }
  return { hydrate, write };
}
