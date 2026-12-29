import { test } from "node:test";
import assert from "node:assert/strict";
import { makeChange, restoreLatest, type Change } from "../src/features/settings/recent";
import { act, createElement } from "react";
import { mount, phoneModule } from "./render-phone";
import { create } from "zustand";
import { scopeId } from "../src/state/unified";

const settle = () => new Promise(resolve => setImmediate(resolve));

test("Undo rechecks the latest record, scope, and every value before a write", () => {
  const before = { mode: "system", darkTheme: "ink", lightTheme: "fern", themePicked: true } as const;
  const after = { darkTheme: "fig", lightTheme: "fig", themePicked: true };
  const change = makeChange("appearance", "A", before, after)!;
  const changes: Change[] = [change];
  assert.equal(restoreLatest(changes, change, "B", after), undefined);
  assert.equal(restoreLatest(changes, change, "A", { ...after, darkTheme: "ink" }), undefined);
  assert.deepEqual(restoreLatest(changes, change, "A", after), { darkTheme: "ink", lightTheme: "fern", themePicked: true });
  changes.unshift(makeChange("chat", "A", { work: "off" }, { work: "lines" })!);
  assert.equal(restoreLatest(changes, change, "A", after), undefined);
});

test("undoing the Home choice restores the device default and its automatic selection", () => {
  const before = { homeScreen: "bots", homeScreenPicked: false } as const;
  const after = { homeScreen: "primary", homeScreenPicked: true } as const;
  const item = makeChange("appearance", "A", before, after)!;
  assert.equal(item.title, "Home screen");
  assert.deepEqual(restoreLatest([item], item, "A", after), before);
});

test("only explicit, changed display preferences may enter history", () => {
  const before = { haptics: true, settingsHost: "a" };
  for (const patch of [{ settingsHost: "b" }, { haptics: true }, { haptics: false, key: "private" }, { grants: true }, { clearCache: true }]) {
    assert.equal(makeChange("appearance", "A", before, patch), undefined);
  }
  const item = makeChange("appearance", "A", before, { haptics: false })!;
  assert.deepEqual(item.before, { haptics: true });
  assert.deepEqual(restoreLatest([item], item, "A", { haptics: false }), { haptics: true });
});

test("a rejected device write rolls back and a new audience blocks the actual Undo action", async () => {
  let refuse = true;
  const prefs = phoneModule("../src/state/prefs", {
    "@/state/keep": { readKept: async () => null, keep: async () => { if (refuse) throw new Error("storage unavailable"); } },
  });
  const useApp = create(() => ({ pairing: { serverId: "A" }, parts: { meta: { serverId: "A" } }, unified: true,
    unifiedHosts: [{ id: "A", included: true, state: "online" }], settingsHostId: "A", link: "online", synced: true }));
  const errors: string[] = [];
  const { changeAppearance, undoChange, useChanges } = phoneModule("../src/features/settings/changes", {
    "@/state/chatPrefs": {}, "@/state/prefs": prefs, "@/state/store": { useApp, onComputerChange: () => {}, showToast: (text: string) => errors.push(text) },
  });
  changeAppearance({ haptics: false });
  await settle();
  assert.equal(prefs.usePrefs.getState().haptics, true);
  assert.equal(errors.length, 1);
  assert.deepEqual(useChanges.getState().items, []);
  refuse = false;
  changeAppearance({ haptics: false });
  await settle();
  const [item] = useChanges.getState().items;
  const hosts = useApp.getState().unifiedHosts;
  useApp.setState({ unifiedHosts: [...hosts, { id: "B", included: true, state: "online" }] });
  undoChange(item);
  assert.equal(prefs.usePrefs.getState().haptics, false);
  assert.equal(errors.length, 2);
  useApp.setState({ unifiedHosts: hosts });
  undoChange(item);
  await settle();
  assert.equal(prefs.usePrefs.getState().haptics, true);
  assert.deepEqual(useChanges.getState().items, []);
});

function phone() {
  const useApp = create(() => ({ booted: true, pairing: { serverId: "A" }, parts: { meta: { serverId: "A" }, voice: { tts: { auto: true } } },
    unified: false, settingsHostId: null, link: "online", synced: true }));
  const errors: string[] = [];
  const store = { useApp, onComputerChange: () => {}, showToast: (text: string) => errors.push(text) };
  const data = new Map<string, string>();
  const storage = {
    readKept: async (key: string) => data.get(key) ?? null,
    keep: async (key: string, value: string) => { data.set(key, value); },
  };
  function open() {
    const prefs = phoneModule("../src/state/prefs", { "@/state/keep": storage });
    const chat = phoneModule("../src/state/chatPrefs", {
      "@/state/keep": storage, "./store": store, "react-native": { Platform: { OS: "ios", isPad: false } },
    });
    const changes = phoneModule("../src/features/settings/changes", {
      "@/state/chatPrefs": chat, "@/state/prefs": prefs, "@/state/store": store,
    });
    return { prefs, chat, changes, ready: Promise.all([prefs.loadPrefs(), chat.loadChatPrefs()]) };
  }
  function rejectNext() {
    const keep = storage.keep;
    const write = Promise.withResolvers<void>();
    storage.keep = () => { storage.keep = keep; return write.promise; };
    return () => write.reject(new Error("storage unavailable"));
  }
  return { open, rejectNext, errors, useApp };
}

