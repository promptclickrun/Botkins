// The chat cache on the device (src/state/chatCache*.ts): chats kept as rows in SQLite so a chat the
// person opened comes back at once. These run the real SQL on Node's SQLite through a stand-in for
// expo-sqlite (tests/sqlite-stand-in.ts): one row per changed message, nothing written mid-reply or
// while a list scrolls, caps that drop the least recently opened chat first, nothing left readable
// of a deleted chat or a removed computer, computers kept apart, and a bad database replaced.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { Message, Run } from "../src/link/types";
import { type ChatDb, openChatDb } from "../src/state/chatCacheDb";
import { createChatCache } from "../src/state/chatCache";
import { CHAT_CACHE_SCHEMA, CHAT_LIMITS, cacheScopeOf, planChatWrite, type Written } from "../src/state/chatCacheLogic";
import { clearListScrolling, isListScrolling, SCROLL_STALE_MS, scrollGateHandlers, setListScrolling, setScrollClock, whenScrollIdle } from "../src/state/scrollGate";
import { applyParts, type ChatView, useApp } from "../src/state/store";
import { expoSqliteStandIn } from "./sqlite-stand-in";

const SINGLE_A = cacheScopeOf({ key: "single:a", primaryId: null });
const SINGLE_B = cacheScopeOf({ key: "single:b", primaryId: null });

function message(i: number, extra: Partial<Message> = {}): Message {
  return { role: i % 2 ? "assistant" : "user", text: "message " + i, time: 1000 + i, ...(i % 2 ? { runId: "run-" + i } : {}), ...extra } as Message;
}
function chatView(count: number, { from = 0, chatId = "c", fork }: { from?: number; chatId?: string; fork?: string } = {}): ChatView {
  const messages = Array.from({ length: count }, (_, i) => message(from + i));
  const runs: Record<string, Run> = {};
  for (const m of messages) if (m.runId) runs[m.runId] = { id: m.runId, chatId, status: "Done", steps: [] } as unknown as Run;
  return { ...(fork && { activeFork: fork }), from, total: from + count, messages, runs };
}
const freshWritten = (): Written => ({ disk: null, floor: 0, messages: new Map(), runs: new Map(), todos: undefined });

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-chat-cache-"));
  const sqlite = expoSqliteStandIn();
  const native = { driver: sqlite.module, directory: pathToFileURL(dir).href };
  t.after(() => {
    sqlite.closeAll();
    rmSync(dir, { recursive: true, force: true });
  });
  const inserts = (table: "messages" | "runs" | "chats", from = 0) => sqlite.log.slice(from).filter((entry) => entry.sql.includes("INTO " + table)).length;
  const rawFiles = () => readdirSync(dir).filter((name) => name.startsWith("chats.db")).map((name) => readFileSync(join(dir, name)).toString("latin1")).join("");
  return { dir, sqlite, native, inserts, rawFiles };
}

test("planning a write: the first write is every message, then only what changed, by object identity", () => {
  const view = chatView(6);
  const first = planChatWrite(freshWritten(), view, 1)!;
  assert.equal(first.messages.length, 6);
  assert.equal(first.runs.length, 3);
  assert.equal(planChatWrite(first.next, view, 2), null, "the same page again writes nothing");

  const one = { ...view, total: 7, messages: [...view.messages, message(6)] };
  const added = planChatWrite(first.next, one, 3)!;
  assert.deepEqual(added.messages.map((row) => row.idx), [6], "one new message is one row");
  assert.equal(added.reset, false);

  const edited = { ...one, messages: one.messages.map((m, i) => (i === 2 ? { ...m, reactions: [{ actor: "owner", emoji: "👍" }] } : m)) };
  assert.deepEqual(planChatWrite(added.next, edited, 4)!.messages.map((row) => row.idx), [2], "one changed message is one row");

  const forked = planChatWrite(added.next, { ...chatView(3, { fork: "f2" }) }, 5)!;
  assert.equal(forked.reset, true, "another fork is the chat written again");
  const shrunk = planChatWrite(added.next, chatView(4), 6)!;
  assert.equal(shrunk.reset, true, "a chat with fewer messages than written is written again");
  const gap = planChatWrite(added.next, chatView(5, { from: 40 }), 7)!;
  assert.equal(gap.reset, true, "a page that doesn't join what is on the device replaces it");
});

