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
    return el("Shortcut", { id: result.bot.id, first: result.shown[0].id });
  }
  const before = useApp.getState();
  usePrefs.setState({ ...START, homeBot: "gone" });
  useApp.setState({ unified: true, parts: { settings: { carouselOrder: ["restricted", "other::b", "desk::a"] } } } as never);
  const screen = await mount(el(Shortcut));
  t.after(async () => { await screen.unmount(); useApp.setState(before); });
  assert.equal(screen.root.root.findByType("Shortcut").props.id, "rh~other~b");
  await act(async () => usePrefs.setState({ homeBot: "a" }));
  assert.equal(screen.root.root.findByType("Shortcut").props.id, "a");
});

test("the Main chat page follows the bot on show, and Home stands in while there is no bot", async (t) => {
  const asked: string[] = [];
  const BotHome = phoneModule("../src/features/home/BotHome", {
    "@/features/face/FaceChatHeader": { FaceChatHeader: "FaceHeader", FaceChatPage: "FacePage" },
    "./useWorkAccess": { useWorkAccess: () => (id: string) => ({ chat: true, view: true, viewChats: true, createChat: id !== "restricted", main: true, live: true }) },
    "react-native": native, "./useCarousel": carousel(), "expo-router": { useIsFocused: () => true },
    "@/features/chat/ChatScreen": { ChatPane: "ChatPane" }, "@/features/chat/navigate": { openChat() {} },
    "@/state/hooks": hooks, "@/ui": ui,
    "@/state/link": { api: { mainChat: async (id: string) => void asked.push(id) }, attempt: (call: Promise<unknown>) => call },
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
  assert.equal(has("Loading"), 1);
  assert.deepEqual(asked, ["b"], "so the computer is asked for it, once");
  await act(async () => useApp.setState({ parts: { meta, bots, chats: [{ id: "main-b", botId: "b", main: true, time: 2, count: 0 }] } } as never));
  assert.equal(screen.root.root.findByType("ChatPane").props.id, "main-b");
  assert.deepEqual(asked, ["b"]);

  await act(async () => useApp.setState({ parts: { meta: { capabilities: [] }, bots, chats: [] } } as never));
  assert.equal(screen.root.root.findByType("Empty").props.action, "Start a chat", "without Main chats, a first chat waits for a tap");
});
