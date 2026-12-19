// The open chat's list as plain rules (src/features/chat/feedModel.ts), and the scroll timeline read
// from a list that runs oldest to newest.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "../src/link/types";
import { continuingKeys } from "../src/features/chat/chatSides";
import * as feedModel from "../src/features/chat/feedModel";
import { continuesPerson, createFeedLanding, earlierPageDistance, FEED, FEED_FOLLOW, FEED_FOLLOW_THRESHOLD, feedFixedSize, feedItemType, feedRows, foldShift, fromEnd, wantsEarlierPage } from "../src/features/chat/feedModel";
import { extractMobileTimelineAnchors, extractTimelineAnchors, resolveActiveAnchorIndex } from "../src/features/chat/scrollTimelineModel";
import { chatTimeline, type Item } from "../src/features/chat/turn";

const T0 = 1_700_000_000_000;
const message = (more: Partial<Message>): Message => ({ role: "assistant", text: "hi", ...more }) as Message;
const row = (more: Partial<Extract<Item, { kind: "message" }>> & { message: Message }): Item => ({ kind: "message", key: "m1", index: 1, end: false, latest: false, ...more });

const fold: Item = { kind: "fold", key: "f:r1", run: { id: "r1" } as never, entries: [], live: false, line: "Worked 3s", spoken: "Worked 3 seconds", lead: "Worked 3s", count: "", failed: "", extra: "" };

test("a row's type tells bubbles, replies, cards and dividers apart, and a waiting message is a person's bubble", () => {
  assert.equal(feedItemType(row({ message: message({ role: "user" }) })), "message:user");
  assert.equal(feedItemType(row({ message: message({ role: "user" }), receipt: true })), "message:receipt");
  assert.equal(feedItemType(row({ message: message({}) })), "message:assistant");
  assert.equal(feedItemType(row({ message: message({}), end: true })), "message:reply");
  assert.equal(feedItemType(row({ message: message({ role: "command" }) })), "message:command");
  assert.equal(feedItemType(row({ message: message({ actionCard: { title: "Deploy" } as never }) })), "message:card");
  assert.equal(feedItemType({ kind: "pending", key: "pending:a", message: { role: "user", text: "x", clientMessageId: "a" } as never }), "message:user");
  // A finished turn with no reply: its quiet line on its own row (the island and the activity line are gone).
  assert.equal(feedItemType(fold), "fold");
  assert.equal(feedItemType({ kind: "ended", key: "e1", run: {} as never, ending: { kind: "stopped", label: "Stopped", detail: "Reply stopped." }, retry: false }), "ended");
});

test("only a row whose height is truly known has a fixed size: none is now", () => {
  assert.equal(feedFixedSize(fold, 20), undefined, "a turn's line opens in place: its height is never promised");
  assert.equal(feedFixedSize(row({ message: message({}) }), 20), undefined);
  assert.equal(feedFixedSize({ kind: "kept", key: "k1", run: {} as never, line: "↻ Kept going" }, 20), undefined, "it can wrap to two lines");
});

test("the list follows its end as T3 Code's does, and its numbers are sane", () => {
  assert.deepEqual(FEED_FOLLOW, { animated: false, on: { dataChange: true, itemLayout: true, layout: true, footerLayout: true } });
  assert.equal(FEED_FOLLOW_THRESHOLD, 0);
  assert.ok(FEED.DRAW_DISTANCE >= 400 && FEED.DRAW_DISTANCE <= 600);
  assert.equal(fromEnd({ offset: 1200, viewport: 700, content: 2000 }), 100);
  assert.equal(fromEnd({ offset: 1300, viewport: 700, content: 2000 }), 0);
  assert.equal(fromEnd({ offset: 0, viewport: 700, content: 300 }), 0, "a chat shorter than the screen is at its end");
});

test("waiting messages go after the chat's rows as the same objects each time", () => {
  const items: Item[] = [row({ message: message({}) })];
  const waiting = [{ role: "user", text: "x", clientMessageId: "a" }] as never[];
  assert.equal(feedRows(items, []), items, "nothing waiting: the chat's own list");
  const one = feedRows(items, waiting);
  const two = feedRows(items, waiting);
  assert.equal(one.length, 2);
  assert.equal(one[1].key, "pending:a");
  assert.equal(one[1], two[1]);
});

test("a person's message right after their own shows no name again, exactly as the whole-list rule says", () => {
  const from = (memberId: string, text: string, more: Partial<Message> = {}) => message({ role: "user", text, author: { memberId } as never, ...more });
  const messages = [from("ann", "a"), from("ann", "b"), message({ text: "reply" }), from("ann", "c"), from("bob", "d"), from("bob", "e"), from("me", "f"), from("me", "g")];
  const items = messages.map((m, i) => row({ key: "m" + i, index: i, message: m }));
  const whole = continuingKeys(items as never, "me");
  for (let i = 0; i < items.length; i++) assert.equal(continuesPerson(items[i - 1], items[i], "me"), whole.has(items[i].key), "row " + i);
  assert.deepEqual([...whole], ["m1", "m5"]);
});