test("rows round-trip; one new message is one insert; earlier pages are read back by range", async (t) => {
  const { native, inserts, sqlite } = setup(t);
  const db = (await openChatDb(native))!;
  assert.ok(db);
  const view = chatView(80, { from: 20 });
  const first = planChatWrite(freshWritten(), view, 10)!;
  await db.write(SINGLE_A, [{ chatId: "c", host: "a", rawId: "c", plan: first, openedAt: 10 }], CHAT_LIMITS, 10);
  const back = (await db.read(SINGLE_A, "c", 60))!;
  assert.equal(back.view.from, 40, "the newest 60 by default");
  assert.equal(back.view.total, 100);
  assert.deepEqual(back.view.messages, view.messages.slice(20));
  assert.deepEqual(Object.keys(back.view.runs).sort(), back.view.messages.flatMap((m) => (m.runId ? [m.runId] : [])).sort(), "only the runs those messages name");

  const earlier = (await db.readEarlier(SINGLE_A, "c", 40, 60))!;
  assert.equal(earlier.from, 20);
  assert.deepEqual(earlier.messages, view.messages.slice(0, 20), "a contiguous run of earlier rows ends where the view starts");
  assert.equal(await db.readEarlier(SINGLE_A, "c", 20, 60), null, "nothing earlier than what was kept");

  const mark = sqlite.log.length;
  const next = { ...view, total: 101, messages: [...view.messages, message(100)] };
  const plan = planChatWrite(first.next, next, 11)!;
  await db.write(SINGLE_A, [{ chatId: "c", host: "a", rawId: "c", plan, openedAt: 11 }], CHAT_LIMITS, 11);
  assert.equal(inserts("messages", mark), 1, "one row for one new message, not the chat");
  assert.equal((await db.read(SINGLE_A, "c", 60))!.view.messages.at(-1)!.text, "message 100");
});

test("caps: a chat over its message or byte cap keeps its newest messages", async (t) => {
  const { native } = setup(t);
  const db = (await openChatDb(native))!;
  const limits = { ...CHAT_LIMITS, chatMessages: 50, cacheChats: 3 };
  const big = planChatWrite(freshWritten(), chatView(120), 1)!;
  const result = await db.write(SINGLE_A, [{ chatId: "big", host: "a", rawId: "big", plan: big, openedAt: 1 }], limits, 1);
  assert.equal(result.floors.get("big"), 70, "rows before the newest 50 are cut");
  const read = (await db.read(SINGLE_A, "big", 500))!;
  assert.equal(read.view.from, 70);
  assert.equal(read.view.messages.length, 50);

  const bytes = { ...CHAT_LIMITS, chatBytes: 2_000 };
  const heavy = planChatWrite(freshWritten(), { ...chatView(30), messages: chatView(30).messages.map((m) => ({ ...m, text: "x".repeat(300) })) }, 2)!;
  await db.write(SINGLE_A, [{ chatId: "heavy", host: "a", rawId: "heavy", plan: heavy, openedAt: 2 }], bytes, 2);
  const kept = (await db.read(SINGLE_A, "heavy", 500))!;
  assert.ok(kept.view.messages.length > 0 && kept.view.messages.length < 30, "a chat over its byte cap keeps only its newest messages");
  assert.equal(kept.view.messages.at(-1)!.time, 1029);
});