async function chatSettings(t, projects = []) {
  const { open } = phone();
  const { chat, changes, prefs, ready } = open();
  await ready;
  const { default: Chat } = phoneModule("../src/features/settings/Chat", {
    "@react-native-menu/menu": { MenuView: "Menu" }, "react-native": { View: "View" },
    "expo-router": {}, "lucide-react-native": { ChevronsUpDown: "Arrows" },
    "@/state/hooks": { useSettings: () => ({}), usePart: key => key === "meta" ? { you: { kind: "member" }, capabilities: [] } : undefined,
      useOnline: () => false, useCan: () => false, useCapability: () => false, useThreadProjects: () => projects },
    "@/state/chatPrefs": chat, "@/state/prefs": prefs, "./changes": changes, "./Settings": {}, "@/state/link": {},
    "@/ui": { Group: "Group", Label: "Label", More: "More", Row: "Row", Page: "Page", T: "T", space: {}, useTheme: () => ({ colors: {} }) },
    "@/features/people/sharing": { SHARE_ITEMS: [], SHARING_HELP: "" },
    // A member sees no Learning group (src/features/settings/Learning.tsx is the owner's).
    "./Learning": { LearningSwitches: "LearningSwitches", useLearningPolicy: () => ({ available: false, on: false }) },
    "../../../../desktop/src/shared/learningConsent": { LEARNING_COPY: { settingsTitle: "Learning" } },
  });
  const screen = await mount(createElement(Chat));
  t.after(() => screen.unmount());
  return { screen, open, chat, changes };
}

test("Chat settings hide the bot label and can restore it with Undo", async t => {
  const { screen, changes } = await chatSettings(t);
  const row = () => screen.root.root.findByProps({ title: "Show name and role" }).props;
  assert.equal(row().toggled, true);
  await act(async () => { row().onToggle(false); await settle(); });
  assert.equal(row().toggled, false);
  const change = changes.useChanges.getState().items[0];
  assert.equal(change.title, "Show name and role");
  await act(async () => { changes.undoChange(change); await settle(); });
  assert.equal(row().toggled, true);
});

test("Show recent threads starts off and can be undone on this phone", async t => {
  const { screen, changes } = await chatSettings(t);
  const row = () => screen.root.root.findByProps({ title: "Show recent threads" }).props;
  assert.equal(row().toggled, false);
  await act(async () => { row().onToggle(true); await settle(); });
  assert.equal(row().toggled, true);
  const change = changes.useChanges.getState().items[0];
  assert.equal(change.title, "Show recent threads");
  await act(async () => { changes.undoChange(change); await settle(); });
  assert.equal(row().toggled, false);
});

test("Chat settings explain deferred reactions and undo the switch", async t => {
  const { screen, changes } = await chatSettings(t);
  const row = () => screen.root.root.findByProps({ title: "Real-time emoji reactions" }).props;
  assert.match(row().subtitle, /with your next message/);
  await act(async () => { row().onToggle(false); await settle(); });
  assert.equal(row().toggled, false);
  await act(async () => { changes.undoChange(changes.useChanges.getState().items[0]); await settle(); });
  assert.equal(row().toggled, true);
});

test("Chat settings save one computer-qualified default on this phone and let No project clear it", async t => {
  const projects = ["A", "B"].map(host => ({ id: "p", name: "Work", ref: scopeId(host, "p"), hostName: host }));
  const { screen, open, changes } = await chatSettings(t, projects);
  const menus = () => screen.root.root.findAllByType("Menu").map(m => m.props);
  const menu = () => menus().find(m => m.title === "Default project");
  assert.equal(menu().title, "Default project");
  const choose = index => act(async () => { menu().onPressAction({ nativeEvent: { event: menu().actions[index].id } }); await settle(); });
  assert.deepEqual(menu().actions.map(a => a.title), ["No project", "Work · A", "Work · B"]);
  await choose(2);
  const restarted = open();
  await restarted.ready;
  assert.equal(restarted.chat.useChatPrefs.getState().defaultProject, scopeId("B", "p"));
  assert.equal(menu().actions[2].state, "on");
  await choose(0);
  assert.equal(menu().actions[0].state, "on");
  await act(async () => { changes.undoChange(changes.useChanges.getState().items[0]); await settle(); });
  assert.equal(menu().actions[2].state, "on");
});

