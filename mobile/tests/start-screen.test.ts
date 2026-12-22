import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";
import { useApp } from "../src/state/store";
import { barTabs } from "../src/state/tabs";
import { browseHome, homeSelection, startBotId } from "../src/state/homeTarget";
import { homeChatIdOf } from "../src/state/bootCacheLogic";
import { buildUnifiedHostsStatus } from "../src/state/unified";
import { HOME_BOT_WAIT_MS, waitingForHomeBot } from "../src/features/home/homeBot";

test("a connecting member cannot inherit an owner target and waits only for the chosen computer", () => {
  const pairing = { serverId: "desk", member: true } as const;
  const state = { ...useApp.getState(), pairing, parts: {} } as ReturnType<typeof useApp.getState>;
  const owner = { host: "desk", person: "owner", bot: "a" };
  assert.equal(startBotId(state, owner), null);
  const hosts = buildUnifiedHostsStatus([state.pairing!], "desk", [], new Map([["desk", {
    pairing: state.pairing!, synced: false, parts: {}, link: "connecting" as const,
  }]]));
  const unified = { ...state, unified: true, unifiedHosts: hosts };
  assert.equal(startBotId(unified, owner), null);
  const target = { ...owner, person: "me" };
  const facts = { saved: startBotId(unified, target), shown: [{ id: "b" }], unified: true, unifiedHosts: hosts, targetHost: target.host, elapsedMs: 0 };
  assert.equal(waitingForHomeBot(facts), true);
  assert.equal(waitingForHomeBot({ ...facts, elapsedMs: HOME_BOT_WAIT_MS }), false);
  assert.equal(waitingForHomeBot({ ...facts, targetHost: "other" }), false);
  assert.equal(waitingForHomeBot({ ...facts, unifiedHosts: hosts.map(h => ({ ...h, included: false })) }), false);
  const ready = { ...unified, unifiedHosts: hosts.map(h => ({ ...h, memberId: "me" })) };
  assert.equal(startBotId(ready, target), "a");
  assert.equal(startBotId(ready, owner), null);
});

function preferences(saved: string | null, locked = false) {
  const prefs = phoneModule("../src/state/prefs", {
    "@/state/keep": {
      readKept: async () => { if (locked) throw new Error("locked"); return saved; },
      keep: async (_key: string, json: string) => { saved = json; },
    },
  }) as typeof import("../src/state/prefs");
  return { ...prefs, restart: () => preferences(saved) };
}

test("the old default upgrades once and an explicit Projects pin survives every start mode and restart", async () => {
  const prefs = preferences(JSON.stringify({ bar: ["chats", "projects"], mainChat: "list" }));
  await prefs.loadPrefs();
  assert.deepEqual(barTabs(prefs.usePrefs.getState().bar), ["index", "chats", "inbox", "all"]);
  const barLayout = ["all", "chats", "inbox", "projects", "index"] as const;
  for (const mainChat of ["carousel", "list", "brief"] as const) {
    prefs.setPrefs({ bar: ["chats", "projects"], barLayout: [...barLayout] });
    prefs.setPrefs({ mainChat });
    await new Promise(resolve => setImmediate(resolve));
    const again = prefs.restart();
    await again.loadPrefs();
    const saved = again.usePrefs.getState();
    assert.deepEqual(barTabs(saved.bar, saved.barLayout), barLayout);
    assert.equal(saved.mainChat, mainChat);
  }
});

test("a legacy start preference skips the prompt, including explicitly saved Inbox", async () => {
  for (const mainChat of ["brief", "carousel", "list"]) {
    const prefs = preferences(JSON.stringify({ mainChat, bar: ["work"], allHidden: ["wiki"], homeBot: "a" }));
    await prefs.loadPrefs();
    assert.equal(prefs.usePrefs.getState().startPromptSeen, true);
    assert.equal(prefs.usePrefs.getState().mainChat, mainChat);
  }
  const locked = preferences(null, true);
  await locked.loadPrefs();
  assert.equal(locked.usePrefsReady.getState(), false);
});

