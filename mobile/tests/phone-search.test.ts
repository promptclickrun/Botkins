// Search on the phone shares the desktop palette's rules (desktop/src/shared/commandPalette.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { paletteResults, quickThread } from "../src/features/home/searchModel";

const source = {
  bots: [{ id: "g", name: "Glory" }, { id: "a", name: "Alfie" }],
  chats: [{ id: "c", title: "Fix the relay", botId: "g", time: 2 }],
  projects: [{ id: "p", name: "Relay" }],
  places: [{ id: "work", title: "Work" }],
  settings: [{ tab: "/settings/appearance", title: "Appearance", words: "theme dark" }],
};

test("the phone finds bots, threads, projects, places and settings with the desktop's rules", () => {
  assert.deepEqual(paletteResults("relay", source).map((i) => i.key), ["thread:c", "project:p"]);
  assert.deepEqual(paletteResults("dark", source).map((i) => i.target), ["/settings/appearance"]);
  assert.deepEqual(paletteResults("", source).map((i) => i.key), ["thread:c", "place:work"]);
});

test("@bot prompt starts a thread, only for a person who may chat", () => {
  assert.deepEqual(quickThread("@glory hi there", source.bots), { botId: "g", botName: "Glory", prompt: "hi there" });
  assert.equal(quickThread("@glory hi there", source.bots, false), undefined);
  assert.deepEqual(paletteResults("@a", source).map((i) => i.target), ["a"]);
});
