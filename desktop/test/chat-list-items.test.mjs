// The Threads list drawn as one flat list of items (src/chatListItems.ts), the cached search text
// (src/chatSections.ts) and the live-only hot messages that do not wake the whole window
// (src/hotState.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { cardRuns, estimateSize, flattenChatList, previewOfMessage, sameSetOr, shortTimeFrom, startOfDay, withKept } from "../src/chatListItems.ts";
import { chatGroups, spokenText } from "../src/chatSections.ts";
import { liveChats, WindowState } from "../src/hotState.ts";

const today = new Date(2026, 10, 20).getTime();
const hour = 3600000;
const chat = (id, time, more = {}) => ({ id, botId: "pip", title: id, time, messages: [], ...more });
const sections = [{ id: "cs_a", name: "Work" }, { id: "cs_b", name: "Empty" }];
const chats = [
  chat("one", today + 5 * hour, { sectionId: "cs_a" }),
  chat("two", today + 2 * hour),
  chat("pin", today - 3 * hour, { pinned: true }),
  chat("old", today - 30 * 24 * hour),
];
const groups = chatGroups({ chats, sections, today });

test("the groups flatten into heads, rows and an empty section's line, in the list's order", () => {
  const { items, groups: meta, byKey } = flattenChatList(groups, { loose: true });
  assert.deepEqual(
    items.map((item) => item.kind + ":" + (item.kind === "row" ? item.chat.id : item.group)),
    ["head:pinned", "row:pin", "head:section:cs_a", "row:one", "head:section:cs_b", "empty:section:cs_b", "head:day:Today", "row:two", "head:day:Earlier", "row:old"],
  );
  assert.equal(items[0].first, true);
  assert.equal(items[2].first, false);
  assert.deepEqual(meta.map((g) => [g.key, g.start, g.end, g.loose]), [
    ["pinned", 0, 1, false],
    ["section:cs_a", 2, 3, false],
    ["section:cs_b", 4, 5, false],
    ["day:Today", 6, 7, true],
    ["day:Earlier", 8, 9, true],
  ]);
  assert.equal(byKey.get("two"), 7);
});

test("a folded section keeps only its head; a search opens it", () => {
  const folded = new Set(["cs_a"]);
  const shut = flattenChatList(groups, { folded });
  assert.deepEqual(shut.items.filter((i) => i.group === "section:cs_a").map((i) => i.kind), ["head"]);
  assert.equal(shut.groups.find((g) => g.key === "section:cs_a").open, false);
  const searching = flattenChatList(groups, { folded, query: "o" });
  assert.deepEqual(searching.items.filter((i) => i.group === "section:cs_a").map((i) => i.kind), ["head", "row"]);
});

test("a card's first and last rows are marked, and workers sit in the card under their chat", () => {
  const two = chatGroups({ chats: [chat("a", today + hour), chat("b", today + 2 * hour)], today });
  const { items } = flattenChatList(two, { workers: (id) => (id === "a" ? ["kid"] : undefined) });
  assert.deepEqual(
    items.map((i) => [i.kind, i.key, i.top ?? null, i.bottom ?? null]),
    [
      ["head", "head:day:Today", null, null],
      ["row", "b", true, false],
      ["row", "a", false, false],
      ["workers", "a:workers", false, true],
    ],
  );
});

test("the drawn range keeps the dragged, focused and open rows, sorted and once", () => {
  assert.deepEqual(withKept([4, 5, 6], [undefined, 5, 40, 1, -1, 99], 50), [1, 4, 5, 6, 40]);
  const range = [1, 2];
  assert.equal(withKept(range, [undefined, 2], 10), range, "the same array when nothing is added");
});

