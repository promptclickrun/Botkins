// A worker's own chat on the phone (src/features/chat/WorkerThread.tsx with WorkerChatRows.tsx;
// "worker-message-v1"): it reads as a chat, and its message box steers the subagent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, type ReactNode } from "react";
import * as work from "../src/features/chat/childWork";
import * as feedModel from "../src/features/chat/feedModel";
import { mount, phoneModule } from "./render-phone";
import { liveBubble, NO_BOTS } from "./live-bubble";

test("a subagent's page reads as a chat, and its message box sends to the worker", async () => {
  const T0 = 1_800_000_000_000;
  const row: work.ChildWorkRow = { kind: "subagent", label: "Test runner", chatId: "chat", id: "sub-1", runId: "run", botId: "bot", started: T0, steps: 2, status: "running", stoppable: true, messageable: true };
  const detail = {
    ...row,
    prompt: "Run the relay tests.",
    log: [
      { id: "s1", name: "bash", label: "npm test", status: "Done", started: T0 + 1000, finished: T0 + 48_000 },
      { id: "s2", name: "read", label: "Read held-wake.test.ts", status: "Running", started: T0 + 60_000 },
    ],
    messages: [
      { role: "assistant", text: "Relay suite first.", time: T0 + 50_000 },
      { role: "user", text: "Skip the docs.", time: T0 + 55_000, steered: true },
    ],
  };
  const sent: string[][] = [];
  const keyboard = { isVisible: false, height: 0 };
  const prefs = { markdown: true, work: "lines", showThinking: true, tools: true };
  const theme = { useTheme: () => ({ colors: {}, type: {} }), space: { md: 12 }, radius: {} };
  const rows = phoneModule("../src/features/chat/WorkerChatRows", {
    "./MessageEditor": { MessageEditor: "Input" },
    "@/ui/chatMotion": { ChatMotion: "Motion" },
    "lucide-react-native": { ArrowUp: "Up", ChevronDown: "Down", ChevronRight: "Right", Clock: "Clock", CornerUpRight: "Steer" },
    "react-native": { StyleSheet: { hairlineWidth: 1 }, TextInput: "Input", View: "View" },
    "@/state/chatPrefs": { useChatPrefs: (pick: (state: typeof prefs) => unknown) => pick(prefs) },
    "@/ui": { ...theme, Glass: "Glass", Label: "Label", Markdown: "Markdown", T: "Text", Tap: "Tap" },
    "./bits": { workWidth: {} }, "./childWork": work, "./FoldRow": { flipFold() {}, TrailList: "Trail", useFoldOpen: (_key, initial) => initial },
    "./LiveBubble": liveBubble, "./Ripple": { Ripple: "Ripple" }, "@/state/hooks": { useBots: () => NO_BOTS },
  });
  const live = el(rows.WorkerLive, { row, item: { kind: "work", key: "active", steps: detail.log, thoughts: [{ id: "t", text: "**Reviewing relay**\n\nChecking wake support.", started: T0 + 10 }], steers: [] }, inView: {} });
  prefs.work = "full";
  const preview = await mount(live);
  const dots = preview.root.root.findByType("Ripple");
  const status = () => preview.root.root.findAll(node => node.type === ("Tap" as never) && node.props.testID === "live-bubble")[0];
  assert.equal(status().props.accessibilityLabel, "Read held-wake.test.ts");
  assert.equal(status().props.accessibilityState.expanded, true);
  assert.equal(status().findAllByType("Mark").length, 1, "the call under way, beside the dots");
  assert.equal(dots.parent!.children.at(-1), dots);
  const trail = preview.root.root.findByType("Trail");
  assert.equal(trail.props.steps.size, 2);
  assert.deepEqual(trail.props.lines.map(line => line.kind), ["thought", "stretch"]);
  prefs.work = "lines";
  await act(async () => preview.root.update(el(rows.WorkerLive, live.props)));
  assert.equal(status().props.accessibilityState.expanded, false);
  assert.equal(preview.root.root.findAllByType("Trail").length, 0);
  prefs.work = "off";
  await act(async () => preview.root.update(el(rows.WorkerLive, live.props)));
  assert.equal(preview.root.root.findByType("Ripple"), dots);
  assert.equal(preview.root.root.findAllByType("Trail").length, 0);
  assert.equal(status().props.accessibilityState, undefined, "Off: nothing to open");
  assert.equal(status().props.accessibilityLabel, "Working");
  assert.equal(preview.root.root.findAllByType("Mark").length, 0);
  await preview.unmount();
  prefs.work = "lines";
  const { default: WorkerThread } = phoneModule("../src/features/chat/WorkerThread", {
    "@legendapp/list/react-native": { LegendList: ({ data, renderItem, ListHeaderComponent, ...events }: { data: { key: string }[]; renderItem: (info: { item: unknown }) => ReactNode; ListHeaderComponent: ReactNode }) => el("List", events, ListHeaderComponent, ...data.map((item) => el("Entry", { key: item.key }, renderItem({ item })))) },
    "@react-native-menu/menu": { MenuView: "Menu" },
    "expo-router": { router: {}, useLocalSearchParams: () => ({ chatId: "chat", id: "sub-1" }) },
    "lucide-react-native": { ChevronDown: "Down", ChevronLeft: "Back", CircleDashed: "Circle", Wrench: "Wrench" },
    "react-native": { Platform: { select: () => "monospace" }, StyleSheet: { hairlineWidth: 1 }, View: "View" },
    "react-native-keyboard-controller": { KeyboardStickyView: "Sticky", useKeyboardState: (pick: (state: typeof keyboard) => number) => pick(keyboard) },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ bottom: 0 }) },
    "@/data/botLook": { colorOf: () => "#888888", lookOf: () => ({ head: "clover", palette: "original" }) },
    "@/features/face/tokens": { useMoreContrast: () => false },
    "@/state/link": { api: { childWorkDetail: async () => detail, messageWorker: async (...args: string[]) => (sent.push(args), { delivery: "steer" }) }, hostView: () => ({}) },
    "@/state/hooks": { useBots: () => [{ id: "bot", name: "Glory" }], useCan: () => true, useChat: () => ({ id: "chat", title: "Fix relay" }), useHostCapability: () => true, useWatchedChat() {} },
    "@/state/store": { showToast() {}, useApp: (pick: (state: unknown) => unknown) => pick({ parts: {}, pairing: null }) },
    "@/state/unified": { hostOfId: () => "host" },
    "@/state/useAppActive": { useAppActive: () => true },
    "@/ui": { ...theme, useOnShow: () => true, Badge: "Badge", Button: "Button", EmptyState: "Empty", IconButton: "IconButton", T: "Text", Tap: "Tap",
      Page: ({ title, actions, footer, children }: { title: ReactNode; actions: ReactNode; footer: ReactNode; children: ReactNode }) => el("Page", null, title, actions, children, footer) },
    "./childWork": work, "./CrewCard": {}, "./feedModel": feedModel, "./navigate": {}, "./RequestPanel": {}, "./RunActivity": { StepRow: "Step" },
    "./useElapsedClock": { useElapsedClock: () => T0 + 70_000 },
    "./WorkerChatRows": rows,
    "./workers": { DOT: {}, WorkerMark: "Mark", useChatWorkers: () => [row], useChatWork: () => [row], useChildWork: () => [row] },
  });
  const screen = await mount(el(WorkerThread));
  try {
    await act(async () => {});
    const text = (node: { props: { children?: unknown } }) => [node.props.children].flat(Infinity).filter((part) => typeof part === "string").join("");
    const said = screen.root.root.findAllByType("Markdown").map((node) => node.props.text);
    assert.equal(screen.root.root.findAllByType("Markdown").at(-1)?.props.user, true);
    assert.deepEqual(said, ["Run the relay tests.", "Relay suite first.", "Skip the docs."], "the task opens it, then what was said in order");
    assert.ok(screen.root.root.findAllByType("Text").some((node) => text(node) === "Steered"), "a steer says so under the bubble");
    assert.ok(screen.root.root.findAll((node) => node.type === "Tap" && /^Completed, 1 event, 47 seconds/.test(node.props.accessibilityLabel ?? "")).length, "finished work is the chat's fold line");
    assert.equal(screen.root.root.findAllByType("Ripple").length, 1, "the turn under way shows Ripple");
    assert.equal(screen.root.root.findByType("Motion").props.active, true);
    // The dots are at the list's end: they move only while it is in view.
    const list = screen.root.root.findByType("List");
    const moving = () => screen.root.root.findByType("Motion").props.inView.getState();
    list.props.onLayout({ nativeEvent: { layout: { height: 600 } } });
    list.props.onContentSizeChange(390, 2000);
    assert.equal(moving(), false, "a long chat opens at its top");
    const scroll = (y: number) => list.props.onScroll({ nativeEvent: { contentOffset: { y }, contentSize: { height: 2000 }, layoutMeasurement: { height: 600 } } });
    scroll(1400);
    assert.equal(moving(), true);
    scroll(1200);
    assert.equal(moving(), false, "scrolled out of view");
    scroll(1400);
    Object.assign(keyboard, { isVisible: true, height: 300 });
    await act(async () => screen.root.update(el(WorkerThread)));
    assert.equal(moving(), false, "behind the keyboard");
    list.props.onContentSizeChange(390, 200);
    list.props.onScroll({ nativeEvent: { contentOffset: { y: 0 }, contentSize: { height: 200 }, layoutMeasurement: { height: 600 } } });
    assert.equal(moving(), true, "a short chat's dots stay above the keyboard");
    Object.assign(keyboard, { isVisible: false, height: 0 });
    await act(async () => screen.root.update(el(WorkerThread)));
    // The message box steers while it works, and clears once the message went.
    const input = () => screen.root.root.findByType("Input");
    assert.equal(input().props.placeholder, "Steer Test runner…");
    await act(async () => input().props.onChangeText("  **Relay** only  "));
    await act(async () => screen.root.root.find((node) => node.type === "Tap" && node.props.accessibilityLabel === "Steer reply").props.onPress());
    assert.deepEqual(sent, [["chat", "sub-1", "  **Relay** only  "]]);
    assert.equal(input().props.value, "");
    // The tool calls open from the header and lead back to the conversation.
    await act(async () => screen.root.root.findByType("IconButton").props.onPress());
    assert.equal(screen.root.root.findAllByType("Step").length, 2);
    assert.equal(screen.root.root.findAllByType("Markdown").length, 0);
  } finally {
    await screen.unmount();
  }
});
