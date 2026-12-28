// The bot /main shows and the page around its Main chat. Native views are stand-ins.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { create } from "zustand";
import { homeBots, homeChat, pickHomeBot } from "../src/features/home/homeBot";
import * as activity from "../src/state/sessionActivity";
import { useApp } from "../src/state/store";
import { mount, phoneModule } from "./render-phone";

const START = { carouselOrders: {} as Record<string, string[]>, homeBot: null as string | null, backdrop: "clean" };
const usePrefs = create(() => ({ ...START }));
const prefs = { usePrefs, setPrefs: (patch: object) => usePrefs.setState(patch) };
const hooks = phoneModule("../src/state/hooks", { "@/ui/useOnShow": {}, "./useAppActive": {}, "./link": {}, "./sessionActivity": activity });
const insets = { top: 0, bottom: 0, right: 0, left: 0 };
const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24 };
const ui = {
  useBackLayer() {},
  useTheme: () => ({ colors: {}, dark: false, type: { headline: { fontSize: 16, lineHeight: 22 }, footnote: { fontSize: 13, lineHeight: 18 }, label: { lineHeight: 16 } } }), useShape: () => ({ ...insets, viewport: { width: 390, height: 800, insets } }), space, radius: { lg: 20 }, tint: () => "", badgeColors: () => ({}), brand: {}, haptic: { tap() {}, select() {} },
  BackdropLayer: "Backdrop", BotAvatar: "Avatar", Dot: "Dot", EmptyState: "Empty", Glass: "Glass", HoldMenu: "Menu", IconButton: "IconButton", IconTile: "IconTile",
  Label: "Label", LinkBanner: "Banner", Loading: "Loading", T: "T", Tap: "Tap",
};
const native = { View: "View" };

test("Home offers the primary bot first and keeps the bot a person chose", () => {
  const bots = [{ id: "a", hidden: true }, { id: "b" }, { id: "c" }, { id: "d", pinned: true }];
  assert.deepEqual(homeBots(bots).map((bot) => bot.id), ["b", "d", "c"], "a hidden primary hands over to the next bot; pinned bots follow");
  assert.equal(pickHomeBot(homeBots(bots), null)?.id, "b");
  assert.equal(pickHomeBot(homeBots(bots), "c")?.id, "c");
  assert.equal(pickHomeBot(homeBots(bots), "a")?.id, "b", "a bot that is hidden now");
  assert.equal(pickHomeBot(homeBots([]), "a"), undefined);
  const chats = [{ id: "main", botId: "b", main: true, time: 1, count: 0 }, { id: "new", botId: "b", time: 9, count: 3 }, { id: "old", botId: "b", time: 2, count: 1, archived: true }];
  assert.deepEqual(homeChat(chats as never, "b", true), { id: "main" });
  assert.deepEqual(homeChat(chats as never, "b", false), { id: "new" }, "a computer without Main chats: the latest one");
  assert.deepEqual(homeChat(chats as never, "c", true), { make: "main" });
  assert.deepEqual(homeChat(chats as never, "c", false), { make: "ask" }, "an ordinary chat is made on a tap, never by itself");
  assert.deepEqual(homeChat(chats as never, "b", true, "member-1"), { make: "main" }, "Main chat is each person's own");
});

function carousel() {
  return phoneModule("../src/features/home/useCarousel", {
    "@/state/prefs": prefs, "@/state/useLaunchTiming": { useHomeBotWait: () => false },
  });
}

test("a bot that is gone hands over to the first accessible one, in synced carousel order", async t => {
  const { useCarousel } = carousel();
  const bots = [{ id: "a", hostId: "desk" }, { id: "rh~other~b", hostId: "other" }, { id: "restricted" }];
  const access = (id: string) => ({ chat: true, view: true, viewChats: true, createChat: id !== "restricted" });
  function Shortcut() {
    const result = useCarousel(bots, access);
    const home = useCarousel([
      bots[1], bots[2], { id: "hidden", hidden: true },
      bots[0], { id: "pinned", pinned: true },
    ], access, true);
    const waiting = useCarousel(bots.slice(1), access, true);
    return el("Shortcut", { id: result.bot.id, first: result.shown[0].id, home: home.bot?.id, waiting: waiting.bot?.id });
  }
  const before = useApp.getState();
  usePrefs.setState({ ...START, homeBot: "gone" });
  useApp.setState({ unified: true, parts: { settings: { carouselOrder: ["restricted", "other::b", "desk::a"] } } } as never);
  const screen = await mount(el(Shortcut));
  t.after(async () => { await screen.unmount(); useApp.setState(before); });
  assert.equal(screen.root.root.findByType("Shortcut").props.id, "rh~other~b");
  assert.equal(screen.root.root.findByType("Shortcut").props.home, "a", "raw primary host order wins over secondary, restricted, hidden and promoted pinned bots");
  assert.equal(screen.root.root.findByType("Shortcut").props.waiting, undefined, "no auto-creation on a faster secondary");
  await act(async () => usePrefs.setState({ homeBot: "a" }));
  assert.equal(screen.root.root.findByType("Shortcut").props.id, "a");
});