test("the whole cache keeps the most recently opened chats, and drops chats not opened for a long time", async (t) => {
  const { native } = setup(t);
  const db = (await openChatDb(native))!;
  const limits = { ...CHAT_LIMITS, cacheChats: 3 };
  const put = (chatId: string, openedAt: number) =>
    db.write(SINGLE_B, [{ chatId, host: "b", rawId: chatId, plan: planChatWrite(freshWritten(), chatView(3), openedAt)!, openedAt }], limits, openedAt);
  for (const [chatId, openedAt] of [["one", 10], ["two", 30], ["three", 20]] as const) assert.deepEqual((await put(chatId, openedAt)).evicted, []);
  assert.deepEqual((await put("four", 40)).evicted.map((entry) => entry.chatId), ["one"], "the least recently opened chat goes first");
  assert.equal(await db.read(SINGLE_B, "one", 10), null);
  await db.touch(SINGLE_B, "three", 50);
  assert.deepEqual((await put("five", 60)).evicted.map((entry) => entry.chatId), ["two"], "opening a chat moves it up: the next oldest by opening goes");
  assert.ok(await db.read(SINGLE_B, "three", 10));

  const bytes = await db.write(SINGLE_B, [], { ...limits, cacheBytes: 1 }, 61);
  assert.equal(bytes.evicted.length, 3, "a cache over its byte cap drops chats until it fits");
  await put("six", 100);
  const aged = await db.write(SINGLE_B, [], { ...limits, maxAgeMs: 1_000 }, 100 + 5_000);
  assert.deepEqual(aged.evicted.map((entry) => entry.chatId), ["six"], "chats not opened within the age cap go too");
});

test("two computers' chats with the same id never mix, in unified view either", async (t) => {
  const { native } = setup(t);
  const db = (await openChatDb(native))!;
  const unified = cacheScopeOf({ key: "unified:a,b", primaryId: "a" });
  const a = { ...chatView(2), messages: [message(0, { text: "from computer A" }), message(1, { text: "A again" })] };
  const b = { ...chatView(2), messages: [message(0, { text: "from computer B" }), message(1, { text: "B again" })] };
  await db.write(SINGLE_A, [{ chatId: "same", host: "a", rawId: "same", plan: planChatWrite(freshWritten(), a, 1)!, openedAt: 1 }], CHAT_LIMITS, 1);
  await db.write(SINGLE_B, [{ chatId: "same", host: "b", rawId: "same", plan: planChatWrite(freshWritten(), b, 1)!, openedAt: 1 }], CHAT_LIMITS, 1);
  assert.equal((await db.read(SINGLE_A, "same", 10))!.view.messages[0]!.text, "from computer A");
  assert.equal((await db.read(SINGLE_B, "same", 10))!.view.messages[0]!.text, "from computer B");
  assert.equal(await db.read(unified, "same", 10), null, "unified view keeps its own rows");
  assert.deepEqual([...(await db.index(SINGLE_A)).keys()], ["same"]);
});

test("a deleted chat and a removed computer leave nothing readable, not even in the file's free pages", async (t) => {
  const { native, rawFiles } = setup(t);
  const db = (await openChatDb(native))!;
  const secret = { ...chatView(2), messages: [message(0, { text: "PRIVATE-WORDS-ZQX" }), message(1, { text: "ANOTHER-SECRET-QQJ" })] };
  await db.write(SINGLE_A, [{ chatId: "gone", host: "a", rawId: "gone", plan: planChatWrite(freshWritten(), secret, 1)!, openedAt: 1 }], CHAT_LIMITS, 1);
  await db.write(SINGLE_A, [{ chatId: "stays", host: "a", rawId: "stays", plan: planChatWrite(freshWritten(), chatView(2), 1)!, openedAt: 1 }], CHAT_LIMITS, 1);
  assert.ok(rawFiles().includes("PRIVATE-WORDS-ZQX"));
  // The chat was on screen (read from the device) just before the computer deleted it.
  assert.ok(await db.read(SINGLE_A, "gone", 10));
  await db.removeChats(SINGLE_A, [{ chatId: "gone", host: "a", rawId: "gone" }]);
  assert.equal(db.owesScrub(), false, "the checkpoint that clears the write-ahead log ran");
  assert.equal(await db.read(SINGLE_A, "gone", 10), null);
  assert.ok(!rawFiles().includes("PRIVATE-WORDS-ZQX"), "the deleted text is not left in the database or its WAL");
  assert.ok(await db.read(SINGLE_A, "stays", 10));

  const unified = cacheScopeOf({ key: "unified:a,b", primaryId: "b" });
  const other = { ...chatView(1), messages: [message(0, { text: "UNIFIED-A-TEXT" })] };
  await db.write(unified, [{ chatId: "x", host: "a", rawId: "x", plan: planChatWrite(freshWritten(), other, 1)!, openedAt: 1 }], CHAT_LIMITS, 1);
  await db.write(SINGLE_B, [{ chatId: "y", host: "b", rawId: "y", plan: planChatWrite(freshWritten(), chatView(1), 1)!, openedAt: 1 }], CHAT_LIMITS, 1);
  await db.forgetServer("a");
  assert.equal(await db.read(SINGLE_A, "stays", 10), null);
  assert.equal(await db.read(unified, "x", 10), null, "every scope that names the computer goes");
  assert.ok(await db.read(SINGLE_B, "y", 10), "another computer's chats stay");
  assert.ok(!rawFiles().includes("UNIFIED-A-TEXT"));
});