test("estimated sizes are near the real ones by kind", () => {
  assert.equal(estimateSize({ kind: "head", first: true }, "page"), 28);
  assert.ok(estimateSize({ kind: "head", first: false }, "page") > estimateSize({ kind: "head", first: false }, "column"));
  assert.equal(estimateSize({ kind: "row", chat: chat("x", 0) }, "page"), 64);
  assert.equal(estimateSize({ kind: "row", chat: chat("x", 0, { projectId: "p" }) }, "page"), 82);
  assert.equal(estimateSize(undefined, "page"), 0);
});

test("a message's preview is worked out once per message object", () => {
  const message = { text: "Hello **there**\n\n```js\ncode()\n```\n| a | b |\n- item" };
  assert.equal(previewOfMessage(message), "Hello there item");
  message.text = "changed";
  assert.equal(previewOfMessage(message), "Hello there item", "cached by the object");
  assert.equal(previewOfMessage({ text: "changed" }), "changed");
  assert.equal(previewOfMessage({}), "");
});

test("the list's time is worked out against a given start of today", () => {
  const start = startOfDay(today + 5 * hour);
  assert.equal(start, today);
  assert.equal(shortTimeFrom(today - hour, start), "Yesterday");
  assert.equal(shortTimeFrom(0, start), "");
  assert.match(shortTimeFrom(today + hour, start), /1/);
});

test("a set with the same members is the earlier set", () => {
  const a = new Set(["x", "y"]);
  assert.equal(sameSetOr(a, new Set(["y", "x"])), a);
  const b = new Set(["x"]);
  assert.equal(sameSetOr(a, b), b);
  assert.equal(sameSetOr(undefined, b), b);
});

test("search text is lowercased once per list of messages and never matches across two messages", () => {
  const messages = [
    { role: "user", text: "Plant PEAS" },
    { role: "assistant", text: "Broad beans" },
    { role: "system", text: "hidden" },
    { role: "assistant", text: undefined },
  ];
  const first = spokenText(messages);
  assert.equal(first.includes("plant peas"), true);
  assert.equal(first.includes("hidden"), false);
  assert.equal(first.includes("peas broad"), false);
  assert.equal(first.includes("peasbroad"), false);
  messages[0].text = "something else";
  assert.equal(spokenText(messages), first, "the same array is not read again");
  assert.equal(spokenText(undefined), "");
  // The groups still find a chat by what was said in it.
  const found = chatGroups({ chats: [chat("garden", today + hour, { messages: [{ role: "user", text: "When do I sow BEANS?" }] })], query: "beans", today });
  assert.deepEqual(found.flatMap((g) => g.chats.map((c) => c.id)), ["garden"]);
});

/* ------------------------------------------------------------ live-only hot messages */

const run = (more = {}) => ({ id: "r1", chatId: "c1", status: "Working", title: "t", time: 1, detail: "", steps: [], reasoning: [{ id: "a", text: "Let me" }], ...more });
const base = (more = {}) => ({
  seq: 1, bots: [], chats: [], settings: {}, runs: [run()], requests: [],
  streams: { c1: "", c2: "Hello" }, thinking: { c1: "Let me" }, intents: {}, speakers: {}, steerable: {}, queued: {}, ...more,
});

test("thinking that grows, with its run's reasoning, is a live change of that chat only", () => {
  const prev = base();
  const next = { ...prev, thinking: { c1: "Let me look" }, runs: [{ ...prev.runs[0], reasoning: [{ id: "a", text: "Let me look" }] }] };
  const hot = { base: 1, seq: 2, appends: [{ name: "thinking", chat: "c1", from: 6, add: " look" }], runs: [{ id: "r1", rest: {} }] };
  assert.deepEqual([...liveChats(prev, next, hot).thought], ["c1"]);
});