test("new phones open Face, and browsing never overwrites the primary choice", async () => {
  const prefs = preferences(null);
  await prefs.loadPrefs();
  prefs.setPrefs({ haptics: false });
  await Promise.resolve();
  const again = prefs.restart();
  await again.loadPrefs();
  const saved = again.usePrefs.getState();
  assert.equal(saved.mainChat, "face");
  assert.equal(saved.startPromptSeen, true);
  // Chosen later, Chat still opens the primary bot's Main.
  const chat = { ...saved, mainChat: "carousel" as const };
  assert.equal(homeSelection(chat), "primary");
  browseHome("b", homeSelection(chat), again.setPrefs);
  assert.equal(useApp.getState().browsingHome, "b");
  assert.equal(again.usePrefs.getState().homeBot, null);
  useApp.setState({ browsingHome: undefined });
  const view = await picker(again);
  assert.equal(view.root.toJSON(), null);
  await view.unmount();
});

async function picker(prefs: ReturnType<typeof preferences>, settings = false) {
  const bots = [{ id: "a", name: "Pip" }, { id: "b", name: "Patch" }, { id: "hidden", name: "Hidden", hidden: true }];
  const viewer = { live: true, chat: true, main: true, createChat: true, viewChats: true, view: true, personId: "owner" };
  const component = phoneModule("../src/features/home/StartScreen", {
    "react-native": { StyleSheet: { absoluteFill: {} }, Modal: "Modal", ScrollView: "ScrollView", View: "View", useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }) },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) },
    "@react-native-menu/menu": { MenuView: "Menu" },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "@/features/all/placeIcons": { PLACE_ICONS: { chats: "ThreadsIcon", market: "MarketIcon", projects: "ProjectsIcon" } },
    "@/features/all/usePlaces": { usePlaces: () => ["market", "projects", "chats"] },
    "@/features/spaces/data": { useAppShortcuts: () => new Map() },
    "@/state/hooks": { useBots: () => bots, useBot: (id: string) => bots.find(b => b.id === id) },
    "@/state/prefs": prefs, "@/state/useAppActive": { useAppActive: () => true },
    "@/features/settings/changes": { changeAppearance: prefs.setPrefs },
    "@/data/botLook": { lookOf: () => ({ head: "orbit", palette: "original" }), colorOf: () => "#7ba6ff" },
    "./InboxCoast": { InboxCoast: "Coast" }, "./useWorkAccess": { useWorkAccess: () => () => viewer },
    "@/ui": { BotAvatar: "Face", Button: "Button", Glass: "Glass", Row: "Row", space: {}, T: "T", Tap: "Tap", tint: () => "highlight", useMotion: () => false, useTheme: () => ({ colors: {} }) },
  });
  const view = await mount(el(settings ? component.StartScreenSetting : component.StartPrompt));
  const tree = view.root.root;
  const tap = (label: string) => act(async () => {
    const button = tree.find(node => node.props.accessibilityLabel === label || node.props.title === label);
    button.props.onPress();
  });
  return { ...view, tree, tap };
}

test("the preview highlights the launch tab without rearranging a default or personal bar", async () => {
  useApp.setState({ synced: true, pairing: { serverId: "one" } as never });
  for (const custom of [false, true]) {
    const prefs = preferences(custom ? JSON.stringify({ bar: ["projects", "chats"], barLayout: ["all", "projects", "index", "chats"] }) : null);
    await prefs.loadPrefs();
    const view = await picker(prefs, true);
    await view.tap("Start screen");
    const expected = custom ? ["Ellipsis", "ProjectsIcon", "MessageCircle", "Inbox", "ThreadsIcon"] : ["MessageCircle", "ThreadsIcon", "Inbox", "Ellipsis"];
    for (const label of ["Inbox", "Chat", "Bots"]) {
      await view.tap(label);
      const icons = view.tree.findAll(node => node.props.size === 18 && expected.includes(String(node.type)));
      assert.deepEqual(icons.map(node => node.type), expected);
      assert.deepEqual(icons.filter(node => node.parent?.props.style.backgroundColor === "highlight").map(node => node.type), [label === "Inbox" ? "Inbox" : "MessageCircle"]);
    }
    await view.tap("Dismiss start screen");
    assert.equal(view.tree.findAllByType("Modal").length, 0);
    await view.unmount();
  }
});