test("a removal reaches every scope the chat was kept under, and what a closed app left of an unpaired computer goes at launch", async (t) => {
  const { native, rawFiles } = setup(t);
  const db = (await openChatDb(native))!;
  const unified = cacheScopeOf({ key: "unified:a,b", primaryId: "b" });
  const words = { ...chatView(1), messages: [message(0, { text: "SEEN-IN-BOTH-VIEWS" })] };
  // The person read chat x of computer a in single view, and later in unified view (where a's ids are scoped).
  await db.write(SINGLE_A, [{ chatId: "x", host: "a", rawId: "x", plan: planChatWrite(freshWritten(), words, 1)!, openedAt: 1 }], CHAT_LIMITS, 1);
  await db.write(unified, [{ chatId: "a/x", host: "a", rawId: "x", plan: planChatWrite(freshWritten(), words, 1)!, openedAt: 1 }], CHAT_LIMITS, 1);
  await db.write(unified, [{ chatId: "x", host: "b", rawId: "x", plan: planChatWrite(freshWritten(), chatView(1), 1)!, openedAt: 1 }], CHAT_LIMITS, 1);
  await db.removeChats(unified, [{ chatId: "a/x", host: "a", rawId: "x" }]);
  assert.equal(await db.read(unified, "a/x", 10), null);
  assert.equal(await db.read(SINGLE_A, "x", 10), null, "the copy kept under the other view goes too");
  assert.ok(await db.read(unified, "x", 10), "another computer's chat with the same id stays");
  assert.ok(!rawFiles().includes("SEEN-IN-BOTH-VIEWS"));

  // Computer a was unpaired while the app was closed: its removal never ran.
  await db.write(SINGLE_A, [{ chatId: "left", host: "a", rawId: "left", plan: planChatWrite(freshWritten(), { ...chatView(1), messages: [message(0, { text: "LEFT-BEHIND-WORDS" })] }, 2)!, openedAt: 2 }], CHAT_LIMITS, 2);
  await db.write(SINGLE_B, [{ chatId: "y", host: "b", rawId: "y", plan: planChatWrite(freshWritten(), chatView(1), 2)!, openedAt: 2 }], CHAT_LIMITS, 2);
  assert.equal(await db.keepOnly(["b"]), 2, "its single-view scope and the unified scope that names it");
  assert.equal(await db.read(SINGLE_A, "left", 10), null);
  assert.equal(await db.read(unified, "x", 10), null, "a scope that names an unpaired computer goes whole");
  assert.ok(await db.read(SINGLE_B, "y", 10), "the paired computer's chats stay");
  assert.ok(!rawFiles().includes("LEFT-BEHIND-WORDS"));
  assert.equal(await db.keepOnly(["b"]), 0);
});

