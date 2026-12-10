// A small cache of what was used last: bounded by its number of entries and by their total weight
// (the caller's measure, such as text length), and an entry not used within `ttlMs` is forgotten.
// The chat keeps parsed Markdown in one, so a chat the person returns to within a few minutes is not
// parsed again (src/RichText.tsx).

export class RecentCache<V> {
  private map = new Map<string, { value: V; weight: number; used: number }>();
  private total = 0;
  private readonly limits: { entries: number; weight: number; ttlMs: number; now: () => number; sweep: boolean };
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** `sweep`: also forget unused entries on a timer, so a cache nobody adds to does not keep them for good. */
  constructor(limits: { entries: number; weight: number; ttlMs: number; now?: () => number; sweep?: boolean }) {
    this.limits = { now: () => Date.now(), sweep: false, ...limits };
  }

  /** Forgets every entry not used within `ttlMs`. */
  prune() {
    const now = this.limits.now();
    for (const [key, entry] of this.map) if (now - entry.used > this.limits.ttlMs) this.drop(key);
  }

  private arm() {
    if (!this.limits.sweep || this.timer || !this.map.size) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.prune();
      this.arm();
    }, this.limits.ttlMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  get size() {
    return this.map.size;
  }

  get(key: string): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    const now = this.limits.now();
    if (now - entry.used > this.limits.ttlMs) {
      this.drop(key);
      return undefined;
    }
    // A Map keeps insertion order: moving the entry to the end makes it the newest.
    this.map.delete(key);
    entry.used = now;
    this.map.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V, weight: number) {
    this.drop(key);
    if (weight > this.limits.weight) return;
    const now = this.limits.now();
    this.map.set(key, { value, weight, used: now });
    this.total += weight;
    for (const [oldest, entry] of this.map) {
      const stale = now - entry.used > this.limits.ttlMs;
      if (!stale && this.map.size <= this.limits.entries && this.total <= this.limits.weight) break;
      this.drop(oldest);
    }
    this.arm();
  }

  private drop(key: string) {
    const entry = this.map.get(key);
    if (!entry) return;
    this.map.delete(key);
    this.total -= entry.weight;
  }
}
