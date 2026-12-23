// Updates kept out of the conversation: which rows the chat leaves out (feedTimeline.ts) and the
// panel the pill opens (Updates.tsx), which marks them seen for this phone and the computer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, type ReactNode } from "react";
import { create } from "zustand";
import { withoutUpdates } from "../src/features/chat/feedTimeline";
import type { Item } from "../src/features/chat/turn";
import type { Message } from "../src/link/types";
import { mount, phoneModule } from "./render-phone";

const own = { role: "user", text: "Ship it", time: 10 } as Message;
const reply = { role: "assistant", text: "On it.", time: 11, runId: "r" } as Message;
const fromBot = { role: "user", text: "Tests passed.\nAll of them.", time: 20, from: { kind: "bot", botId: "alfie", name: "Alfie" } } as Message;
const routine = { role: "assistant", text: "Three meetings.", time: 30, fromRoutine: { id: "1", name: "Morning brief" } } as Message;
const offer = { role: "assistant", text: "Renew it?", time: 40, proactiveRunId: "p", alert: { runId: "p", offer: "Renew" } } as unknown as Message;
const row = (message: Message, index: number, more: object = {}) => ({ kind: "message", key: "m" + index, message, index, end: false, latest: false, ...more }) as Item;

test("the chat leaves out updates, never the one a link goes to, one that needs you or what opened it", () => {
  const rows = [row(own, 0), row(reply, 1), row(fromBot, 2), row(routine, 3), row(offer, 4)];
  const kept = (items: readonly Item[]) => items.map((item) => (item.kind === "message" ? item.index : item.key));
  assert.deepEqual(kept(withoutUpdates(rows, undefined)), [0, 1, 4]);
  assert.deepEqual(kept(withoutUpdates(rows, 3)), [0, 1, 3, 4], "a search result or a link");
  assert.deepEqual(kept(withoutUpdates([row(fromBot, 0)], undefined)), [0], "what opened the chat");
  assert.deepEqual(kept(withoutUpdates([row(routine, 3, { end: true, run: { connects: [{ id: "c" }] } })], undefined)), [3], "its turn's card is under it");
  const none = [row(own, 0), row(reply, 1)];
  assert.equal(withoutUpdates(none, undefined), none, "the same list when nothing is left out");
});

const keyboard = { up: false };
function load() {
  const useApp = create(() => ({ chats: { c: { messages: [own, reply, fromBot, routine, offer], from: 0 } }, chat: { id: "c", botId: "glory", main: true } as { updatesSeenAt?: number; id: string; botId: string; main: boolean } }));
  const saved: unknown[] = [];
  const BOTS = [{ id: "glory", name: "Glory" }, { id: "alfie", name: "Alfie" }];
  const module = phoneModule("../src/features/chat/Updates", {
    "react-native": { View: "View", ScrollView: "ScrollView", StyleSheet: { absoluteFill: {} }, I18nManager: { isRTL: false }, useWindowDimensions: () => ({ width: 390, height: 844 }) },
    "react-native-keyboard-controller": { useKeyboardState: (pick: (state: object) => unknown) => pick({ isVisible: keyboard.up, height: 300 }) },
    "@/features/face/useFaceAttention": { useMainWaiting: () => ({ needs: 0, news: 0, tasks: [] }) },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 40, bottom: 20, left: 0, right: 0 }) },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "@/state/store": { useApp },
    "@/state/hooks": { useCapability: () => true, useChat: () => useApp((state) => state.chat), useBots: () => BOTS },
    "@/state/link": { api: { setChatFlags: (id: string, flags: unknown) => { saved.push([id, flags]); } } },
    "@/state/time": { ago: () => "1m" },
    "@/ui": { BotAvatar: "Avatar", Glass: "Glass", IconButton: "IconButton", IconTile: "IconTile", space: { xs: 4, sm: 8, md: 12, lg: 16 }, T: "T", Tap: "Tap", tint: (color: string) => color, useTheme: () => ({ colors: {} }) },
  });
  return { ...module, useApp, saved };
}

test("the panel lists unseen updates newest first, marks them seen once shown, and takes one that arrives", async t => {
  const { updatesPanel, useApp, saved } = load();
  const jumps: number[] = [];
  let closed = 0;
  const panel = updatesPanel({ x: 195, top: 100 }, {
    chatId: "c", since: 0, jump: (index: number) => jumps.push(index),
    card: (one: { index: number }) => el("Card", { index: one.index }), wrap: (children: ReactNode) => children,
  });
  const screen = await mount(panel.render((then?: () => void) => { closed++; then?.(); }));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const rows = () => tree.findAllByProps({ testID: "update-row" });
  assert.deepEqual(saved, [], "a panel still being pulled has shown nothing");
  await act(async () => panel.onShow(true));
  t.after(() => act(async () => panel.onShow(false)));
  assert.deepEqual(saved, [["c", { updatesSeenAt: 40 }]]);
  // The one that needs you first (it stays in the chat), then the rest, newest first.
  assert.deepEqual(rows().map((one) => one.props.accessibilityLabel), ["Glory, 1m, Renew it?, needs you", "Morning brief, 1m, Three meetings.", "Alfie, 1m, Tests passed."]);
  assert.equal(tree.findAllByType("Card").length, 0);
  await act(async () => rows()[2]!.props.onPress());
  assert.deepEqual([tree.findByType("Card").props.index, rows()[2]!.props.accessibilityState], [2, { expanded: true }]);
  // One arrives while it is open: listed and seen.
  await act(async () => useApp.setState((state) => ({ chats: { c: { ...state.chats.c, messages: [...state.chats.c.messages, { ...fromBot, time: 50 }] } } })));
  assert.equal(rows().length, 4);
  assert.deepEqual(saved.at(-1), ["c", { updatesSeenAt: 50 }]);
  await act(async () => rows()[0]!.props.onPress());
  assert.deepEqual([jumps, closed], [[4], 1], "needs you: close and go to it");

  // A reload, and another device: what was seen comes with the chat.
  const fresh = load();
  let unseen = -1;
  function Count() {
    unseen = fresh.useChatUpdates("c", fresh.useApp((state) => state.chats.c)).unseen.length;
    return null;
  }
  const counted = await mount(el(Count));
  t.after(counted.unmount);
  assert.equal(unseen, 2, "nothing seen yet: those since the person wrote");
  await act(async () => fresh.useApp.setState((state) => ({ chat: { ...state.chat, updatesSeenAt: 20 } })));
  assert.equal(unseen, 1);
  await act(async () => fresh.useApp.setState((state) => ({ chat: { ...state.chat, updatesSeenAt: 40 } })));
  assert.equal(unseen, 0);
});

test("the panel of a Main has what waits outside it first, above the keyboard", async t => {
  const { updatesPanel } = load();
  const rooms: number[] = [];
  const show = () => updatesPanel({ x: 195, top: 100 }, {
    chatId: "c", mainOf: "glory", since: 100, jump: () => {}, card: () => null, wrap: (children: ReactNode) => children,
    outside: (room: number) => { rooms.push(room); return el("Outside"); },
  }).render(() => {});
  const screen = await mount(show());
  t.after(screen.unmount);
  assert.equal(screen.root.root.findByType("ScrollView").findAllByType("Outside").length, 1);
  assert.equal(screen.root.root.findByType("ScrollView").props.keyboardShouldPersistTaps, "handled");
  keyboard.up = true;
  t.after(() => { keyboard.up = false; });
  await act(async () => screen.root.update(show()));
  assert.equal(rooms[0]! - rooms.at(-1)!, 280, "shorter by the keyboard, less the safe area it covers");
});
