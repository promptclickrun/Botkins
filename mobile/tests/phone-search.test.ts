// Search on the phone shares the desktop palette's rules (desktop/src/shared/commandPalette.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { paletteResults, quickThread } from "../src/features/home/searchModel";

import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";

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

for (const inbox of [undefined, "1"]) test(`Search opens the selected chat from ${inbox ? "Inbox" : "other screens"}`, async t => {
  const opened = [];
  let mainChat = inbox ? "carousel" : "brief";
  const Search = phoneModule("../src/features/home/Search", {
    "expo-router": { useLocalSearchParams: () => ({ inbox }), router: { back: () => opened.push("back"), push: route => opened.push(route) } },
    "lucide-react-native": new Proxy({}, { get: (_, key) => key }),
    "react-native": { TextInput: "Input", View: "View", ScrollView: "ScrollView" },
    "@/features/all/placeIcons": { PLACE_ICONS: {} }, "@/features/all/open": {}, "@/features/chat/navigate": { openChat: id => opened.push(id) },
    "./pickThread": { pickThread: (id, duo) => opened.push([id, duo]) },
    "@/features/chat/open": { openBotChat: (id, _tap, _viewer, open) => open(id), openInboxChat: id => opened.push(`inbox:${id}`) },
    "./useWorkAccess": { useWorkAccess: () => id => ({ view: true, chat: true, createChat: id !== "a", viewChats: true, projects: true, live: true }) },
    "@/features/all/usePlaces": { usePlaces: () => ["chats", "projects", "work"] },
    "@/state/hooks": { useBots: () => source.bots, useChats: () => source.chats, usePart: () => source.projects, useMember: () => false, useCan: () => true },
    "@/state/link": {
      attempt: promise => promise, startBotThread: async bot => `thread:${bot}`,
      api: { send: (id, prompt) => opened.push([id, prompt]) },
    },
    "@/state/prefs": { usePrefs: pick => pick({ mainChat }), setPrefs: patch => opened.push(patch) },
    "@/ui": new Proxy({ useShape: () => ({ duo: true }), useTheme: () => ({ colors: {}, control: { field: 44 }, type: {} }), radius: {}, space: {} },
      { get: (kit, key) => key in kit ? kit[key] : key }),
  }).default;
  const screen = await mount(el(Search));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const list = tree.findByType("ScrollView");
  const input = tree.findByType("Input");
  const labels = () => list.findAllByType("Label").map(row => row.props.children);
  assert.equal(list.findAllByType("Input").length, 0);
  assert.equal(tree.findByType("Sheet").props.scroll, false);
  assert.equal(input.parent.props.collapsable, false);
  assert.deepEqual(labels(), ["Recent threads", "Go to"]);
  const type = text => act(async () => input.props.onChangeText(text));
  await type("relay");
  assert.deepEqual(labels(), ["Threads", "Projects"]);
  list.findAllByType("Row")[0].props.onPress();
  assert.deepEqual(opened.splice(0), ["back", inbox ? "inbox:c" : ["c", true]]);
  await type("@glory hi");
  assert.equal(list.findByType("Row").props.title, "Ask Glory");
  await act(async () => list.findByType("Row").props.onPress());
  assert.deepEqual(opened.splice(0), [["thread:g", "hi"], "back", inbox ? "inbox:thread:g" : "thread:g"]);
  await act(async () => tree.findByType("IconButton").props.onPress());
  assert.equal(input.props.value, "");
  assert.deepEqual(labels(), ["Recent threads", "Go to"]);
  await type("glory");
  list.findByType("Row").props.onPress();
  assert.deepEqual(opened.splice(0), ["back", inbox ? "inbox:g" : "g"]);
  if (!inbox) {
    mainChat = "carousel";
    await type("alfie");
    list.findByType("Row").props.onPress();
    assert.deepEqual(opened, ["back", { pathname: "/bot/[id]", params: { id: "a" } }], "a view-only bot cannot replace Last used");
  }
});