test("Chat settings no longer offer the Inbox view or what selecting a bot opens", async t => {
  const { screen } = await chatSettings(t);
  const titles = screen.root.root.findAllByType("Menu").map(m => m.props.title);
  for (const gone of ["Chats in Inbox", "When you select a bot", "Threads side menu"]) assert.ok(!titles.includes(gone), gone);
  // Voice is the owner's page, so a member keeps the switch here (chatSettings mounts one).
  assert.equal(screen.root.root.findAllByProps({ title: "Read replies aloud" }).length, 1);
  assert.equal(screen.root.root.findAllByProps({ title: "Show link previews" }).length, 0, "the computer's own choice");
});

for (const area of ["appearance", "chat"] as const) {
  test(`${area}: the next queued write and a restart both exclude the rejected edit`, async () => {
    const { open, rejectNext, errors } = phone();
    const first = open();
    await first.ready;
    const published: object[] = [];
    first.prefs.onPrefsPatch((patch: object) => published.push(patch));
    first.chat.onChatPrefsPatch((patch: object) => published.push(patch));
    const fail = rejectNext();
    const update = area === "appearance" ? first.changes.changeAppearance : first.changes.changeChat;
    const rejected = area === "appearance" ? { haptics: false } : { updates: false };
    const second = area === "appearance" ? { controlSize: "large" } : { timestamps: true };
    update(rejected);
    await settle();
    update(second);
    fail();
    await settle();
    const restarted = open();
    await restarted.ready;
    for (const { prefs, chat } of [first, restarted]) {
      if (area === "appearance") {
        assert.equal(prefs.usePrefs.getState().haptics, true);
        assert.equal(prefs.usePrefs.getState().controlSize, "large");
      } else {
        assert.equal(chat.useChatPrefs.getState().updates, true);
        assert.equal(chat.useChatPrefs.getState().timestamps, true);
      }
    }
    assert.equal(errors.length, 1);
    assert.deepEqual(published, [second]);
    assert.deepEqual(first.changes.useChanges.getState().items.map((item: Change) => item.after), [second]);
  });
}

test("switching computer while the phone saves cannot sync that edit to the new computer", async () => {
  const { open, useApp } = phone();
  const { ready, prefs, changes } = open();
  await ready;
  const sent: object[] = [];
  prefs.onPrefsPatch((patch: object) => sent.push(patch));
  changes.changeAppearance({ mode: "dark" });
  useApp.setState(s => ({ pairing: { serverId: "B" }, parts: { ...s.parts, meta: { serverId: "B" } } }));
  await settle();
  assert.deepEqual(sent, []);
  assert.equal(prefs.usePrefs.getState().mode, "dark");
});

test("Undo after a failed overlapping theme change restores the last saved choice", async () => {
  const { open, rejectNext } = phone();
  const { ready, prefs, changes } = open();
  await ready;
  const fail = rejectNext();
  changes.changeAppearance({ lightTheme: "fern", darkTheme: "fern", themePicked: true });
  await settle();
  changes.changeAppearance({ darkTheme: "fig", themePicked: true });
  fail();
  await settle();
  assert.equal(prefs.usePrefs.getState().lightTheme, "ink");
  assert.equal(prefs.usePrefs.getState().darkTheme, "fig");
  changes.undoChange(changes.useChanges.getState().items[0]);
  await settle();
  const restarted = open();
  await restarted.ready;
  assert.equal(restarted.prefs.usePrefs.getState().themePicked, false);
  assert.equal(restarted.prefs.usePrefs.getState().darkTheme, "ink");
});

test("a rejected Read replies aloud override resumes the latest computer choice", async () => {
  const { open, useApp, rejectNext } = phone();
  const { ready, changes, chat } = open();
  await ready;
  const fail = rejectNext();
  changes.changeChat({ readAloud: false });
  await settle();
  useApp.setState(s => ({ parts: { ...s.parts, voice: { tts: { auto: false } } } }));
  fail();
  await settle();
  assert.equal(chat.useChatPrefs.getState().readAloud, false);
  assert.deepEqual(changes.useChanges.getState().items, []);
});

test("undoing Read replies aloud restores following the computer", async () => {
  const { open, useApp } = phone();
  const { ready, changes, chat } = open();
  await ready;
  assert.equal(chat.useChatPrefs.getState().readAloud, true);
  changes.changeChat({ readAloud: false });
  await settle();
  const [item] = changes.useChanges.getState().items;
  assert.ok(item);
  changes.undoChange(item);
  await settle();
  assert.equal(chat.useChatPrefs.getState().readAloud, true);
  useApp.setState(s => ({ parts: { ...s.parts, voice: { tts: { auto: false } } } }));
  assert.equal(chat.useChatPrefs.getState().readAloud, false);
});