test("reply text alone is live with no thought; anything else is not live", () => {
  const prev = base();
  assert.deepEqual([...liveChats(prev, { ...prev, streams: { c1: "", c2: "Hello there" } }, { appends: [] }).thought], []);
  // A reply that starts writing moves an avatar: the window hears of it.
  assert.equal(liveChats(prev, { ...prev, streams: { c1: "W", c2: "Hello" } }, {}), null);
  // A step, a run's status, an intent: not live.
  assert.equal(liveChats(prev, { ...prev, runs: [{ ...prev.runs[0], steps: [{ id: "s" }] }] }, {}), null);
  assert.equal(liveChats(prev, { ...prev, runs: [{ ...prev.runs[0], status: "Completed" }] }, {}), null);
  assert.equal(liveChats(prev, { ...prev, intents: { c1: "Reading" } }, { fields: { intents: { c1: "Reading" } } }), null);
});

test("a live thinking change reaches watchers of its chat and of every chat, not the whole window", () => {
  const ws = new WindowState();
  ws.whole(base());
  let whole = 0, mine = 0, other = 0, any = 0;
  ws.subscribe(() => whole++);
  ws.subscribeLive("c1", () => mine++);
  ws.subscribeLive("c2", () => other++);
  ws.subscribeLive("*", () => any++);
  const before = ws.workspace();
  assert.equal(ws.liveVersion("c1"), 0);
  assert.equal(ws.hot({ base: 1, seq: 2, appends: [{ name: "thinking", chat: "c1", from: 6, add: " look" }], runs: [{ id: "r1", rest: { ...run(), reasoning: [{ id: "a", text: "Let me look" }] } }] }), true);
  assert.deepEqual([whole, mine, other, any], [0, 1, 0, 1]);
  assert.equal(ws.liveVersion("c1"), 1);
  assert.equal(ws.liveVersion("c2"), 0);
  assert.equal(ws.liveVersion(""), 0);
  assert.notEqual(ws.workspace(), before, "the snapshot the window draws from holds the new thinking");
  assert.equal(ws.workspace().thinking.c1, "Let me look");
  // Reply text alone: nobody but the text's own row hears.
  let text = 0;
  ws.subscribeText("c2", () => text++);
  ws.hot({ base: 1, seq: 3, appends: [{ name: "streams", chat: "c2", from: 5, add: "!" }] });
  assert.deepEqual([whole, mine, any, text], [0, 1, 1, 1]);
  // A step: the whole window.
  ws.hot({ base: 1, seq: 4, runs: [{ id: "r1", order: ["s1"], steps: [{ id: "s1", name: "shell" }] }] });
  assert.equal(whole, 1);
});


test("the cards behind the rows: one for each stretch of neighbouring rows drawn, a kept row far away one of its own", () => {
  // One day group: its head at 0, then 60 rows at 1..60.
  const items = [{ kind: "head", key: "h", group: "day", first: true }, ...Array.from({ length: 60 }, (_, n) => ({ kind: "row", key: "c" + n, group: "day", chat: { id: "c" + n }, top: n === 0, bottom: n === 59 }))];
  const drawn = (from, to, kept) => withKept(Array.from({ length: to - from + 1 }, (_, n) => from + n), kept, items.length).map((index) => ({ index }));
  const spans = (runs) => runs.map((run) => [run.from, run.to]);
  // The window alone; then with a row kept mounted below it, inside it, and right at its edge.
  assert.deepEqual(spans(cardRuns(drawn(24, 40, []), items)), [[24, 40]]);
  assert.deepEqual(spans(cardRuns(drawn(5, 20, [30]), items)), [[5, 20], [30, 30]]);
  assert.deepEqual(spans(cardRuns(drawn(24, 40, [30]), items)), [[24, 40]], "a kept row among the drawn rows is part of their card");
  assert.deepEqual(spans(cardRuns(drawn(31, 45, [30]), items)), [[30, 45]]);
  // Heads and empty lines are never part of a card.
  assert.deepEqual(spans(cardRuns(drawn(0, 3, []), items)), [[1, 3]]);
  assert.deepEqual(cardRuns(drawn(24, 26, []), items)[0].items.map((v) => v.index), [24, 25, 26]);
});