test("a database from a newer schema, or a damaged one, is replaced without an error", async (t) => {
  const { native, dir, sqlite } = setup(t);
  const first = (await openChatDb(native))!;
  await first.write(SINGLE_A, [{ chatId: "c", host: "a", rawId: "c", plan: planChatWrite(freshWritten(), chatView(3), 1)!, openedAt: 1 }], CHAT_LIMITS, 1);
  await first.close();
  const { DatabaseSync } = await import("node:sqlite");
  const raw = new DatabaseSync(join(dir, "chats.db"));
  raw.exec(`PRAGMA user_version = ${CHAT_CACHE_SCHEMA + 5}`);
  raw.close();
  const newer = (await openChatDb(native))!;
  assert.ok(newer, "a newer schema is recreated");
  assert.equal(await newer.read(SINGLE_A, "c", 10), null, "and starts empty");
  await newer.write(SINGLE_A, [{ chatId: "c", host: "a", rawId: "c", plan: planChatWrite(freshWritten(), chatView(3), 2)!, openedAt: 2 }], CHAT_LIMITS, 2);
  await newer.close();

  for (const name of readdirSync(dir)) rmSync(join(dir, name));
  writeFileSync(join(dir, "chats.db"), Buffer.from("this is not a database, it is a damaged file ".repeat(200)));
  const damaged = (await openChatDb(native))!;
  assert.ok(damaged, "a damaged file is replaced");
  assert.equal(await damaged.read(SINGLE_A, "c", 10), null);
  await damaged.write(SINGLE_A, [{ chatId: "c", host: "a", rawId: "c", plan: planChatWrite(freshWritten(), chatView(3), 3)!, openedAt: 3 }], CHAT_LIMITS, 3);
  assert.equal((await damaged.read(SINGLE_A, "c", 10))!.view.messages.length, 3);
  await damaged.close();

  // An open that fails for another reason (the phone is still locked, the disk is full) deletes nothing:
  // the cache is off for this run, and the chats are there at the next.
  sqlite.failNextOpen();
  assert.equal(await openChatDb(native), null, "no cache this run");
  const reopened = (await openChatDb(native))!;
  assert.equal((await reopened.read(SINGLE_A, "c", 10))!.view.messages.length, 3, "what was kept is still there");
  await reopened.close();
  assert.equal(await openChatDb(null), null, "a build without the module has no cache, and no error");
});

// ---- The cache against the store: what is written when, what is let go and brought back.

function storeWith(chats: Record<string, ChatView>, live: Record<string, unknown> = {}) {
  useApp.setState({
    synced: true,
    hydrated: false,
    chats,
    fromDevice: {},
    running: {},
    texts: {},
    parts: {
      chats: Object.keys(chats).map((id) => ({ id, botId: "bot", title: id, time: 1, count: chats[id]!.total })),
      live: { streams: {}, intents: {}, thinking: {}, speakers: {}, queued: {}, requests: [], active: [], ...live } as never,
    },
  });
}

async function cacheFor(t: TestContext, keep: () => string[] = () => [], hostOf: () => string = () => "a") {
  const env = setup(t);
  let now = 1_000;
  const cache = createChatCache({ native: () => env.native, now: () => now, keep, hostOf });
  cache.setScope(SINGLE_A);
  const stop = cache.start();
  t.after(async () => {
    stop();
    await cache.close();
    useApp.setState({ chats: {}, parts: {}, fromDevice: {}, synced: false });
    clearListScrolling();
  });
  return { ...env, cache, advance: (ms: number) => (now += ms), at: () => now };
}

test("a chat mid-reply is not written; it is written once the reply ends", async (t) => {
  const { cache, inserts } = await cacheFor(t);
  storeWith({ c: chatView(4) }, { active: ["c"], streams: { c: true } });
  await cache.flush();
  assert.equal(inserts("messages"), 0, "nothing while the reply is being written");
  const live = useApp.getState().parts.live!;
  useApp.setState({ parts: { ...useApp.getState().parts, live: { ...live, active: [], streams: {} } } });
  await cache.flush();
  assert.equal(inserts("messages"), 4, "the chat is written once it ends");
});

