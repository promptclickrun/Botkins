import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";

// Metro resolves the avatar assets on device. Node only needs their names.
const load = createRequire(__filename);
load.extensions[".webp"] = (module, file) => { module.exports = file; };
const { encodeWatchSnapshot, parseWatchCommand, WATCH_MESSAGE_LIMIT, WATCH_SNAPSHOT_BYTES, WATCH_TEXT_LIMIT, watchSnapshotOf } =
  load("../src/features/watch/model") as typeof import("../src/features/watch/model");

const bot = { id: "bot-primary", name: "Koda", role: "Research assistant", instructions: "", face: "searching", look: { head: "sprig", palette: "original" } };
const otherBot = { ...bot, id: "bot-other", name: "Other", hidden: true };
const chat = { id: "chat-latest", botId: bot.id, title: "Secure input retry", time: 20, count: 3 };
const older = { ...chat, id: "chat-old", title: "Older", time: 10 };

function state() {
  return {
    pairing: { serverId: "host-1", name: "Studio Mac", serverKey: "", secretKey: "", deviceId: "phone-1", hosts: [] },
    link: "online" as const,
    parts: {
      bots: [otherBot, bot],
      chats: [older, chat],
      live: { requests: [], active: [], streams: {}, thinking: {}, intents: {}, speakers: {}, queued: {} },
    },
    chats: {
      [chat.id]: {
        from: 0,
        total: 3,
        messages: [
          { role: "user" as const, text: "Fix it", time: 1 },
          { role: "assistant" as const, text: "I found the retry branch.", time: 2 },
          { role: "command" as const, text: "/hidden" },
        ],
        runs: {},
      },
    },
    texts: {},
  } as any;
}

test("Watch sees the first visible Botkin, its latest one-to-one chat and a bounded transcript", () => {
  const snapshot = watchSnapshotOf({ state: state(), revision: 4 });
  assert.equal(snapshot.bot?.id, bot.id);
  assert.equal(snapshot.computer?.id, "host-1");
  assert.equal(snapshot.chat?.id, chat.id);
  assert.deepEqual(snapshot.chat?.messages.map((message) => message.who), ["you", "bot"]);
  assert.equal(snapshot.chat?.messages.at(-1)?.text, "I found the retry branch.");
  assert.equal(snapshot.revision, 4);
  assert.equal(snapshot.protocol, 1);
  assert.equal(watchSnapshotOf({ state: state(), revision: 5, chatId: older.id }).chat?.id, older.id);
});

test("Watch Home and recents respect the viewer's Main, including in the unified view", () => {
  const input = state();
  const member = { ...older, id: "mine", main: true, createdBy: "alice" };
  const owner = { ...chat, id: "private", main: true, title: "Owner only", time: 90 };
  const remote = { ...bot, id: "rh~second~b" };
  const remoteMain = { ...older, botId: remote.id, id: "rh~second~chat", main: true };
  input.parts.chats = [owner, chat, member, remoteMain];
  input.parts.meta = { serverId: "host-1", you: { kind: "member", memberId: "alice" } };
  const snapshot = watchSnapshotOf({ state: input, revision: 1 });
  assert.equal(snapshot.primaryChatId, member.id);
  assert.equal(snapshot.chat?.id, member.id);
  assert.deepEqual(snapshot.sessions.map(item => item.id), [chat.id, member.id]);
  const stale = watchSnapshotOf({ state: input, revision: 2, chatId: owner.id });
  assert.equal(stale.chat, null);
  assert.doesNotMatch(encodeWatchSnapshot(stale), /Owner only/);

  input.unified = true;
  input.unifiedHosts = [{ id: "host-1", included: true, memberId: "alice" }, { id: "second", included: true }];
  input.parts.bots.unshift(remote);
  input.parts.meta = { serverId: "second", you: { kind: "owner" } };
  const merged = watchSnapshotOf({ state: input, revision: 3 });
  assert.equal(merged.bot?.id, bot.id);
  assert.equal(merged.chat?.id, member.id);
  assert.doesNotMatch(encodeWatchSnapshot(merged), /Owner only/);
  input.parts.bots = [remote];
  assert.equal(watchSnapshotOf({ state: input, revision: 4 }).bot, null, "an unpicked secondary never takes over Home");
  const override = watchSnapshotOf({ state: input, revision: 5, primaryId: remote.id });
  assert.equal(override.chat?.id, remoteMain.id);
});

test("Watch hides vacated card shells, including a last-message fallback", () => {
  const input = state();
  input.chats[chat.id].messages = [{role:"assistant", text:"[SILENT]"}, {role:"assistant", text:""}];
  input.parts.chats[1] = { ...chat, last: {role:"assistant",text:"[SILENT]"} };
  assert.deepEqual(watchSnapshotOf({state:input,revision:1}).chat?.messages, []);
  input.chats[chat.id].messages.push({role:"assistant",text:"New summary"});
  assert.deepEqual(watchSnapshotOf({state:input,revision:2}).chat?.messages.map(m=>m.text), ["New summary"]);
});

test("Watch handoff names only the live request in the selected chat and omits response data", () => {
  const input = state();
  input.parts.live.requests = [{ id: "other", chatId: older.id }, { id: "expired", chatId: chat.id, expiresAt: 1 },
    { id: "group1", chatId: chat.id, kind: "permission", group: { draft: "never transmitted" } }];
  const snapshot = watchSnapshotOf({ state: input, revision: 6 });
  assert.equal(snapshot.chat?.requestId, "group1");
  assert.doesNotMatch(encodeWatchSnapshot(snapshot), /never transmitted/);
  const command = { command: "openOnPhone", chatId: chat.id, requestId: snapshot.chat?.requestId };
  assert.deepEqual(parseWatchCommand(command), command);
  assert.equal(parseWatchCommand({ ...command, requestId: "x".repeat(201) }), null);
  assert.equal(parseWatchCommand({ ...command, chatId: undefined }), null);
});

