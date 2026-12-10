// What a folder held when it was last listed, kept so that a folder opened again shows at once and is
// then read again behind it (stale while revalidate). Shared by the desktop app's Files tab and
// artifact list (src/FilesPanel.tsx, src/SidePane.tsx) and the phone's (mobile/src/features/files/,
// mobile/src/features/artifacts/). Each app clears it when the computer says its files changed (the
// artifact index's revision, which its file watcher moves), on an explicit refresh, and when the link
// comes back or the computer changes. Pure: no React, DOM or native code.

export type CacheEntry<T> = { value: T; at: number };

/**
 * Listings by key (see `cacheKey`), the most recently used kept, at most `max`. `load` asks once for a
 * key while an answer is on its way. Each request carries the cache's generation when it was asked; a
 * `clear` or a `drop` of its key moves on, so an answer to an older request is handed to its caller but
 * not kept, and a listing from before a refresh never outlives it.
 */
export class FolderCache<T> {
  private entries = new Map<string, CacheEntry<T>>();
  private flying = new Map<string, { generation: number; promise: Promise<T> }>();
  /** Reads ahead of a click (a hover): a click joins one, and reads for itself if it failed. */
  private ahead = new Map<string, Promise<T>>();
  private generation = 0;
  private readonly max: number;
  private readonly now: () => number;

  constructor(max = 200, now: () => number = () => Date.now()) {
    this.max = max;
    this.now = now;
  }

  /** What is kept for a key, without asking. */
  peek(key: string): CacheEntry<T> | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(key: string, value: T) {
    this.entries.delete(key);
    this.entries.set(key, { value, at: this.now() });
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value as string);
  }

  /** Asks for a key (once while an answer is on its way) and keeps the answer. */
  load(key: string, fetch: () => Promise<T>): Promise<T> {
    const flying = this.flying.get(key);
    if (flying) return flying.promise;
    const generation = this.generation;
    // A read ahead on its way is joined; a refusal or failure of it (a folder read only on a click) reads again.
    const ahead = this.ahead.get(key);
    this.ahead.delete(key);
    const promise: Promise<T> = (ahead ? ahead.catch(() => fetch()) : fetch()).then(
      (value) => {
        // Kept only while this is still the request on its way for the key: a clear or a drop took it out.
        if (this.flying.get(key)?.promise === promise) {
          this.flying.delete(key);
          if (generation === this.generation) this.set(key, value);
        }
        return value;
      },
      (error: unknown) => {
        if (this.flying.get(key)?.promise === promise) this.flying.delete(key);
        throw error;
      },
    );
    this.flying.set(key, { generation, promise });
    return promise;
  }

  /**
   * Reads a key ahead of a click, unless it is kept or already being read. Its answer is kept as `load`'s
   * is; a failure keeps nothing and says nothing (a click then reads for itself). Resolves when the read
   * ends, at once when none started; it never rejects.
   */
  prefetch(key: string, fetch: () => Promise<T>): Promise<void> {
    if (this.entries.has(key) || this.flying.has(key) || this.ahead.has(key)) return Promise.resolve();
    const generation = this.generation;
    const promise = fetch();
    this.ahead.set(key, promise);
    return promise.then(
      (value) => {
        if (this.ahead.get(key) !== promise) return;
        this.ahead.delete(key);
        if (generation === this.generation) this.set(key, value);
      },
      () => {
        if (this.ahead.get(key) === promise) this.ahead.delete(key);
      },
    );
  }

  /** Whether a key is kept or being read, ahead of a click or for one. */
  has(key: string) {
    return this.entries.has(key) || this.flying.has(key) || this.ahead.has(key);
  }

  /** Forgets one key and any answer on its way for it. */
  drop(key: string) {
    this.entries.delete(key);
    this.flying.delete(key);
    this.ahead.delete(key);
  }

  /** Forgets everything: the computer's files changed, the person refreshed, or the link came back. */
  clear() {
    this.entries.clear();
    this.flying.clear();
    this.ahead.clear();
    this.generation++;
  }

  get size() {
    return this.entries.size;
  }
}

/** A cache key from its parts (a computer, a chat or bot, a path), which never run into each other. */
export const cacheKey = (...parts: (string | number | undefined | null)[]) => parts.map((part) => String(part ?? "")).join("\u0000");

/**
 * Asks for a folder's children a moment after the pointer rests on it (or the keyboard reaches it), so a
 * click finds them read. Another folder starts the wait again; `leave` and `stop` (on unmount) cancel
 * what has not started, and nothing runs after `stop`.
 */
export function createPrefetcher(delayMs = 120) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: string | undefined;
  let stopped = false;
  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    pending = undefined;
  };
  return {
    hover(key: string, run: () => void) {
      if (stopped || pending === key) return;
      cancel();
      pending = key;
      timer = setTimeout(() => {
        timer = undefined;
        pending = undefined;
        if (!stopped) run();
      }, delayMs);
    },
    leave(key?: string) {
      if (key === undefined || key === pending) cancel();
    },
    stop() {
      stopped = true;
      cancel();
    },
  };
}
