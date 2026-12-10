// The cache of parsed Markdown (src/recentCache.ts): bounded by entries and by size, drops what
// was not used for a while, and keeps what was used last.
import test from "node:test";
import assert from "node:assert/strict";
import { RecentCache } from "../src/recentCache.ts";

test("keeps the most recently used entries within its count", () => {
  const cache = new RecentCache({ entries: 2, weight: 1e9, ttlMs: 1e9, now: () => 0 });
  cache.set("a", 1, 1);
  cache.set("b", 2, 1);
  assert.equal(cache.get("a"), 1); // a is now the newest
  cache.set("c", 3, 1);
  assert.equal(cache.get("b"), undefined);
  assert.equal(cache.get("a"), 1);
  assert.equal(cache.get("c"), 3);
});

test("drops the oldest entries past its total weight", () => {
  const cache = new RecentCache({ entries: 100, weight: 10, ttlMs: 1e9, now: () => 0 });
  cache.set("a", "x", 6);
  cache.set("b", "y", 6);
  assert.equal(cache.get("a"), undefined);
  assert.equal(cache.get("b"), "y");
  cache.set("huge", "z", 11);
  assert.equal(cache.get("huge"), undefined, "an entry heavier than the whole cache is not kept");
  assert.equal(cache.get("b"), "y");
});

test("forgets an entry not used within its time", () => {
  let now = 0;
  const cache = new RecentCache({ entries: 10, weight: 1e9, ttlMs: 1000, now: () => now });
  cache.set("a", 1, 1);
  now = 900;
  assert.equal(cache.get("a"), 1);
  now = 1800;
  assert.equal(cache.get("a"), 1, "a use keeps it");
  now = 2900;
  assert.equal(cache.get("a"), undefined);
  assert.equal(cache.size, 0);
});

test("entries nobody used for a while can be forgotten without a new one being added", () => {
  let now = 0;
  const cache = new RecentCache({ entries: 10, weight: 1e9, ttlMs: 1000, now: () => now });
  cache.set("old", 1, 5);
  now = 600;
  cache.set("fresh", 2, 5);
  now = 1200;
  cache.prune();
  assert.equal(cache.size, 1, "the entry past its time is gone, the other stays");
  assert.equal(cache.get("fresh"), 2);
  now = 5000;
  cache.prune();
  assert.equal(cache.size, 0);
  // Its weight went with it: a heavy entry fits again.
  const tight = new RecentCache({ entries: 10, weight: 10, ttlMs: 1000, now: () => now });
  tight.set("a", 1, 8);
  now += 2000;
  tight.prune();
  tight.set("b", 2, 8);
  assert.equal(tight.get("b"), 2);
});