test("the picked primary Watch Botkin wins while visible and sessions span every visible Botkin", () => {
  const input = state();
  const second = { ...bot, id: "bot-second", name: "Gordie" };
  const routine = { ...chat, id: "chat-routine", botId: second.id, time: 40, schedules: [{ routine: true }] };
  const secondChat = { ...chat, id: "chat-second", botId: second.id, title: "Thursday plan", time: 30 };
  const empty = { ...chat, id: "chat-empty", botId: second.id, time: 50, count: 0 };
  const hiddenChat = { ...chat, id: "chat-hidden", botId: otherBot.id, time: 60 };
  input.parts.bots = [otherBot, bot, second];
  input.parts.chats = [older, chat, secondChat, routine, empty, hiddenChat];

  const picked = watchSnapshotOf({ state: input, revision: 1, primaryId: second.id });
  assert.equal(picked.bot?.id, second.id);
  assert.equal(picked.chat?.id, empty.id);
  assert.deepEqual(picked.sessions.map((item) => item.id), [empty.id, secondChat.id, chat.id, older.id]);
  assert.deepEqual(picked.bots.map((item) => item.id), [second.id, bot.id]);

  const fallback = watchSnapshotOf({ state: input, revision: 2, primaryId: otherBot.id });
  assert.equal(fallback.bot?.id, bot.id);
  assert.deepEqual(fallback.sessions.map((item) => item.id), [secondChat.id, chat.id, older.id]);

  const otherCall = watchSnapshotOf({ state: input, revision: 3, chatId: secondChat.id });
  assert.equal(otherCall.bot?.id, bot.id);
  assert.equal(otherCall.chat?.id, secondChat.id);
  assert.equal(otherCall.chat?.botId, second.id);
});

test("Watch transcript clips text, drops excess entries and follows the current stream", () => {
  const input = state();
  input.chats[chat.id].messages = Array.from({ length: 30 }, (_, index) => ({
    role: index % 2 ? "assistant" : "user",
    text: "x".repeat(WATCH_TEXT_LIMIT + 20),
    time: index,
  }));
  input.texts[chat.id] = { stream: "The fallback is now isolated.", thinking: "" };
  const snapshot = watchSnapshotOf({ state: input, revision: 5 });
  assert.ok(snapshot.chat);
  assert.ok(snapshot.chat.messages.length <= WATCH_MESSAGE_LIMIT);
  assert.ok(snapshot.chat.messages.every((message) => message.text.length <= WATCH_TEXT_LIMIT));
  assert.equal(snapshot.chat.messages.at(-1)?.text, "The fallback is now isolated.");
  assert.equal(snapshot.chat.messages.at(-1)?.final, false);
});

test("an encoded Watch snapshot remains inside application-context size and parses controls", () => {
  const input = watchSnapshotOf({ state: state(), revision: 8, voice: { status: "talking", sessionId: "voice-1", level: 0.3 } });
  const encoded = encodeWatchSnapshot(input);
  const bytes = Buffer.byteLength(encoded, "utf8");
  assert.ok(bytes <= WATCH_SNAPSHOT_BYTES);
  assert.deepEqual(parseWatchCommand({ command: "mute", value: true }), { command: "mute", value: true });
  assert.deepEqual(parseWatchCommand({ command: "openOnPhone", chatId: "chat-1" }), { command: "openOnPhone", chatId: "chat-1" });
  assert.deepEqual(parseWatchCommand({ command: "endVoice", value: 4 }), { command: "endVoice" });
  assert.deepEqual(parseWatchCommand({ command: "startVoice" }), { command: "startVoice" });
  assert.deepEqual(parseWatchCommand({ command: "startVoice", fresh: true }), { command: "startVoice", fresh: true });
  assert.deepEqual(parseWatchCommand({ command: "startVoice", chatId: "chat-1", fresh: true }), { command: "startVoice", chatId: "chat-1" });
  assert.deepEqual(parseWatchCommand({ command: "startVoice", chatId: "x".repeat(201) }), { command: "startVoice" });
  assert.equal(parseWatchCommand({ command: "mute", value: "yes" }), null);
  assert.equal(parseWatchCommand({ command: "unknown" }), null);
});

test("Watch sends preserve the intended recipient and never truncate a draft", () => {
  const target = { computerId: "host", botId: "bot", chatId: "chat" };
  const send = { command: "sendMessage", ...target, requestId: "request-1", text: "hello" };
  assert.deepEqual(parseWatchCommand({ ...send, text: "  hello  ", unrelated: "ignore" }), send);
  assert.deepEqual(parseWatchCommand({ ...target, command: "refresh" }), { command: "refresh", target });
  for (const invalid of [
    { botId: "" }, { computerId: undefined }, { requestId: null }, { chatId: "" }, { chatId: 7 },
    { chatId: "x".repeat(201) }, { text: "\n" }, { text: "a\0b" }, { text: "x".repeat(WATCH_TEXT_LIMIT + 1) },
  ]) assert.equal(parseWatchCommand({ ...send, ...invalid }), null);
  const snapshot = watchSnapshotOf({ state: state(), chatId: older.id, revision: 4 });
  assert.equal(snapshot.chat?.id, older.id);
  assert.equal(snapshot.primaryChatId, chat.id, "the widget's destination survives opening another thread");
  assert.equal(snapshot.hydrating, false);
});
