import assert from "node:assert/strict";
import test from "node:test";
import { chatDisplayField, chosenChatDisplay, cleanChatDisplay, DEFAULT_CHAT_DISPLAY } from "../desktop/link/settings-sync.mjs";
import { settleChatDisplay } from "../src/chatDisplay.ts";
import { CompletionScroll, finalReplyIndex } from "../src/completionScroll.ts";

const working = { id: "turn", chatId: "chat", time: 1, status: "Working" };
const done = { ...working, status: "Completed" };
const chat = { id: "chat", messages: [] };

test("the reply's beginning is the default; only a chosen latest stands against it", () => {
  // "latest" without the mark is what the whole record held before the default changed.
  for (const value of [undefined, null, "other", "latest", "beginning"]) {
    assert.equal(settleChatDisplay({ completionPosition: value }).completionPosition, "beginning");
  }
  assert.equal(settleChatDisplay({ completionPosition: "latest", completionPicked: true }).completionPosition, "latest");
});

test("the computer records a choice and lets an unchosen latest go", () => {
  const old = { ...DEFAULT_CHAT_DISPLAY, completionPosition: "latest" };
  // Read at start, or merged with another change: the old default gives way.
  assert.equal(chatDisplayField(chosenChatDisplay(old)).completionPosition, "beginning");
  assert.equal(chatDisplayField({ markdown: false }, old).completionPosition, "beginning");
  // An older app sends only what was picked, so its "latest" is a choice and survives the next start.
  const picked = chatDisplayField({ completionPosition: "latest" }, old);
  assert.deepEqual([picked.completionPosition, picked.completionPicked], ["latest", true]);
  assert.equal(chatDisplayField(chosenChatDisplay(picked)).completionPosition, "latest");
  assert.equal(chatDisplayField({ markdown: false }, picked).completionPosition, "latest");
  assert.equal(cleanChatDisplay(picked).completionPicked, true);
  assert.equal(DEFAULT_CHAT_DISPLAY.completionPosition, "beginning");
});

test("a successful completion waits for visibility and a rendered reply, then fires once", () => {
  const scroll = new CompletionScroll();
  scroll.observe([chat], [working], "beginning");
  assert.equal(scroll.take(chat.id, { visible: true, rendered: working.id }), false);
  scroll.observe([chat], [done], "beginning");
  assert.equal(scroll.take(chat.id, { visible: false, rendered: done.id }), false);
  assert.equal(scroll.take(chat.id, { visible: true, rendered: "other" }), false);
  assert.equal(scroll.take(chat.id, { visible: true, rendered: done.id }), true);
  scroll.observe([chat], [done], "beginning");
  assert.equal(scroll.take(chat.id, { visible: true, rendered: done.id }), false);
});

test("old history, failed, canceled, interrupted, quiet and default-mode turns stay put", () => {
  const scroll = new CompletionScroll();
  scroll.observe([chat], [done], "beginning");
  assert.equal(scroll.take(chat.id, { visible: true, rendered: done.id }), false);
  for (const [status, ending, noOutput, mode] of [
    ["Needs you", "failed"], ["Stopped", "stopped"], ["Interrupted", "interrupted"],
    ["Completed", "timed-out"], ["Completed", undefined, true], ["Completed", undefined, false, "latest"],
  ]) {
    const turn = new CompletionScroll();
    turn.observe([chat], [working], "beginning");
    turn.observe([chat], [{ ...done, status, ending, noOutput }], mode ?? "beginning");
    assert.equal(turn.take(chat.id, { visible: true, rendered: done.id }), false);
  }
});

test("leaving the live output suppresses the jump even after leaving and reopening that chat", () => {
  const scroll = new CompletionScroll();
  scroll.observe([chat], [working], "beginning");
  scroll.readerMoved(chat.id, working.id);
  scroll.observe([chat], [done], "beginning");
  assert.equal(scroll.take(chat.id, { visible: true, rendered: done.id }), false);
  const next = { ...done, time: 2, id: "fast" };
  scroll.observe([chat], [next, done], "beginning");
  assert.equal(scroll.take(chat.id, { visible: true, rendered: next.id }), true);
});

