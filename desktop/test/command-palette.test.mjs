// The command palette's plain logic (src/shared/commandPalette.ts): what a query finds, in what order, and
// the "@bot prompt" quick thread.
import test from "node:test";
import assert from "node:assert/strict";
import { matchScore, mentionBots, paletteResults, quickThread, snippet } from "../src/shared/commandPalette.ts";

const bots = [
  { id: "a", name: "Alfie", role: "Head of orchestration" },
  { id: "g", name: "Glory", role: "Coding partner" },
  { id: "gd", name: "Gordie", role: "Household manager" },
  { id: "h", name: "Hidden", role: "", hidden: true },
];
const chats = [
  { id: "c1", title: "Fix the relay", botId: "g", time: 3, messages: [{ role: "user", text: "Why does the relay drop sockets?" }, { role: "assistant", text: "The relay closes idle sockets after 60 s." }] },
  { id: "c2", title: "Grocery list", botId: "gd", time: 5, messages: [{ role: "user", text: "Add oat milk" }] },
  { id: "c3", title: "Old relay notes", botId: "g", time: 1, archived: true, messages: [{ role: "user", text: "relay relay" }] },
  { id: "r1", title: "Morning brief", botId: "gd", time: 4, routine: true, messages: [] },
];
const source = {
  bots,
  chats,
  projects: [{ id: "p1", name: "Botkins relay" }],
  places: [{ id: "Chats", title: "Threads" }, { id: "Work", title: "Work" }, { id: "All", title: "All" }],
  settings: [{ tab: "appearance", title: "Appearance", words: "theme dark light" }, { tab: "chats", title: "Chat", words: "thinking tool calls" }],
};

test("a match is ranked: start of the text, start of a word, anywhere", () => {
  assert.equal(matchScore("Relay notes", "rel"), 3);
  assert.equal(matchScore("Fix the relay", "rel"), 2);
  assert.equal(matchScore("Correlate", "rel"), 1);
  assert.equal(matchScore("Grocery", "rel"), 0);
  assert.equal(matchScore("Café", "cafe"), 3, "accents are ignored");
  assert.equal(matchScore("anything", "  "), 0);
});

test("an empty query offers the latest threads, what can be started, then the places", () => {
  const starts = paletteResults("", { ...source, start: [{ id: "new-chat", title: "New chat" }] });
  assert.deepEqual(starts.map((i) => i.key), ["thread:c2", "thread:c1", "place:new-chat", "place:Chats", "place:Work", "place:All"]);
  assert.deepEqual(starts.map((i) => i.group).filter(Boolean), ["Start"], "what starts something has its own heading");
  assert.deepEqual(paletteResults("new", { ...source, start: [{ id: "new-chat", title: "New chat" }] }).map((i) => i.key), ["place:new-chat"]);
  const items = paletteResults("", source);
  assert.deepEqual(items.map((i) => i.key), ["thread:c2", "thread:c1", "place:Chats", "place:Work", "place:All"]);
  assert.equal(items[0].detail, "Gordie", "a thread names its bot");
  const [main] = paletteResults("", { ...source, chats: [{ id: "m", title: "Main", botId: "g", time: 9, main: true }] });
  assert.deepEqual([main.title, main.detail], ["Glory", "Main chat"], "a Main chat goes by its bot's name");
});

test("a query finds bots, threads, messages, projects, routines, places and settings in that order", () => {
  const items = paletteResults("relay", source);
  assert.deepEqual(items.map((i) => i.kind), ["thread", "message", "project"]);
  assert.ok(!items.some((i) => i.target === "c3"), "archived chats are left out");
  const message = items.find((i) => i.kind === "message");
  assert.equal(message.target, "c1");
  assert.equal(message.messageIndex, 1, "the newest message that matches");
  assert.equal(message.detail, "Fix the relay");

  assert.deepEqual(paletteResults("gl", source).map((i) => i.key), ["bot:g"]);
  assert.deepEqual(paletteResults("household", source).map((i) => i.key), ["bot:gd"], "a bot's role is searched too");
  assert.deepEqual(paletteResults("hidden", source), [], "a hidden bot is not offered");
  assert.deepEqual(paletteResults("morning", source).map((i) => i.kind), ["routine"]);
  assert.deepEqual(paletteResults("threads", source).map((i) => i.key), ["place:Chats"]);
  assert.deepEqual(paletteResults("dark", source).map((i) => i.key), ["setting:appearance"], "a setting's words are searched");
  assert.deepEqual(paletteResults("m", source).filter((i) => i.kind === "message"), [], "one letter doesn't search messages");
});

test("@name offers bots, and @name with a message is a quick thread", () => {
  assert.deepEqual(mentionBots("@g", bots).map((i) => i.target), ["g", "gd"]);
  assert.deepEqual(paletteResults("@", source).map((i) => i.target), ["a", "g", "gd"], "hidden bots are not offered");
  assert.deepEqual(paletteResults("@zz", source), []);
  assert.equal(quickThread("@glory", bots), undefined, "no message yet");
  assert.deepEqual(quickThread("@glory fix the build", bots), { botId: "g", botName: "Glory", prompt: "fix the build" });
  assert.deepEqual(quickThread("  @Gor  plan dinner\nfor four ", bots), { botId: "gd", botName: "Gordie", prompt: "plan dinner\nfor four" });
  assert.equal(quickThread("@nobody hi", bots), undefined);
  assert.equal(quickThread("@hidden hi", bots), undefined);
  // An exact name wins over a longer one that starts the same.
  const two = [{ id: "1", name: "Al Bundy" }, { id: "2", name: "Al" }];
  assert.equal(quickThread("@al hi", two).botId, "2");
});

test("a message's snippet keeps the words around the match", () => {
  const long = "word ".repeat(40) + "needle " + "tail ".repeat(40);
  const cut = snippet(long, "needle", 60);
  assert.ok(cut.includes("needle"));
  assert.ok(cut.startsWith("…") && cut.endsWith("…"));
  assert.ok(cut.length <= 62);
  assert.equal(snippet("short text", "text"), "short text");
});

test("a person who may not chat gets no quick thread: \"@\" only searches", () => {
  assert.equal(quickThread("@glory fix the build", bots, false), undefined);
  const items = paletteResults("@glory fix", source, false);
  assert.ok(!items.some((i) => i.title.startsWith("@")), "no \"@bot\" rows to start a thread");
  assert.deepEqual(paletteResults("@gl", source, false).map((i) => i.key), ["bot:g"], "the name is searched like any query");
  assert.deepEqual(paletteResults("@", source, false).map((i) => i.kind).filter((k) => k === "bot"), []);
});