test("nothing is written while a list scrolls; the write happens once it is idle", async (t) => {
  const { cache, inserts } = await cacheFor(t);
  const owner = {};
  setListScrolling(true, owner);
  storeWith({ c: chatView(4) });
  const flushed = cache.flush();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(inserts("messages"), 0, "held while scrolling");
  setListScrolling(false, owner);
  await flushed;
  assert.equal(inserts("messages"), 4, "written once idle");
});

test("a chat left long enough is let go from memory and comes back from the device as it was", async (t) => {
  let keep: string[] = ["open"];
  const { cache, advance } = await cacheFor(t, () => keep);
  const left = chatView(140);
  storeWith({ open: chatView(3, { chatId: "open" }), left, busy: chatView(2, { chatId: "busy" }) }, { active: ["busy"] });
  useApp.setState({ chats: { ...useApp.getState().chats, left } });
  await cache.flush();
  cache.sweep();
  advance(60_000);
  cache.sweep();
  assert.equal(useApp.getState().chats.left!.messages.length, 60, "extra pages go first");
  assert.equal(useApp.getState().chats.left!.messages.at(-1), left.messages.at(-1), "the newest page stays the same objects");
  advance(5 * 60_000);
  cache.sweep();
  assert.equal(useApp.getState().chats.left, undefined, "then the chat is let go");
  assert.ok(useApp.getState().chats.open, "the open chat stays");
  assert.ok(useApp.getState().chats.busy, "a chat with a reply under way stays");
  assert.equal(cache.restoring("left"), false);
  const restoring = cache.restore("left");
  assert.equal(cache.restoring("left"), true, "the link may ask for a delta while the read is under way");
  assert.equal(await restoring, true);
  const back = useApp.getState().chats.left!;
  assert.deepEqual(back.messages, left.messages.slice(-60));
  assert.equal(back.total, left.total);
  assert.equal(typeof useApp.getState().fromDevice.left, "number", "marked as the device's copy until the computer answers");
  applyParts({ "chat:left": { id: "left", from: 80, total: 140, messages: left.messages.slice(80), runs: Object.values(left.runs) } });
  assert.equal(useApp.getState().fromDevice.left, undefined, "the computer's page clears the mark");
  assert.equal(useApp.getState().chats.left!.messages[0], back.messages[0], "and the rows that didn't change stay the same objects");

  keep = [];
  storeWith({ open: chatView(3, { chatId: "open" }) });
  assert.equal(await cache.restore("never-written"), false);
});

test("a deleted chat, and a chat the person was removed from, leave the device", async (t) => {
  const { cache, rawFiles } = await cacheFor(t);
  const words = { ...chatView(2), messages: [message(0, { text: "DELETED-CHAT-WORDS" }), message(1)] };
  const member = { ...chatView(2), messages: [message(0, { text: "REMOVED-MEMBER-WORDS" }), message(1)] };
  storeWith({ deleted: words, member, stays: chatView(2) });
  await cache.flush();
  assert.ok(rawFiles().includes("DELETED-CHAT-WORDS"));
  // The computer sends the list without the chat it deleted, and a null page for the one the person left.
  applyParts({ chats: [{ id: "stays", botId: "bot", title: "stays", time: 2, count: 2 }], "chat:member": null });
  await cache.idle();
  assert.equal(useApp.getState().chats.deleted, undefined);
  assert.equal(await cache.restore("deleted"), false);
  assert.equal(await cache.restore("member"), false);
  assert.ok(!rawFiles().includes("DELETED-CHAT-WORDS"));
  assert.ok(!rawFiles().includes("REMOVED-MEMBER-WORDS"));

  // A chat on the device but not in memory goes when a live list no longer has it.
  storeWith({ later: chatView(2), stays: chatView(2) });
  await cache.flush();
  useApp.setState({ chats: { stays: useApp.getState().chats.stays! } });
  cache.prune(new Set(["stays"]), new Set(["a"]));
  await cache.idle();
  assert.equal(await cache.restore("later"), false);
});