test("a real presentation counts once even if interrupted; preview and dismissal leave the existing bar alone", async () => {
  useApp.setState({ synced: false, pairing: { serverId: "one" } as never });
  const prefs = preferences(JSON.stringify({ mainChat: "brief", startPromptSeen: false, bar: ["market"], allHidden: ["wiki"] }));
  await prefs.loadPrefs();
  const view = await picker(prefs);
  assert.equal(view.tree.findAllByType("Modal").length, 0);
  await act(async () => useApp.setState({ synced: true }));
  const modal = view.tree.findByType("Modal");
  await act(async () => modal.props.onShow());
  await view.tap("Chat");
  assert.deepEqual(view.tree.findByType("Menu").props.actions.map(a => a.title), ["Primary bot", "Last used", "Pip", "Patch"]);
  const restart = prefs.restart();
  await restart.loadPrefs();
  const next = await picker(restart);
  assert.equal(next.root.toJSON(), null);
  await next.unmount();
  await view.tap("Keep current setting");
  assert.equal(view.root.toJSON(), null);
  await view.unmount();
  const saved = restart.usePrefs.getState();
  assert.equal(saved.mainChat, "brief");
  assert.deepEqual(saved.bar, ["market"]);
  assert.deepEqual(saved.allHidden, ["wiki"]);
});

test("a chosen Main survives browsing, restart and a primary computer change; Settings can switch back", async () => {
  useApp.setState({ synced: true, pairing: { serverId: "one" } as never });
  const prefs = preferences(null);
  await prefs.loadPrefs();
  const view = await picker(prefs, true);
  await view.tap("Start screen");
  await view.tap("Chat");
  const menu = view.tree.findByType("Menu").props;
  await act(async () => menu.onPressAction({ nativeEvent: { event: menu.actions[3].id } }));
  assert.equal(prefs.usePrefs.getState().startBot, null);
  await view.tap("Save changes");
  await view.unmount();
  browseHome("a", prefs.usePrefs.getState().startBot, prefs.setPrefs);
  assert.equal(useApp.getState().browsingHome, "a");
  const again = prefs.restart();
  await again.loadPrefs();
  const saved = again.usePrefs.getState();
  assert.equal(saved.mainChat, "carousel");
  assert.deepEqual(saved.startBot, { host: "one", person: "owner", bot: "b" });
  assert.equal(startBotId(useApp.getState(), saved.startBot), "b");
  const switched = { ...useApp.getState(), pairing: { serverId: "two" }, unified: true, unifiedHosts: [{ id: "one", included: true }] } as ReturnType<typeof useApp.getState>;
  const id = startBotId(switched, saved.startBot);
  assert.equal(id, "rh~one~b");
  assert.equal(startBotId({ ...switched, unified: false }, saved.startBot), null);
  assert.equal(homeChatIdOf({ bots: [{ id }], chats: [{ id: "other", botId: id, main: true }, { id: "mine", botId: id, main: true, createdBy: "me" }] } as never, id, "me"), "mine");
  const settings = await picker(again, true);
  await settings.tap("Start screen");
  await settings.tap("Inbox");
  await settings.tap("Save changes");
  assert.equal(again.usePrefs.getState().mainChat, "brief");
  assert.equal(again.usePrefs.getState().startPromptSeen, true);
  await settings.unmount();
});
