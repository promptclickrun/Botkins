// A bot's avatar state across all its chats (src/state/sessionActivity.ts botActivity).
import assert from "node:assert/strict";
import { test } from "node:test";
import { botActivity } from "../src/state/sessionActivity";

const live = (over: Record<string, unknown> = {}) => ({ streams: {}, thinking: {}, intents: {}, speakers: {}, queued: {}, requests: [], active: [], ...over }) as any;
const chat = (id: string, botId: string, more: Record<string, unknown> = {}) => ({ id, botId, title: id, time: 1, count: 1, ...more }) as any;

test("a bot's state comes from its own chats, a group chat it speaks in, an emote and typing", () => {
  const chats = [chat("a", "patch"), chat("g", "mira", { botIds: ["mira", "patch"] }), chat("m", "mira")];
  // A reply being written in its chat, and work in a group chat where it is the speaker.
  assert.equal(botActivity(live({ streams: { a: true } }), chats, "patch"), "talking");
  assert.equal(botActivity(live({ streams: { g: false }, intents: { g: "Running the tests" }, speakers: { g: "patch" } }), chats, "patch"), "coding");
  assert.equal(botActivity(live({ streams: { g: false }, intents: { g: "Running the tests" }, speakers: { g: "mira" } }), chats, "patch"), "idle");
  // An emote finds its bot through the chat, and typing counts only in a bot's own one-bot chat.
  assert.equal(botActivity(live({ emotes: { m: { state: "happy", at: Date.now() } } }), chats, "mira"), "happy");
  assert.equal(botActivity(live({ typing: { m: ["owner"] } }), chats, "mira"), "listening");
  assert.equal(botActivity(live({ typing: { g: ["owner"] } }), chats, "mira"), "idle");
  // A chat the phone does not know counts for nobody.
  assert.equal(botActivity(live({ streams: { gone: true } }), chats, "patch"), "idle");
});

test("a new chats array is read again, and the first chat with an id wins", () => {
  const state = live({ streams: { a: true } });
  assert.equal(botActivity(state, [chat("a", "patch")], "patch"), "talking");
  assert.equal(botActivity(state, [chat("a", "mira")], "patch"), "idle");
  assert.equal(botActivity(state, [chat("a", "mira"), chat("a", "patch")], "patch"), "idle");
});