test("a page being written when its chat is deleted is not written after the deletion", async (t) => {
  const { cache, sqlite, rawFiles } = await cacheFor(t);
  storeWith({ c: { ...chatView(2), messages: [message(0, { text: "RACED-CHAT-WORDS" }), message(1)] }, stays: chatView(2) });
  // The chat's page is already made into rows, and the write is reading the next chat, when the
  // computer says the first one is gone.
  let raced = false;
  sqlite.onStatement((sql, params) => {
    if (raced || !sql.startsWith("SELECT fork") || !params.includes("stays")) return;
    raced = true;
    cache.remove(["c"]);
  });
  await cache.flush();
  sqlite.onStatement(null);
  assert.ok(raced, "the removal came in the middle of the write");
  await cache.idle();
  useApp.setState({ chats: {} });
  assert.equal(await cache.restore("c"), false, "the deleted chat is not on the device");
  assert.ok(!rawFiles().includes("RACED-CHAT-WORDS"));
  assert.equal(await cache.restore("stays"), true, "the rest of the batch was written");
});

test("nothing of a computer that removed this phone is written afterwards, not even a chat opened a moment before", async (t) => {
  const { cache, rawFiles } = await cacheFor(t);
  storeWith({ fresh: { ...chatView(2), messages: [message(0, { text: "JUST-OPENED-WORDS" }), message(1)] } });
  // The chat's page is waiting to be written (not on the device yet) when the computer removes the phone.
  await cache.forgetServer("a");
  await cache.flush();
  await cache.idle();
  assert.ok(!rawFiles().includes("JUST-OPENED-WORDS"));
  // A page of it that was already on its way lands after the removal: it is not written either.
  useApp.setState({ chats: { fresh: { ...chatView(3), messages: [message(0, { text: "LATE-PAGE-WORDS" }), message(1), message(2)] } } });
  await cache.flush();
  await cache.idle();
  useApp.setState({ chats: {} });
  assert.equal(await cache.restore("fresh"), false);
  assert.ok(!rawFiles().includes("LATE-PAGE-WORDS"));
});

test("a write that fails leaves the page to be written: the chat is not taken for saved and let go", async (t) => {
  const { cache, sqlite, advance } = await cacheFor(t);
  const view = chatView(4);
  storeWith({ c: view });
  sqlite.failNextStatement((sql) => sql.includes("INTO messages"));
  await cache.flush();
  advance(10 * 60_000);
  cache.sweep();
  cache.sweep();
  assert.ok(useApp.getState().chats.c, "a chat the device doesn't hold stays in memory");
  await cache.flush();
  advance(10 * 60_000);
  cache.sweep();
  cache.sweep();
  assert.equal(useApp.getState().chats.c, undefined, "written at the next try, then let go");
  assert.equal(await cache.restore("c"), true);
  assert.deepEqual(useApp.getState().chats.c!.messages, view.messages);
});

test("switching computers: one computer's chat is never shown for another's with the same id; unpairing removes it", async (t) => {
  let host = "a";
  const { cache, rawFiles } = await cacheFor(t, () => [], () => host);
  storeWith({ same: { ...chatView(2), messages: [message(0, { text: "WORDS-OF-A" }), message(1)] } });
  await cache.flush();
  host = "b";
  cache.setScope(SINGLE_B);
  useApp.setState({ chats: {}, synced: false });
  assert.equal(await cache.restore("same"), false, "computer B has no such chat on the device");
  storeWith({ same: { ...chatView(2), messages: [message(0, { text: "WORDS-OF-B" }), message(1)] } });
  await cache.flush();
  host = "a";
  cache.setScope(SINGLE_A);
  useApp.setState({ chats: {}, synced: false });
  assert.equal(await cache.restore("same"), true);
  assert.equal(useApp.getState().chats.same!.messages[0]!.text, "WORDS-OF-A");
  await cache.forgetServer("a");
  useApp.setState({ chats: {} });
  assert.equal(await cache.restore("same"), false, "an unpaired computer's chats are gone");
  assert.ok(!rawFiles().includes("WORDS-OF-A"));
  cache.setScope(SINGLE_B);
  assert.equal(await cache.restore("same"), true, "the other computer's stay");
  assert.equal(useApp.getState().chats.same!.messages[0]!.text, "WORDS-OF-B");
});

