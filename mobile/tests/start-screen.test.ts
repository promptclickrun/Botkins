import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";
import { useApp } from "../src/state/store";
import { browseHome, startBotId } from "../src/state/homeTarget";
import { homeChatIdOf } from "../src/state/bootCacheLogic";

function preferences(saved: string | null, locked = false) {
  const prefs = phoneModule("../src/state/prefs", {
    "@/state/keep": {
      readKept: async () => { if (locked) throw new Error("locked"); return saved; },
      keep: async (_key: string, json: string) => { saved = json; },
    },
  }) as typeof import("../src/state/prefs");
  return { ...prefs, restart: () => preferences(saved) };
}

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

test("unrelated writes don't turn a new phone's implicit Inbox into a chosen start screen", async () => {
  const prefs = preferences(null);
  await prefs.loadPrefs();
  prefs.setPrefs({ haptics: false });
  await Promise.resolve();
  const again = prefs.restart();
  await again.loadPrefs();
  assert.equal(again.usePrefs.getState().mainChat, "brief");
  assert.equal(again.usePrefs.getState().startPromptSeen, false);
});

async function picker(prefs: ReturnType<typeof preferences>, settings = false) {
  const bots = [{ id: "a", name: "Pip" }, { id: "b", name: "Patch" }, { id: "hidden", name: "Hidden", hidden: true }];
  const viewer = { live: true, chat: true, main: true, createChat: true, viewChats: true, view: true, personId: "owner" };
  const component = phoneModule("../src/features/home/StartScreen", {
    "react-native": { Modal: "Modal", ScrollView: "ScrollView", View: "View", useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }) },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) },
    "@react-native-menu/menu": { MenuView: "Menu" },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "@/state/hooks": { useBots: () => bots, useBot: (id: string) => bots.find(b => b.id === id) },
    "@/state/prefs": prefs, "@/state/useAppActive": { useAppActive: () => true },
    "@/features/settings/changes": { changeAppearance: prefs.setPrefs },
    "./InboxCoast": { InboxCoast: "Coast" }, "./useWorkAccess": { useWorkAccess: () => () => viewer },
    "@/ui": { BotAvatar: "Face", Button: "Button", Glass: "Glass", Row: "Row", space: {}, T: "T", Tap: "Tap", tint: () => "", useMotion: () => false, useTheme: () => ({ colors: {} }) },
  });
  const view = await mount(el(settings ? component.StartScreenSetting : component.StartPrompt));
  const tree = view.root.root;
  const tap = (label: string) => act(async () => {
    const button = tree.find(node => node.props.accessibilityLabel === label || node.props.title === label);
    button.props.onPress();
  });
  return { ...view, tree, tap };
}

test("a real presentation counts once even if interrupted; preview and dismissal leave the existing bar alone", async () => {
  useApp.setState({ synced: false, pairing: { serverId: "one" } as never });
  const prefs = preferences(JSON.stringify({ bar: ["market"], allHidden: ["wiki"] }));
  await prefs.loadPrefs();
  const view = await picker(prefs);
  assert.equal(view.tree.findAllByType("Modal").length, 0);
  await act(async () => useApp.setState({ synced: true }));
  const modal = view.tree.findByType("Modal");
  await act(async () => modal.props.onShow());
  await view.tap("Chat");
  assert.deepEqual(view.tree.findByType("Menu").props.actions.map(a => a.title), ["Last used", "Pip", "Patch"]);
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
  const view = await picker(prefs);
  await act(async () => view.tree.findByType("Modal").props.onShow());
  await view.tap("Chat");
  const menu = view.tree.findByType("Menu").props;
  await act(async () => menu.onPressAction({ nativeEvent: { event: menu.actions[2].id } }));
  assert.equal(prefs.usePrefs.getState().startBot, null);
  await view.tap("Set as default");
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
