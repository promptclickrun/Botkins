// The folder listing cache shared by the Files tab and artifact lists of both apps (src/shared/folderCache.ts),
// and the paged rows of the file tree (src/shared/fileTree.ts): a folder opened again shows its kept rows,
// is read again behind them, and a change on the computer, a refresh or a reconnect empties what is kept.
import test from "node:test";
import assert from "node:assert/strict";
import { cacheKey, createPrefetcher, FolderCache } from "../src/shared/folderCache.ts";
import { flattenTree, freshFirstPage, prefetchable, readyFolder, withPage } from "../src/shared/fileTree.ts";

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
  const first = readyFolder({ entries: [file("a"), file("b")], omitted: 3 }, 2);
  assert.deepEqual(first.next, { kind: "file", name: "b" }, "the next page starts after the last entry shown");
  const rows = flattenTree({ top: TOP, folders: { [TOP]: first }, expanded: new Set() });
  assert.deepEqual(rows.at(-1), { type: "note", key: TOP + "\u0000more", depth: 0, tone: "muted", text: "Show more (3 left)", more: TOP });
  // A computer from before pages sent more than asked: no Show more, the old words.
  const old = readyFolder({ entries: Array.from({ length: 4 }, (_, i) => file("o" + i)), omitted: 7 }, 2);
  assert.equal(old.next, undefined);
  assert.equal(flattenTree({ top: TOP, folders: { [TOP]: old }, expanded: new Set() }).at(-1).text, "7 more not shown");
  const loading = flattenTree({ top: TOP, folders: { [TOP]: { ...first, loadingMore: true } }, expanded: new Set() });
  assert.equal(loading.at(-1).text, "Loading more…");
  const joined = withPage(first, { entries: [file("b"), file("c"), file("d")], omitted: 1 });
  assert.deepEqual(joined.entries.map((e) => e.name), ["a", "b", "c", "d"]);
  assert.deepEqual([joined.omitted, joined.next], [1, { kind: "file", name: "d" }]);
  const done = withPage(joined, { entries: [file("e")], omitted: 0 });
  assert.deepEqual([done.entries.length, done.omitted, done.next], [5, 0, undefined]);
});

test("a refresh of the first page keeps the later pages already shown, and a Show more on its way", () => {
  const TOP = "/w";
  const file = (name) => ({ name, path: TOP + "/" + name, kind: "file", size: 1, mtime: 1 });
  const shown = { ...withPage(readyFolder({ entries: [file("a"), file("b")], omitted: 3 }, 2), { entries: [file("c"), file("d")], omitted: 1 }, 2), loadingMore: true };
  // Read again behind it: "b" was removed, "b2" added. Page 1 is now a, b2 (and c moved up into it).
  const fresh = freshFirstPage(shown, { entries: [file("a"), file("b2")], omitted: 3 }, 2);
  assert.deepEqual(fresh.entries.map((e) => e.name), ["a", "b2", "c", "d"], "page 2 stays; nothing paged to is taken back");
  assert.equal(fresh.loadingMore, true, "a Show more on its way keeps going");
  assert.deepEqual(fresh.next, { kind: "file", name: "d" }, "the next page still starts after the last row shown");
  // With only the first page shown, the fresh one replaces it.
  const one = freshFirstPage(readyFolder({ entries: [file("a"), file("b")], omitted: 3 }, 2), { entries: [file("a"), file("x")], omitted: 2 }, 2);
  assert.deepEqual([one.entries.map((e) => e.name), one.next], [["a", "x"], { kind: "file", name: "x" }]);
});