test("earlier messages are asked for a viewport and a quarter from the top, sooner when scrolling fast, never while settling", () => {
  assert.equal(earlierPageDistance(800), 1000);
  assert.equal(earlierPageDistance(400), 700, "at least 700 points");
  assert.ok(earlierPageDistance(800, 2000) > earlierPageDistance(800), "a fast scroll looks further ahead");
  assert.equal(earlierPageDistance(800, 100_000), 2400, "capped");
  assert.equal(earlierPageDistance(800, 0, 1000), 650, "in a short chat, never most of it: opening at the end doesn't ask");
  const at = (offset: number, more = {}) => wantsEarlierPage({ offset, viewport: 800, content: 9000, hasEarlier: true, loading: false, settling: false, jumping: false, ...more });
  assert.equal(at(5000), false);
  assert.equal(at(1000), true, "before the very edge");
  assert.equal(at(0), true);
  assert.equal(at(0, { hasEarlier: false }), false);
  assert.equal(at(0, { loading: true }), false);
  assert.equal(at(0, { settling: true }), false, "the first show doesn't page");
  assert.equal(at(0, { jumping: true }), false, "going to a message pages by itself");
  // A chat that opens at its end, one page long: far enough from the top.
  assert.equal(wantsEarlierPage({ offset: 3200, viewport: 800, content: 4000, hasEarlier: true, loading: false, settling: false, jumping: false }), false);
  // Shorter than the screen: there is nothing to scroll, so the page before is asked for.
  assert.equal(wantsEarlierPage({ offset: 0, viewport: 800, content: 500, hasEarlier: true, loading: false, settling: false, jumping: false }), true);
});

function clock() {
  let now = 0;
  let next = 1;
  const waiting = new Map<number, { at: number; fn: () => void }>();
  return {
    timers: { setTimeout: (fn: () => void, ms: number) => { waiting.set(next, { at: now + ms, fn }); return next++; }, clearTimeout: (id: never) => void waiting.delete(id as number) },
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...waiting]) if (timer.at <= now) { waiting.delete(id); timer.fn(); }
    },
    get pending() { return waiting.size; },
  };
}

test("the list is shown once it has landed at its end, and is never left hidden", () => {
  let shown = 0;
  // Ready and already at the end.
  let time = clock();
  let landing = createFeedLanding(() => shown++, time.timers);
  assert.equal(landing.shown, false);
  landing.ready(0);
  assert.equal(shown, 1);
  assert.equal(time.pending, 0, "no timer is left");

  // Ready but short of the end while rows measure in: it waits, then lands on the scroll that gets there.
  shown = 0;
  time = clock();
  landing = createFeedLanding(() => shown++, time.timers);
  landing.moved(0);
  assert.equal(shown, 0, "not before the list said it was ready");
  landing.ready(340);
  landing.moved(120);
  assert.equal(shown, 0);
  landing.moved(1);
  assert.equal(shown, 1);
  landing.moved(0);
  assert.equal(shown, 1, "once");

  // It never gets to the end: shown a second after ready.
  shown = 0;
  time = clock();
  landing = createFeedLanding(() => shown++, time.timers);
  landing.ready(500);
  time.advance(FEED.LAND_AFTER_READY_MS - 1);
  assert.equal(shown, 0);
  time.advance(1);
  assert.equal(shown, 1);

  // The list never says it is ready: shown at the limit all the same.
  shown = 0;
  time = clock();
  landing = createFeedLanding(() => shown++, time.timers);
  time.advance(FEED.LAND_LIMIT_MS);
  assert.equal(shown, 1);

  // Opened on a message: it has landed where it is.
  shown = 0;
  time = clock();
  landing = createFeedLanding(() => shown++, time.timers);
  landing.ready(4000);
  landing.elsewhere();
  assert.equal(shown, 1);
});

test("a fold's line stays where it was tapped while its end stays in view, and never leaves the top", () => {
  const box = { top: 100, height: 600 };
  assert.equal(foldShift({ was: 300, top: 300, bottom: 500, box }), 0, "it opened downward and fits");
  assert.equal(foldShift({ was: 300, top: 300, bottom: 900, box }), -200, "the end is brought into view");
  assert.equal(foldShift({ was: 300, top: 300, bottom: 1900, box }), -200, "a fold taller than the screen: its line stops at the top");
  assert.equal(foldShift({ was: 300, top: 120, bottom: 400, box }), 180, "the line moved up (the list followed its end): it is put back");
  assert.equal(foldShift({ was: 300, top: 300, bottom: 500, box: { top: 0, height: 0 } }), 0);
  assert.equal(foldShift({ was: Number.NaN, top: 300, bottom: 500, box }), 0);
});

