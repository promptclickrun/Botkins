// A chat row's preview and time (src/chatListItems.ts), and the live-only hot messages that do not
// wake the whole window (src/hotState.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { previewOfMessage, shortTimeFrom, startOfDay } from "../src/chatListItems.ts";
import { liveChats, WindowState } from "../src/hotState.ts";

const today = new Date(2026, 10, 20).getTime();
const hour = 3600000;
const chat = (id, time, more = {}) => ({ id, botId: "pip", title: id, time, messages: [], ...more });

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