test("the Main chat page follows the bot on show, and Home stands in while there is no bot", async (t) => {
  const asked: string[] = [];
  const useIdentity = create(() => true);
  let focused = true;
  let live = true;
  const BotHome = phoneModule("../src/features/home/BotHome", {
    "@/features/face/FaceChatHeader": { FaceChatHeader: "FaceHeader", FaceChatPage: "FacePage" },
    "./useWorkAccess": { useWorkAccess: () => (id: string) => ({ chat: true, view: true, viewChats: true, createChat: id !== "restricted", main: true, live }) },
    "react-native": native, "./useCarousel": carousel(), "expo-router": { useIsFocused: () => focused },
    "@/features/chat/ChatScreen": { ChatPane: "ChatPane" }, "@/features/chat/navigate": { openChat() {} },
    "@/state/hooks": hooks, "@/ui": ui,
    "@/state/chatPrefs": { useChatPrefs: () => useIdentity() },
    "@/state/link": { api: { mainChat: async (id: string) => {
      asked.push(id);
      if (id === "fails") throw new Error("Unavailable");
    } }, attempt: (call: Promise<unknown>) => call },
    "./BotSidebar": { BotSidebar: ({ children }: { children: Function }) => children(false, false) },
    "./Home": { __esModule: true, default: "HomeBoard" },
  }).default;
  usePrefs.setState({ ...START });
  const meta = { capabilities: ["main-chat-v1"] };
  useApp.setState({ synced: true, link: "online", parts: { meta, bots: [] } } as never);
  const screen = await mount(el(BotHome));
  t.after(screen.unmount);
  const has = (type: string) => screen.root.root.findAllByType(type).length;
  assert.equal(has("HomeBoard"), 1, "no bots yet: the list, with its first steps");
  assert.equal(screen.root.root.findByType("HomeBoard").props.back, true);
  const bots = [{ id: "a", name: "Pip", role: "Chief of staff" }, { id: "b", name: "Patch", role: "" }];
  await act(async () => useApp.setState({ parts: { meta, bots, chats: [{ id: "main-a", botId: "a", main: true, time: 1, count: 0 }] } } as never));
  assert.equal(screen.root.root.findByType("ChatPane").props.id, "main-a");
  assert.equal(screen.root.root.findByType("ChatPane").props.home, true);
  assert.deepEqual(asked, [], "a Main chat that is there is not asked for");

  // A sideways swipe in the chat puts another bot on show (ChatScreen's BotTurn).
  await act(async () => usePrefs.setState({ homeBot: "b" }));
  assert.equal(has("ChatPane"), 0, "Patch has no Main chat yet");
  assert.equal(screen.root.root.findByType("FacePage").findByType("FaceHeader").props.bot.name, "Patch", "the same header while its chat is made");
  assert.deepEqual(screen.root.root.findByType("FaceHeader").props.identity, { showNameAndRole: true, compact: false });
  await act(async () => useIdentity.setState(false));
  assert.equal(screen.root.root.findByType("FaceHeader").props.identity.showNameAndRole, false);
  assert.equal(has("Loading"), 1);
  assert.deepEqual(asked, ["b"], "so the computer is asked for it, once");
  await act(async () => useApp.setState({ parts: { meta, bots, chats: [{ id: "main-b", botId: "b", main: true, time: 2, count: 0 }] } } as never));
  assert.equal(screen.root.root.findByType("ChatPane").props.id, "main-b");
  assert.deepEqual(asked, ["b"]);

  await act(async () => useApp.setState({ parts: { meta: { capabilities: [] }, bots, chats: [] } } as never));
  assert.equal(screen.root.root.findByType("Empty").props.action, "Start a chat", "without Main chats, a first chat waits for a tap");

  // Going Home always shows the current primary. A saved choice belongs to /main only.
  focused = false;
  await act(async () => {
    screen.root.update(el(BotHome, { landing: true }));
    useApp.setState({ parts: { meta, bots, chats: [] } } as never);
  });
  assert.deepEqual(asked, ["b"], "never create behind a deep link");
  live = false;
  focused = true;
  await act(async () => screen.root.update(el(BotHome, { landing: true })));
  assert.deepEqual(asked, ["b"], "never write from cache");
  live = true;
  await act(async () => screen.root.update(el(BotHome, { landing: true })));
  assert.deepEqual(asked, ["b", "a"]);
  const chats = bots.map(({ id }) => ({ id: "main-" + id, botId: id, main: true, time: 2, count: 0 }));
  await act(async () => useApp.setState({ parts: { meta, bots, chats } } as never));
  assert.equal(screen.root.root.findByType("ChatPane").props.id, "main-a");
  assert.equal(usePrefs.getState().homeBot, "b", "the explicit selection is preserved");
  await act(async () => useApp.setState({ parts: { meta, bots: [...bots].reverse(), chats } } as never));
  assert.equal(screen.root.root.findByType("ChatPane").props.id, "main-b", "follows primary after sync");

  const secondary = { id: "rh~other~c", name: "Secondary" };
  await act(async () => useApp.setState({ unified: true, parts: { meta, bots: [secondary], chats: [] } } as never));
  assert.equal(screen.root.root.findByType("HomeBoard").props.back, false, "stay at Home if no bot belongs to the primary host");
  assert.deepEqual(asked, ["b", "a"], "never create on a secondary as a side effect");
  await act(async () => useApp.setState({ parts: { meta, bots: [secondary, ...bots, { id: "pinned", pinned: true }], chats } } as never));
  assert.equal(screen.root.root.findByType("ChatPane").props.id, "main-a", "a secondary that synced first cannot promote a pin");
  await act(async () => useApp.setState({ unified: false, parts: { meta, bots: [{ id: "fails", name: "Pip" }], chats: [] } } as never));
  assert.equal(screen.root.root.findByType("Empty").props.action, "Try again");
  assert.equal(screen.root.root.findByType("FaceHeader").props.identity.showNameAndRole, false, "the error state honors the same setting");
  await act(async () => screen.root.root.findByType("Empty").props.onAction());
  assert.deepEqual(asked.slice(-2), ["fails", "fails"], "a failed retry remains actionable");
  assert.equal(screen.root.root.findByType("Empty").props.action, "Try again");
});