test("the scroll timeline reads a list that runs oldest to newest", () => {
  const messages: Message[] = [];
  for (let n = 0; n < 6; n++) {
    messages.push({ role: "user", text: "Prompt " + n, time: T0 + n * 2000, runId: "r" + n } as Message);
    messages.push({ role: "assistant", text: "Reply " + n, time: T0 + n * 2000 + 1000, runId: "r" + n } as Message);
  }
  const items = chatTimeline({ messages, from: 0, runs: {}, timeline: true, group: false, prefs: { work: "lines" } });
  const anchors = extractTimelineAnchors(items);
  const inverted = extractMobileTimelineAnchors([...items].reverse());
  assert.deepEqual(anchors.map((anchor) => anchor.itemKey), inverted.map((anchor) => anchor.itemKey), "the same anchors in the same order");
  assert.equal(anchors.length, 6);
  for (const anchor of anchors) assert.equal(items[anchor.listIndex].key, anchor.itemKey);
  assert.ok(anchors[0].listIndex < anchors[5].listIndex, "the oldest anchor is first in the list");

  assert.equal(resolveActiveAnchorIndex(anchors, { first: 0, last: 3 }, true), 5, "at the latest it is the newest");
  assert.equal(resolveActiveAnchorIndex(anchors, { first: -1, last: -1 }, false), 5, "nothing known yet");
  assert.equal(resolveActiveAnchorIndex(anchors, { first: 0, last: 1 }, false), 0);
  // Only the reply to the third prompt shows: the third prompt owns it.
  assert.equal(resolveActiveAnchorIndex(anchors, { first: 5, last: 5 }, false), 2);
  // Rows 4 to 9 show: the row a third of the way down is the fourth prompt.
  assert.equal(resolveActiveAnchorIndex(anchors, { first: 4, last: 9 }, false), 3);
});

test("rows that hold a card stay mounted: the newest few, and every one the person touched", () => {
  const text = (n: number) => ({ kind: "message", key: "m" + n, index: n, end: true, latest: false, message: { role: "assistant", text: "reply " + n, time: n } }) as never as feedModel.FeedRow;
  const surface = (n: number) => ({ kind: "message", key: "m" + n, index: n, end: true, latest: false, message: { role: "assistant", text: "", time: n, a2uiSurfaces: [{ surfaceId: "s" + n }] } }) as never as feedModel.FeedRow;
  const app = (n: number, end = true) => ({ kind: "message", key: "m" + n, index: n, end, latest: false, run: { id: "r" + n, mcpApps: [{ id: "a" + n }] }, message: { role: "assistant", text: "done", time: n } }) as never as feedModel.FeedRow;
  const action = (n: number) => ({ kind: "message", key: "m" + n, index: n, end: false, latest: false, message: { role: "assistant", text: "", time: n, actionCard: { title: "Approve" } } }) as never as feedModel.FeedRow;
  assert.equal(feedModel.holdsCard(text(1)), false);
  assert.equal(feedModel.holdsCard(surface(1)), true);
  assert.equal(feedModel.holdsCard(app(1)), true, "a run's app view is drawn under its last reply");
  assert.equal(feedModel.holdsCard(app(1, false)), false, "and under no other reply of the run");
  assert.equal(feedModel.holdsCard(action(1)), true);
  assert.equal(feedModel.holdsCard(fold), false);

  // Forty rows, a card on every fourth.
  const rows = Array.from({ length: 40 }, (_, n) => (n % 4 === 0 ? (n % 8 === 0 ? surface(n) : app(n)) : text(n)));
  const none = new Set<string>();
  assert.deepEqual(feedModel.keptCardRows(rows, none), ["m16", "m20", "m24", "m28", "m32", "m36"], "the newest six, oldest first");
  assert.deepEqual(feedModel.keptCardRows(rows, new Set(["m4", "m5", "m36"])), ["m4", "m16", "m20", "m24", "m28", "m32", "m36"], "a touched card far back stays; a touched row of text does not");
  assert.deepEqual(feedModel.keptCardRows(rows.slice(0, 3), none), ["m0"]);
  assert.deepEqual(feedModel.keptCardRows([text(1), text(2)], new Set(["m1"])), []);
  assert.deepEqual(feedModel.keptCardRows(rows, new Set(["gone"])), ["m16", "m20", "m24", "m28", "m32", "m36"], "a key no longer in the chat changes nothing");
});