test("in unified view, a computer still showing its boot cache never makes a chat look deleted", async (t) => {
  const env = setup(t);
  const live = new Set<string>(["a"]);
  const cache = createChatCache({ native: () => env.native, keep: () => [], hostOf: (id) => (id.startsWith("b-") ? "b" : "a"), liveHost: (host) => live.has(host) });
  cache.setScope(cacheScopeOf({ key: "unified:a,b", primaryId: "a" }));
  const stop = cache.start();
  t.after(async () => {
    stop();
    await cache.close();
    useApp.setState({ chats: {}, parts: {}, fromDevice: {}, synced: false });
  });
  storeWith({ "a-1": chatView(2), "b-old": chatView(2) });
  await cache.flush();
  // The merged list has computer B's cached rows only, cut to its newest: its older chat is not in it.
  applyParts({ chats: [{ id: "a-1", botId: "bot", title: "a", time: 3, count: 2 }] });
  cache.prune(new Set(["a-1"]), new Set(["a"]));
  await cache.idle();
  useApp.setState({ chats: {}, synced: false });
  assert.equal(await cache.restore("b-old"), true, "B's chat stays on the device until B's own list is live");
  live.add("b");
  useApp.setState({ chats: {} });
  cache.prune(new Set(["a-1"]), new Set(["a", "b"]));
  await cache.idle();
  assert.equal(await cache.restore("b-old"), false, "and goes once B's live list doesn't have it");
});

test("the scroll gate waits for every list, and a list that never said it stopped stops counting", async () => {
  let clock = 0;
  setScrollClock(() => clock);
  try {
    const chat = {}, list = {};
    setListScrolling(true, chat);
    setListScrolling(true, list);
    let idle = false;
    const waiting = whenScrollIdle().then(() => (idle = true));
    setListScrolling(false, chat);
    await Promise.resolve();
    assert.equal(idle, false, "one list still scrolls");
    setListScrolling(false, list);
    await waiting;
    assert.equal(idle, true);
    setListScrolling(true, list);
    clock += SCROLL_STALE_MS;
    assert.equal(isListScrolling(), false, "a mark not renewed for long enough no longer counts");
  } finally {
    setScrollClock(() => Date.now());
    clearListScrolling();
  }
});


test("a list's handlers hold the gate through a drag and the fling after it, and let go when it stops or unmounts", async (t) => {
  t.after(clearListScrolling);
  const list = scrollGateHandlers({}, 20);
  assert.equal(isListScrolling(), false);
  list.onScrollBeginDrag();
  assert.equal(isListScrolling(), true, "a drag");
  let idle = false;
  void whenScrollIdle().then(() => (idle = true));
  list.onScrollEndDrag();
  await Promise.resolve();
  assert.equal(idle, false, "the finger lifted: a fling may follow, so nothing is written yet");
  list.onMomentumScrollBegin();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(isListScrolling(), true, "the fling");
  assert.equal(idle, false);
  list.onMomentumScrollEnd();
  await Promise.resolve();
  assert.equal(idle, true, "stopped: the waiting write goes");

  // A drag with no fling ends after the short wait.
  list.onScrollBeginDrag();
  list.onScrollEndDrag();
  assert.equal(isListScrolling(), true);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(isListScrolling(), false);

  // A list that goes away mid-fling lets go at once.
  list.onMomentumScrollBegin();
  assert.equal(isListScrolling(), true);
  list.stop();
  assert.equal(isListScrolling(), false);
});
