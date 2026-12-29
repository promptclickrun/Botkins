// Exercise the real navigation handlers and drawer lifecycle with native controls as stand-ins.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, useState } from "react";
import { create } from "zustand";
import { useBotSidebar } from "../src/features/home/BotSidebarContext";
import { shapeOf } from "../src/ui/shape";
import { mount, phoneModule } from "./render-phone";

type Props = Record<string, any>;
const windowOf = (width: number, height: number) => {
  const insets = { top: 20, bottom: 21, left: 0, right: 0 };
  return { width, height, insets, shape: shapeOf({ width, height, insets }) };
};

test("Home keeps the chat mounted across swipes, docking and work, with live shortcuts and selection", async t => {
  let box = windowOf(390, 844);
  let edge: Props = {};
  let back: (() => void) | undefined;
  const useAllowed = create(() => true);
  const useStatus = create(() => "ok");
  const useBotsHome = create(() => false);
  const useChatPrefs = create(() => ({ showRecentThreads: false }));
  const chats = [
    { id: "weekly", title: "Weekly priorities", botId: "a", time: Date.now() },
    { id: "research", title: "Benchmarks", botId: "c", time: Date.now() },
    { id: "topic", title: "Launch", botId: "a", time: Date.now(), topicChannel: {} },
  ];
  const channelRows = [{ id: "topic", title: "Launch", chatId: "topic", botIds: ["a", "c", "d"], leadId: "c" }, { id: "private", title: "Other computer" }];
  const access = (id: string) => id === "private" ? undefined : { view: true, live: true, chat: true, viewChats: true, projects: true };
  const attentionFor = (id: string) => id === "b" ? [{ group: "decision" }] : [];
  const hooks = { useBots: () => [...bots, { id: "d", name: "Sam" }], useChats: () => chats, useCan: () => useAllowed(), useHostCapability: () => true,
    usePart: (key: string) => key === "mcp" ? [{ id: "github", enabled: true }, { id: "slack", enabled: false }] : undefined };
  const actions: unknown[] = [];
  const router = { push: (path: string) => actions.push(path), dismissTo: (path: string) => actions.push(path) };
  const native = {
    View: "View", Pressable: "Pressable", I18nManager: { isRTL: false }, Keyboard: { dismiss() {} }, StyleSheet: { absoluteFill: {} },
    SectionList: ({ sections, renderItem, renderSectionHeader }: Props) => sections.map((section: Props) =>
      el("Section", { key: section.title, title: section.title }, renderSectionHeader({ section }), ...section.data.map((item: Props) => renderItem({ item })))),
  };
  const common = {
    "expo-router": { router, useIsFocused: () => true },
    "react-native": native,
    "@/ui": {
      useOnShow: (enabled: boolean) => enabled, T: "T", Tap: "Tap", IconButton: "Icon", BotAvatar: "Avatar", Glass: "Glass", radius: {}, space: {}, tint() {},
      useTheme: () => ({ colors: {} }), useEdgePaneRegistration: (config: Props) => { edge = config; },
      useBackLayer: (_: string, close: () => void, on: boolean) => { back = on ? close : undefined; },
    },
  };
  const sectionHooks = phoneModule("../src/features/home/useSidebarSections", {
    ...common, "@/state/hooks": hooks, "@/state/chatPrefs": { useChatPrefs },
    "@/state/useAppActive": { useAppActive: (enabled: boolean) => enabled },
    "@/features/face/useFaceAttention": { useFaceAttention: () => ({ attentionFor }) },
    "@/features/channels/data": { useChannels: (enabled: boolean) => enabled ? channelRows : [] },
  });
  const list = phoneModule("../src/features/home/BotSidebarList", {
    ...common, "@react-native-menu/menu": { MenuView: "Menu" }, "lucide-react-native": { ChevronDown: "Down", ChevronRight: "Right", Star: "Star", Plus: "Plus", ListFilter: "Filter", Ellipsis: "More", LayoutGrid: "Grid" },
    "@/features/all/open": { openSearch: () => router.push("/search") }, "@/features/chat/PersonBadge": { PersonBadge: "Account" },
    "@/features/face/FaceMenu": { useFacePlaces: () => [{ place: "Bots", open: () => router.push("/bots") }, { place: "Channels", open: () => router.push("/channels") }] },
    "@/features/face/tokens": { FACE_TOUCH: 44 }, "@/features/market/art": { BrandIcon: "Brand" },
    "./useSidebarSections": sectionHooks,
    "@/features/channels/ChannelsPage": { ChannelRow: "Channel" },
    "@/features/chat/useTopicChannelAccess": { useTopicChannelAccess: () => ({ canEdit: () => false }), useCanCreateTopicChannel: () => true },
    "./SidebarThread": { SidebarThread: "Thread" },
    "./useSidebarBotActions": { useSidebarBotActions: () => ({ listHome: useBotsHome(), menu: [{ id: "order", title: "Edit order" }], wrap: (_: object, button: unknown) => button }) },
    "@/features/settings/useProfilePerson": { useProfilePerson: () => ({ name: "My account" }) },
    "@/state/hooks": hooks,
    "./useWorkAccess": { useWorkViewers: () => ({ access, botHosts: useAllowed() ? [{}] : [] }) },
  });
  const { BotSidebar } = phoneModule("../src/features/home/BotSidebar", {
    ...common, "./BotSidebarList": list, "@/features/face/tokens": { FACE_TOUCH: 44 },
    "react-native-gesture-handler": { GestureDetector: "Gesture", usePanGesture: (gesture: Props) => gesture },
    "react-native-reanimated": {
      __esModule: true, default: { View: "Animated" }, useReducedMotion: () => false,
      useSharedValue: (value: number) => useState(() => ({ value }))[0], useAnimatedStyle: (style: () => object) => style(),
      withTiming: (target: number, _: object, done: (ok: boolean) => void) => { done?.(true); return target; },
    },
    "react-native-worklets": { scheduleOnRN: (run: () => void) => run() },
    "@/features/bots/primary": { usePrimary: () => ({ status: { kind: useStatus() } }) },
    "@/features/face/layout/useFaceWindow": { useFaceWindow: () => box },
    "@/state/prefs": { usePrefs: (pick: (p: object) => unknown) => pick({ homeScreen: "primary" }), setPrefs: (p: object) => actions.push(p) },
  });
  const bots = [{ id: "b", name: "Howard", role: "Shopping", pinned: true }, { id: "a", name: "Morty", role: "Chief of Staff" }, { id: "c", name: "Pip" }];
  let mounts = 0;
  function Chat(props: Props) {
    useState(() => ++mounts);
    return el("Chat", { ...props, ...useBotSidebar() });
  }
  const show = (current = "a") => el(BotSidebar, { bots, current, primary: "a", landing: current === "a",
    children: (beside: boolean, covered: boolean, onWork: Function) => el(Chat, { beside, covered, onWork }) });
  const screen = await mount(show());
  t.after(screen.unmount);
  const root = screen.root.root;
  const all = (kind: string) => root.findAllByType(kind as never).map(item => item.props);
  const chat = () => all("Chat")[0];
  const button = (label: string) => [...all("Tap"), ...all("Icon")].find(view => (view.accessibilityLabel ?? view.label) === label);
  const choose = (title: string, event: string) => all("Menu").find(menu => menu.title === title).onPressAction({ nativeEvent: { event } });
  assert.equal(chat().shown, false);
  await act(async () => edge.leading.drag.begin());
  assert.equal(chat().covered, true);
  await act(async () => edge.leading.drag.end(false));
  assert.equal(chat().covered, false);
  await act(async () => chat().toggle());
  assert.equal(all("Brand").length, 1, "only connected apps");
  assert.equal(all("Star").length, 0);
  assert.ok(button("Morty · Chief of Staff, primary bot").accessibilityState.selected);
  assert.deepEqual(all("Avatar").map(view => view.bot.id), ["a", "b", "c"]);
  const threadIds = () => all("Thread").map(row => row.chat.id);
  const press = async (label: string) => act(async () => button(label).onPress());
  assert.deepEqual(threadIds(), [], "default keeps the drawer compact");
  assert.deepEqual(all("Channel").map(row => row.id), ["topic"], "other computers need their own viewer");
  assert.deepEqual(all("Channel")[0].members.map((bot: Props) => bot.id), ["c", "a", "d"], "the stack includes visible participants outside the chat roster");
  assert.ok(!button("Recent threads for Morty"));
  await act(async () => useChatPrefs.setState({ showRecentThreads: true }));
  assert.deepEqual(threadIds(), ["weekly", "research"]);
  assert.deepEqual(all("Section").map(section => section.title), ["Pinned", "Bots", "Channels"]);
  await press("Recent threads for Morty");
  assert.deepEqual(threadIds(), ["research"]);
  await press("Bots");
  assert.deepEqual(threadIds(), []);
  assert.deepEqual(all("Avatar").map(view => view.bot.id), ["a", "b"]);
  assert.equal(button("Bots").accessibilityState.expanded, false);
  assert.equal(all("Channel").length, 1);
  assert.deepEqual(all("Channel")[0].members.map((bot: Props) => bot.id), ["c", "a", "d"]);
  await press("Channels");
  assert.equal(all("Channel").length, 0);
  await act(async () => back?.());
  await act(async () => chat().toggle());
  assert.equal(button("Bots").accessibilityState.expanded, false, "dismissing preserves folds");
  assert.equal(button("Recent threads for Morty").accessibilityState.expanded, false);
  await press("Channels");
  await press("Bots");
  await press("Recent threads for Morty");
  await act(async () => choose("Filter bots", "Pinned"));
  assert.deepEqual(threadIds(), ["weekly"]);
  assert.equal(all("Channel").length, 0);
  await act(async () => choose("Filter bots", "Needs you"));
  assert.deepEqual(all("Avatar").map(view => view.bot.id), ["b"]);
  await act(async () => back?.());
  assert.equal(chat().covered, false);
  await act(async () => chat().toggle());
  await act(async () => button("Howard · Shopping").onPress());
  assert.deepEqual(actions, [{ homeBot: "b" }, "/main"]);
  assert.equal(chat().covered, false);

  box = windowOf(1024, 768);
  await act(async () => screen.root.update(show("b")));
  assert.equal(chat().beside, true);
  await act(async () => chat().onWork("main-b"));
  assert.equal(chat().beside, false);
  await act(async () => chat().onWork(null));
  assert.equal(chat().beside, true);
  for (const label of ["Search", "Create a bot", "My account, Settings", "Connected apps"]) await act(async () => button(label).onPress());
  await act(async () => choose("Botkins", "Channels"));
  await act(async () => button("Morty · Chief of Staff, primary bot").onPress());
  assert.deepEqual(actions.slice(2), ["/search", "/bot/new", "/settings", "/market/apps", "/channels", "/face"]);
  await act(async () => useStatus.setState("missing"));
  await act(async () => button("Morty · Chief of Staff, primary bot").onPress());
  assert.deepEqual(actions.at(-1), { homeBot: "a" }, "an explicit tap on the next bot never redirects into the recovery list");
  const places = () => all("Menu").find(menu => menu.title === "Botkins").actions.map((item: Props) => item.title);
  assert.deepEqual(places(), ["Home", "Bots", "Channels"]);
  await act(async () => useBotsHome.setState(true));
  assert.deepEqual(places(), ["Bots", "Channels"], "no second way to open the same screen");
  await act(async () => choose("Botkins", "Bots"));
  assert.equal(actions.at(-1), "/face");
  await act(async () => useAllowed.setState(false));
  await act(async () => screen.root.update(show()));
  assert.ok(!button("Connected apps"));
  assert.ok(!button("Create a bot"));
  await act(async () => button("Hide sidebar").onPress());
  assert.equal(chat().shown, false);
  assert.equal(mounts, 1);
});
