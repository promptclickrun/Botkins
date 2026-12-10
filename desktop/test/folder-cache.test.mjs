// The folder listing cache shared by the Files tab and artifact lists of both apps (src/shared/folderCache.ts),
// and the paged rows of the file tree (src/shared/fileTree.ts): a folder opened again shows its kept rows,
// is read again behind them, and a change on the computer, a refresh or a reconnect empties what is kept.
import test from "node:test";
import assert from "node:assert/strict";
import { cacheKey, createPrefetcher, FolderCache } from "../src/shared/folderCache.ts";
import { flattenTree, readyFolder, withPage } from "../src/shared/fileTree.ts";

const later = () => {
  let settle;
  const promise = new Promise((resolve, reject) => (settle = { resolve, reject }));
  return { promise, ...settle };
};

test("a hit shows at once, the read behind it replaces it, and a watcher event empties the cache", async () => {
  const cache = new FolderCache(10);
  const key = cacheKey("chat", "/w/src");
  let reads = 0;
  const read = (value) => () => (reads++, Promise.resolve(value));
  assert.equal(cache.peek(key), undefined, "nothing kept: the app shows the loading grid");
  assert.equal(await cache.load(key, read("first")), "first");
  assert.equal(cache.peek(key).value, "first", "opened again: the kept rows show at once");
  // The read behind it: dropped first so a new answer is asked for, then kept.
  cache.drop(key);
  assert.equal(await cache.load(key, read("second")), "second");
  assert.equal(cache.peek(key).value, "second");
  assert.equal(reads, 2);
  // Two asks at once share one read.
  const one = later();
  const a = cache.load(cacheKey("chat", "/w/docs"), () => (reads++, one.promise));
  const b = cache.load(cacheKey("chat", "/w/docs"), () => (reads++, Promise.resolve("never")));
  one.resolve("docs");
  assert.deepEqual(await Promise.all([a, b]), ["docs", "docs"]);
  assert.equal(reads, 3);
  // The computer's files changed (the artifact index's revision moved): nothing old is shown.
  cache.clear();
  assert.equal(cache.peek(key), undefined);
  assert.equal(cache.size, 0);
});

test("an answer to a request made before a clear or a drop is not kept", async () => {
  const cache = new FolderCache(10);
  const slow = later();
  const asked = cache.load("k", () => slow.promise);
  cache.clear();
  slow.resolve("stale");
  assert.equal(await asked, "stale", "its caller still gets it");
  assert.equal(cache.peek("k"), undefined, "but the cache does not keep it");
  const again = later();
  const second = cache.load("k", () => again.promise);
  cache.drop("k");
  again.resolve("old");
  await second;
  assert.equal(cache.peek("k"), undefined);
  // A failed read keeps nothing and is asked again next time.
  await assert.rejects(cache.load("k", () => Promise.reject(new Error("gone"))), /gone/);
  assert.equal(await cache.load("k", () => Promise.resolve("back")), "back");
});

test("the cache keeps the most recently used folders, at most its size", async () => {
  const cache = new FolderCache(2);
  cache.set("a", 1);
  cache.set("b", 2);
  cache.peek("a");
  cache.set("c", 3);
  assert.deepEqual([cache.peek("a")?.value, cache.peek("b")?.value, cache.peek("c")?.value], [1, undefined, 3]);
  assert.notEqual(cacheKey("chat-1", "/a"), cacheKey("chat-1/", "a"), "a chat and a path never run into each other");
});

test("a prefetch waits for the pointer to rest, is cancelled by leaving, and does nothing after unmount", async () => {
  const runs = [];
  const prefetch = createPrefetcher(20);
  prefetch.hover("/a", () => runs.push("/a"));
  prefetch.hover("/b", () => runs.push("/b"));
  await new Promise((done) => setTimeout(done, 40));
  assert.deepEqual(runs, ["/b"], "moving on to another folder cancels the first");
  prefetch.hover("/c", () => runs.push("/c"));
  prefetch.leave("/c");
  prefetch.hover("/d", () => runs.push("/d"));
  prefetch.stop();
  prefetch.hover("/e", () => runs.push("/e"));
  await new Promise((done) => setTimeout(done, 40));
  assert.deepEqual(runs, ["/b"], "left, or unmounted: nothing more runs");
});

test("a paged folder shows Show more with what is left, and the next page joins without repeats", () => {
  const TOP = "/w";
  const file = (name) => ({ name, path: TOP + "/" + name, kind: "file", size: 1, mtime: 1 });
  const first = readyFolder({ entries: [file("a"), file("b")], omitted: 3 }, 0, 2);
  assert.equal(first.next, 2);
  const rows = flattenTree({ top: TOP, folders: { [TOP]: first }, expanded: new Set() });
  assert.deepEqual(rows.at(-1), { type: "note", key: TOP + "\u0000more", depth: 0, tone: "muted", text: "Show more (3 left)", more: TOP });
  // A computer from before pages sent more than asked: no Show more, the old words.
  const old = readyFolder({ entries: Array.from({ length: 4 }, (_, i) => file("o" + i)), omitted: 7 }, 0, 2);
  assert.equal(old.next, undefined);
  assert.equal(flattenTree({ top: TOP, folders: { [TOP]: old }, expanded: new Set() }).at(-1).text, "7 more not shown");
  const loading = flattenTree({ top: TOP, folders: { [TOP]: { ...first, loadingMore: true } }, expanded: new Set() });
  assert.equal(loading.at(-1).text, "Loading more…");
  const joined = withPage(first, { entries: [file("b"), file("c"), file("d")], omitted: 1 }, 2);
  assert.deepEqual(joined.entries.map((e) => e.name), ["a", "b", "c", "d"]);
  assert.deepEqual([joined.omitted, joined.next], [1, 5]);
  const done = withPage(joined, { entries: [file("e")], omitted: 0 }, 5);
  assert.deepEqual([done.entries.length, done.omitted, done.next], [5, 0, undefined]);
});