test("unified sync never remembers a secondary as the primary or asks to replace it", async t => {
  const before = useApp.getState();
  const scope = JSON.stringify(["unified", "desk", "owner"]);
  const useSaved = create(() => ({ primaries: { [scope]: { id: "rh~old~gone", name: "Other desk" } } }));
  const { usePrimary, useKeepPrimary } = phoneModule("../src/features/bots/primary", {
    "@/state/hooks": hooks, "@/state/prefs": { usePrefs: useSaved, usePrefsReady: () => true, setPrefs: useSaved.setState },
  });
  function Tracker() {
    useKeepPrimary();
    return el("Tracker", { status: usePrimary().status.kind });
  }
  const secondary = { id: "rh~other~first", name: "Other" };
  useApp.setState({ unified: true, synced: true, pairing: { serverId: "desk" },
    unifiedHosts: [{ id: "desk", state: "online" }], parts: { bots: [secondary] } } as never);
  const screen = await mount(el(Tracker));
  t.after(async () => { await screen.unmount(); useApp.setState(before); });
  const status = () => screen.root.root.findByType("Tracker").props.status;
  assert.equal(status(), "none", "the old scoped record does not trigger recovery");
  assert.equal(useSaved.getState().primaries[scope]?.id, "rh~old~gone", "leave the saved record alone while syncing");
  const first = { id: "a", name: "Primary", hostId: "desk" };
  const pinned = { id: "b", name: "Pinned", pinned: true };
  await act(async () => useApp.setState({ parts: { bots: [secondary, first, pinned] } } as never));
  assert.equal(status(), "ok");
  assert.equal(useSaved.getState().primaries[scope]?.id, "a");
  await act(async () => useApp.setState({ parts: { bots: [secondary, pinned] } } as never));
  assert.equal(status(), "missing", "a real disappearance still needs a decision");
  assert.equal(useSaved.getState().primaries[scope]?.id, "a");
});