test("find the last final assistant message of this run on a hydrated transcript page", () => {
  const messages = [
    { role: "assistant", runId: "turn", text: "First speaker" },
    { role: "assistant", runId: "turn", text: "Last speaker" },
    { role: "assistant", runId: "turn", interim: true, text: "Update" },
    { role: "command", runId: "turn", text: "Output" },
    { role: "assistant", runId: "other", text: "Other reply" },
  ];
  assert.equal(finalReplyIndex({ messages, loaded: { from: 10, total: 15 } }, "turn"), 11);
  assert.equal(finalReplyIndex({ messages, loaded: { from: 10, total: 16 } }, "turn"), undefined);
  assert.equal(finalReplyIndex({ messages, loaded: null }, "turn"), undefined);
  assert.equal(finalReplyIndex({ messages, count: 16, loaded: { from: 10, total: 15 } }, "turn"), undefined);
  assert.equal(finalReplyIndex({ messages }, "missing"), undefined);
});

test("opening an older remote transcript cannot turn delayed run history into a new completion", () => {
  const scroll = new CompletionScroll();
  scroll.observe([{ ...chat, count: 12 }], [], "beginning");
  scroll.observe([chat], [done], "beginning");
  assert.equal(scroll.take(chat.id, { visible: true, rendered: done.id }), false);
});

test("go to the proposal, even if work and a short note follow it on another page", () => {
  const part = { role: "assistant", botId: "b", runId: done.id, answerId: "a", segmentId: "1", text: "Proposal" };
  const update = { ...part, text: "Checking", segmentId: "2", interim: true };
  const note = { ...part, segmentId: "3", text: "Note", answerPartCount: 2 };
  const index = (messages, from = 25) => finalReplyIndex({ messages, loaded: { from, total: from + messages.length } }, done.id);
  assert.equal(index([part, update, note]), 25);
  assert.equal(index([update, note], 26), undefined);
  assert.equal(index([note], 27), undefined);
  assert.equal(index([part, { ...part, role: "user" }, note]), 27);
  assert.equal(index([{ ...part, botId: "someone else" }, note]), 26);
  assert.equal(index([{ ...part, answerId: undefined }, { ...note, answerId: undefined }]), 26);
});

test("only a missing part at the page boundary triggers a read", async () => {
  const { earlierAnswer } = await import("../src/shared/answerParts.ts");
  const part = { role: "assistant", runId: "run", botId: "b", answerId: "a", segmentId: "s", text: "reply" };
  const last = { ...part, segmentId: "s2", answerPartCount: 2 };
  assert.equal(earlierAnswer([last], 1), "a");
  assert.equal(earlierAnswer([last, last], 1), "a");
  assert.equal(earlierAnswer([{ ...part, interim: true }, last], 1), "a");
  assert.equal(earlierAnswer([part, last], 1), undefined);
  assert.equal(earlierAnswer([last], 0), undefined);
  for (const change of [{ runId:"other" }, { botId:"other" }, { role:"user" }, { segmentId:undefined }, { answerId:"other" }]) {
    assert.equal(earlierAnswer([{ ...part, ...change }, last], 10), undefined);
  }
  for (const answerPartCount of [0, NaN, 1.5, 1, 4, "2", undefined]) assert.equal(earlierAnswer([{...last, answerPartCount}], 2), undefined);
});

test("a paired computer copies a paged answer in order and refuses a stale or missing prefix", async () => {
  const { replyForCopy } = await import("../src/windowHistory.ts");
  const part = { role: "assistant", runId: "run", botId: "b", answerId: "a", segmentId: "s", text: "Plan" };
  const work = { ...part, segmentId: "s1", text: "Checking", interim: true };
  const last = { ...part, segmentId: "s2", text: "Note", answerPartCount: 2 };
  const view = { id: "chat", loaded: { from: 40, total: 41 }, messages: [last] };
  const original = globalThis.window;
  try {
    let calls = [];
    const previous = new Map([[40, work], [39, part]]);
    globalThis.window = { botkins: { artifactMessagePage: async (id, index) => {
      assert.equal(id, "chat");
      const cursor = index + 11;
      calls.push(cursor);
      return previous.has(cursor) ? { from:cursor - 1, messages:[previous.get(cursor)] } : null;
    } } };
    assert.equal(await replyForCopy(view), "Plan\n\nNote");
    assert.deepEqual(calls, [40,39]);
    calls = [];
    assert.equal(await replyForCopy({...view, messages:[part, work, last], loaded: {from:38, total:41}}), "Plan\n\nNote");
    assert.deepEqual(calls, []);
    previous.set(40, {...part, runId: "old"});
    await assert.rejects(replyForCopy(view));
    previous.clear();
    await assert.rejects(replyForCopy(view));
    assert.deepEqual(calls, [40,40]);
  } finally {
    if(original === undefined) delete globalThis.window;
    else globalThis.window = original;
  }
});
