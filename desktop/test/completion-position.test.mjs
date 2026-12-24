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