test("a refresh while a Show more is on its way loses no entry and keeps the page going", () => {
  const TOP = "/w";
  const file = (name) => ({ name, path: TOP + "/" + name, kind: "file", size: 1, mtime: 1 });
  // a, b, c shown; Show more asks after "c".
  const first = readyFolder({ entries: [file("a"), file("b"), file("c")], omitted: 3 }, 3);
  const asked = first.next;
  const waiting = { ...first, loadingMore: true };
  // "a0" added; the refresh answers a, a0, b (c moved to page 2).
  const fresh = freshFirstPage(waiting, { entries: [file("a"), file("a0"), file("b")], omitted: 4 }, 3);
  assert.equal(fresh.loadingMore, true, "the Show more on its way keeps going");
  // The page asked after "c" lands: d, e, f.
  const landed = withPage(fresh, { entries: [file("d"), file("e"), file("f")], omitted: 0 }, 3, asked);
  const names = landed.entries.map((e) => e.name);
  assert.deepEqual(names.slice(0, 3), ["a", "a0", "b"]);
  assert.ok(!names.includes("c") ? landed.next !== undefined : true, "c is never out of reach: shown, or a Show more is left");
  assert.deepEqual(names, [...names].sort(), "rows stay in the list's order");
  // Paging on reaches c.
  if (!names.includes("c")) {
    const after = landed.next;
    const rest = withPage(landed, { entries: [file("c"), file("d"), file("e"), file("f")], omitted: 0 }, 3, after);
    assert.ok(rest.entries.some((e) => e.name === "c"));
  }
});

test("a refresh after the last page keeps a way to the entries added since", () => {
  const TOP = "/w";
  const file = (name) => ({ name, path: TOP + "/" + name, kind: "file", size: 1, mtime: 1 });
  // All of a..d shown over two pages; nothing left.
  const all = withPage(readyFolder({ entries: [file("a"), file("b")], omitted: 2 }, 2), { entries: [file("c"), file("d")], omitted: 0 }, 2);
  assert.equal(all.next, undefined);
  // "e" added at the end: the refresh answers a, b and leaves 3 out.
  const fresh = freshFirstPage(all, { entries: [file("a"), file("b")], omitted: 3 }, 2);
  assert.deepEqual(fresh.entries.map((e) => e.name), ["a", "b", "c", "d"]);
  assert.ok(fresh.omitted > 0 && fresh.next !== undefined, "a Show more is offered");
  const rows = flattenTree({ top: TOP, folders: { [TOP]: fresh }, expanded: new Set() });
  assert.ok(rows.at(-1).more, "the last row is a Show more, not \"N more not shown\"");
  // Later pages' rows deleted: the computer still leaves some out, so paging stays.
  const gone = freshFirstPage(all, { entries: [file("a"), file("b")], omitted: 1 }, 2);
  assert.ok(gone.omitted > 0 && gone.next !== undefined);
});

test("a read ahead joins a click, says nothing when refused, and a click then reads for itself", async () => {
  const cache = new FolderCache(10);
  let reads = 0;
  await cache.prefetch("k", () => (reads++, Promise.reject(new Error("That folder is read when it is opened."))));
  assert.equal(cache.peek("k"), undefined, "a refused read ahead keeps nothing");
  assert.equal(await cache.load("k", () => (reads++, Promise.resolve("clicked"))), "clicked");
  assert.equal(reads, 2);
  const slow = later();
  const ahead = cache.prefetch("j", () => (reads++, slow.promise));
  const click = cache.load("j", () => (reads++, Promise.resolve("never")));
  slow.resolve("ahead");
  assert.equal(await click, "ahead", "a click while the read ahead is on its way joins it");
  await ahead;
  assert.equal(reads, 3);
  assert.equal(await cache.prefetch("j", () => (reads++, Promise.resolve("again"))), undefined);
  assert.equal(reads, 3, "nothing is read ahead for a folder already kept");
});

test("nothing a Mac guards with a question is read ahead of a click", () => {
  for (const path of ["/Users/ana/Desktop", "/Users/ana/Documents/taxes", "/Users/ana/Downloads", "/Users/ana/Library", "/Volumes/Backup", "/Volumes"])
    assert.equal(prefetchable(path), false, path);
  assert.equal(prefetchable("/home/ana/Documents", "/home/ana"), false, "the home folder the computer named");
  for (const path of ["/Users/ana", "/Users/ana/Code/app", "/Users/ana/.config", "/srv/work/Documents", "/home/ana/Code"]) assert.equal(prefetchable(path), true, path);
});
