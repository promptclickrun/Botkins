// The open chat's list (src/features/chat/ChatFeed.tsx) with the rows the screen gives it
// (useFeedItems.ts), mounted in Node with a stand-in for the list library (feed-list.ts): a long
// chat mounts a bounded number of rows; a new step, a new message and a text flush draw only what
// changed; the list is hidden until it has landed; following, holding, jumping and paging ask the
// list for the right thing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createContext, createElement as el, Profiler, type ReactNode, useRef, useState } from "react";
import type { Message, Run } from "../src/link/types";
import * as feedModel from "../src/features/chat/feedModel";
import { workRows } from "../src/features/chat/workTrail";
import { createChatViewport, type ChatPosition } from "../src/features/chat/scroll";
import * as storeModule from "../src/state/store";
import { standInList } from "./feed-list";
import { mount, phoneModule } from "./render-phone";

const { mergeChat, useApp } = storeModule;
const T0 = 1_700_000_000_000;
const native = { ActivityIndicator: "ActivityIndicator", Platform: { OS: "ios" }, StyleSheet: {}, Text: "Text", View: "View" };
const prefs = phoneModule("../src/state/chatPrefs", { "react-native": native, "@/state/keep": { readKept: async () => null } });
const BOTS: never[] = [];
const NO_WORKERS: never[] = [];
const feedItems = phoneModule("../src/features/chat/useFeedItems", {
  "@/state/store": storeModule,
  "@/state/chatPrefs": prefs,
  "@/state/hooks": { useCapability: () => true, useBots: () => BOTS },
  "@/state/turnMarks": { useTurnMarks: Object.assign(() => ({}), { getState: () => ({}) }) },
  "./workers": { useChatWorkers: () => useApp(state => state.parts.childWork ?? NO_WORKERS), useChatWork: () => useApp(state => state.parts.childWork ?? NO_WORKERS) },
});
const theme = { colors: new Proxy({}, { get: (_target, key) => String(key) }) as Record<string, string>, type: { footnote: {}, subhead: { lineHeight: 20 } } };

function animatedDots(events: number[]) {
  const rn = {
    ...native, Easing: { linear: (t: number) => t, bezier: () => (t: number) => t },
    Animated: {
      View: "Dot",
      timing: () => ({ start() {}, stop() {} }),
      loop: () => ({ start: () => events.push(1), stop: () => events.push(0) }),
    },
    useAnimatedValue: () => useState(() => ({ setValue() {}, interpolate: (value: unknown) => value }))[0],
  };
  const motion = phoneModule("../src/ui/chatMotion", {
    "react-native": rn, "./useMotion": { useMotion: (enabled: boolean) => enabled, useLoopLedger() {} },
  });
  return { ...motion, ...phoneModule("../src/features/chat/Ripple", {
    "react-native": rn, "@/ui/chatMotion": motion, "@/ui": { T: "T", useTheme: () => theme },
  }) };
}

function feedWith(list: ReturnType<typeof standInList>, ripple: unknown = { ChatMotion: ({ children }) => children }) {
  return phoneModule("../src/features/chat/ChatFeed", {
    "react-native": native,
    "@legendapp/list/react-native": { LegendList: list.LegendList },
    "@/ui/EdgeFree": { EdgeFree: ({ children }: { children: ReactNode }) => children },
    "@/ui": { T: "T", Tap: "Tap", space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20 }, useTheme: () => theme },
    "./FeedTouch": { FeedTouch: ({ children }: { children: ReactNode }) => children },
    "./Ripple": ripple, "@/ui/chatMotion": ripple,
  });
}

const openLink = () => {};
const { Markdown } = phoneModule("../src/ui/Markdown", {
  "expo-clipboard": {}, "lucide-react-native": {}, "react-native": native,
  "@/state/chatPrefs": prefs, "./haptics": {}, "./Tap": {}, "./theme": { useTheme: () => ({ colors: { ink: "ink" }, type: { callout: {}, footnote: {}, small: {} } }) },
  "./LinkHold": { LinkHold: createContext(null), MessageLink: createContext(openLink), openLink },
});
const { LiveTurn } = phoneModule("../src/features/chat/LiveTurn", {
  "./AnswerText": { AnswerText: Markdown },
  "@/state/store": storeModule, "react-native": native, "@/ui": { Markdown, T: "T", space: { sm: 8 }, useTheme: () => ({ colors: { surface: "#ffffff", ink: "#111111", line: "#e5e5e5" } }) }, "@/state/chatPrefs": prefs,
  "@/state/prefs": { usePrefs: (select: (p: { agentMessages: string; agentBubbleColor: string }) => unknown) => select({ agentMessages: "canvas", agentBubbleColor: "theme" }) },
  "@/state/hooks": { useChatActivity: () => "talking", activityLabel: () => "Replying" }, "@/features/artifacts/ArtifactBits": {}, "@/features/artifacts/data": { useMessageLinks: () => ({}) },
});

/** A chat of `turns` turns as it comes off the link: a person's message and a reply each, with a run. */
function longChat(turns: number) {
  const messages: Message[] = [];
  const runs: Run[] = [];
  for (let n = 0; n < turns; n++) {
    const time = T0 + n * 60_000;
    messages.push({ role: "user", text: "ask " + n, runId: "r" + n, time } as Message, { role: "assistant", text: "reply " + n, runId: "r" + n, time: time + 5000 } as Message);
    runs.push({ id: "r" + n, chatId: "c", title: "t", time, finished: time + 5000, status: "Completed", steps: [{ id: "s" + n, name: "bash", label: "Ran", status: "Done", started: time + 1000 }] } as unknown as Run);
  }
  return { id: "c", from: 0, total: messages.length, messages, runs };
}

async function open(turns: number, more: { target?: boolean } = {}) {
  const list = standInList(12);
  const { ChatFeed } = feedWith(list);
  const chat = longChat(turns);
  useApp.setState({ chats: { c: mergeChat(undefined, chat as never) }, running: {}, texts: {}, parts: { live: { active: [], streams: {}, thinking: {}, requests: [], queued: {}, intents: {}, speakers: {} } } as never });
  const drawn = new Map<string, number>();
  const made = { rows: 0, screen: 0, live: 0 };
  const viewport = createChatViewport();
  const positions: ChatPosition[] = [];
  const asked = { earlier: 0 };
  const feed: { current: Record<string, (...args: never[]) => unknown> | null } = { current: null };
  function Row({ row }: { row: feedModel.FeedRow }) {
    drawn.set(row.key, (drawn.get(row.key) ?? 0) + 1);
    return el("Row", { testID: row.key });
  }
  const renderRow = (row: feedModel.FeedRow) => {
    made.rows++;
    if (row.kind === "live") return el(Profiler, { id: "live", onRender: () => { made.live++; } }, el(LiveTurn, { chatId: "c", bots: new Map(), group: false, item: row }));
    return el(Row, { row });
  };
  function Screen({ position = "latest" as ChatPosition }) {
    made.screen++;
    const view = useApp((state) => state.chats.c)!;
    const runPart = useApp((state) => state.running.c);
    const streaming = useApp((state) => Object.hasOwn(state.parts.live?.streams ?? {}, "c"));
    const stable = useRef(renderRow).current;
    const items = feedItems.useFeedItems({ chatId: "c", view, runPart, streaming, group: false, pending: [] });
    return el(ChatFeed, {
      ref: feed, chatId: "c", rows: items.rows, renderRow: stable, me: "owner", viewport, room: { top: 60, dock: 80, bottom: 80 }, position,
      onPosition: (next: ChatPosition) => void positions.push(next), earlier: view.from > 0, loadingEarlier: !!view.loadingEarlier, onEarlier: () => void asked.earlier++, jumping: !!more.target, activityLine: 20,
    });
  }
  const screen = await mount(el(Screen));
  return { list, chat, screen, drawn, made, viewport, positions, asked, feed, Screen };
}

const page = (view: { from: number; messages: Message[]; runs: Record<string, Run> }, messages: Message[], runs: Run[] = []) => {
  const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  const tail = view.messages.slice(-60);
  const ids = [...new Set(tail.map((message) => message.runId).filter((id): id is string => !!id && !!view.runs[id]))];
  return { id: "c", from: view.from + view.messages.length - tail.length, total: view.from + view.messages.length + messages.length, messages: [...copy(tail), ...messages], runs: [...copy(ids.map((id) => view.runs[id])), ...runs] } as never;
};

test("a chat of 2,000 messages mounts a bounded number of rows, each through the list's own renderer, key and type", async (t) => {
  const { list, screen, drawn, made } = await open(1000);
  t.after(screen.unmount);
  const props = list.now.props;
  assert.ok(props.data.length >= 2000, "the list holds every row: " + props.data.length);
  assert.ok(drawn.size > 0 && drawn.size <= 12, "rows mounted: " + drawn.size);
  assert.equal(made.rows, drawn.size, "the renderer ran once for each mounted row");
  assert.equal(screen.root.root.findAllByType("Row" as never).length, drawn.size);
  assert.ok([...list.now.types.values()].every((type) => type === "message:user" || type === "message:reply"), [...new Set(list.now.types.values())].join(", "));
  // The list is told what the feed is: oldest to newest, resting at its end, following it, holding what shows.
  assert.equal(props.inverted, undefined);
  assert.equal(props.data.at(-1).message.text, "reply 999");
  assert.equal(props.alignItemsAtEnd, true);
  assert.equal(props.initialScrollAtEnd, true);
  assert.deepEqual(props.maintainScrollAtEnd, feedModel.FEED_FOLLOW);
  assert.equal(props.maintainScrollAtEndThreshold, 0);
  assert.deepEqual(props.maintainVisibleContentPosition, { data: true, size: true });
  assert.equal(props.drawDistance, 500);
  assert.equal(typeof props.estimatedItemSize, "number");
  assert.equal(props.recycleItems, undefined, "a row keeps its own state: its place is not handed to another row's component");
  assert.equal(props.getFixedItemSize(props.data.at(-1), props.data.length - 1, "message:reply"), undefined, "a reply's height is not known");
  // A turn's line under its reply opens in place, so no row's height is promised (feedFixedSize).
  assert.equal(props.getFixedItemSize({ kind: "fold", key: "f:r1", run: { id: "r1" }, entries: [], line: "Completed · 3s", spoken: "Completed, 3 seconds", lead: "Completed · 3s", failed: "", extra: "" }, 3, "fold"), undefined);
  assert.equal(props.contentInsetAdjustmentBehavior, "never");
  assert.equal(props.contentContainerStyle.paddingTop, 16 + 60, "the first row rests clear of the bar");
  assert.equal(props.contentContainerStyle.paddingBottom, 14 + 80 - 20, "the last row rests clear of the message box");
});

test("the transcript opts out of iOS header taps at latest and in history, including targeted opens", async (t) => {
  for (const target of [false, true]) {
    const { list, screen, Screen, asked } = await open(100, { target });
    t.after(screen.unmount);
    await act(async () => list.now.props.onReady());
    // A guard on an individual button cannot cover the gaps in the native navigation bar.
    assert.equal(list.now.props.scrollsToTop, false, "UIKit must not select this transcript for scroll-to-top");
    await act(async () => list.scrollTo(8700));
    const calls = list.calls.length;
    await act(async () => screen.root.update(el(Screen, { position: "history" })));
    assert.equal(list.now.props.scrollsToTop, false);
    assert.equal(list.now.scroll, 8700);
    assert.equal(list.calls.length, calls, "no compensating scroll after a header update");
    assert.equal(asked.earlier, 0);
  }
});

test("the list is hidden until it has landed at its end, and never stays hidden", async (t) => {
  const { list, screen } = await open(40);
  t.after(screen.unmount);
  const hidden = () => screen.root.root.findByProps({ testID: "list" }).props.style.opacity === 0;
  assert.equal(hidden(), true, "nothing shows before the list is in place");
  // Ready, but rows measuring in leave it short of the end.
  Object.assign(list.now, { scroll: 2000, content: 3000, viewport: 700 });
  await act(async () => list.now.props.onReady());
  assert.equal(hidden(), true);
  await act(async () => list.scrollTo(2300));
  assert.equal(hidden(), false, "at the end: shown");

  // A list that never reports: shown at the time limit.
  const slow = await open(40);
  t.after(slow.screen.unmount);
  const stillHidden = () => slow.screen.root.root.findByProps({ testID: "list" }).props.style.opacity === 0;
  assert.equal(stillHidden(), true);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, feedModel.FEED.LAND_LIMIT_MS + 60)); });
  assert.equal(stillHidden(), false);
});

test("a waiting task arriving after a handoff-only reply restores the fold without duplicating task_create", async t => {
  const { list, screen } = await open(1);
  t.after(screen.unmount);
  const run: Run = {
    id: "handoff", chatId: "c", time: T0, finished: T0 + 4000, status: "Completed", title: "Delegate",
    steps: [{ id: "call", name: "task_create", label: "Create task", started: T0 + 1000, status: "Done", finished: T0 + 2000 }],
    taskHandoffs: [{ id: "sent", taskId: "t", toolCallId: "call", botId: "b", fromBotId: "a", title: "Review", status: "review", started: T0 + 1000 }],
  };
  const messages: Message[] = [{ role: "user", text: "Delegate", time: T0, runId: run.id }, { role: "assistant", text: "Sent", time: run.finished!, runId: run.id }];
  const view = mergeChat(undefined, { id: "c", from: 0, total: 2, messages, runs: [run] } as never);
  await act(async () => useApp.setState({ chats: { c: view } }));
  const waiting = { id: "sent", taskId: "t", kind: "task" as const, label: "Review", runId: run.id, chatId: "c", status: "waiting" as const, started: T0 + 1000, steps: 0 };
  await act(async () => useApp.setState(state => ({ parts: { ...state.parts, childWork: [waiting] } })));
  const answer = (list.now.props.data as feedModel.FeedRow[]).find(item => item.kind === 'message' && item.message.text === 'Sent');
  assert.ok(answer?.kind === 'message' && answer.fold);
  assert.equal(answer.fold.entries.filter(entry => entry.kind === 'step').length, 0);
  assert.deepEqual(workRows(answer.fold.run, [waiting]).map(w => [w.label,w.status]), [['Review','waiting']]);
});

test("a new step, a new message and a reply's words draw only what changed", async (t) => {
  const { list, screen, drawn, made } = await open(1000);
  t.after(screen.unmount);
  const view = () => useApp.getState().chats.c!;
  const first = list.now.props.data as feedModel.FeedRow[];
  const reset = () => { drawn.clear(); made.rows = made.screen = made.live = 0; list.calls.renders = 0; };

  // The person's message arrives in the chat's page.
  reset();
  const asked = T0 + 900_000_000;
  await act(async () => useApp.setState({ chats: { c: mergeChat(view(), page(view(), [{ role: "user", text: "one more", runId: "live", time: asked } as Message])) } }));
  const second = list.now.props.data as feedModel.FeedRow[];
  assert.equal(second.length, first.length + 1);
  for (let i = 0; i < first.length - 1; i++) assert.equal(second[i], first[i], "row " + i + " is the same object");
  assert.deepEqual([...drawn.keys()].sort(), ["m1999", "m2000"], "only the new message and the one that was the newest were drawn");

  // The turn starts and takes twenty steps: the rows of history are not looked at again.
  let running = { id: "live", chatId: "c", title: "t", time: asked, status: "Working", steps: [] } as unknown as Run;
  await act(async () => useApp.setState({ running: { c: running }, parts: { live: { ...useApp.getState().parts.live!, streams: { c: true } } } as never, texts: { c: { stream: "", thinking: "" } } }));
  const started = list.now.props.data as feedModel.FeedRow[];
  for (let i = 0; i < second.length - 1; i++) assert.equal(started[i], second[i], "the turn starting changed only its own message's row");
  reset();
  for (let n = 0; n < 20; n++) {
    running = { ...running, steps: [...(running.steps ?? []), { id: "ls" + n, name: "bash", label: "Ran", status: "Done", started: asked + 1000 * (n + 1) }] } as Run;
    await act(async () => useApp.setState({ running: { c: running } }));
  }
  const during = list.now.props.data as feedModel.FeedRow[];
  for (let i = 0; i < second.length; i++) assert.equal(during[i], started[i], "row " + i + " is the same object after twenty steps");
  assert.deepEqual([...drawn.keys()].filter((key) => key.startsWith("m")), [], "no message row was drawn again in twenty steps");

  // The reply's words arrive: only the live turn draws.
  await act(async () => useApp.setState({ texts: { c: { stream: "Here", thinking: "" } } }));
  const writing = list.now.props.data as feedModel.FeedRow[];
  assert.equal(writing.at(-1)?.kind, "live", "the live turn is a row");
  assert.equal(writing.some(row => row.kind === "fold"), false, "nothing folds until the turn closes");
  reset();
  for (let n = 0; n < 30; n++) await act(async () => useApp.setState({ texts: { c: { stream: "Here " + "word ".repeat(n + 1), thinking: "" } } }));
  assert.equal(made.live, 30, "the live turn drew each flush");
  assert.equal(made.screen, 0, "the screen did not render");
  assert.equal(list.calls.renders, 0, "the list did not render");
  assert.equal(made.rows, 0, "no row was made again");
  assert.equal(drawn.size, 0, "no other row drew");
  await act(async () => useApp.setState({ texts: { c: { stream: "", thinking: "" } } }));
  assert.equal(list.now.props.data.at(-1).kind, "message", "an interim stream clearing returns the work to Ripple");
});

test("the footer owns the active thought, with no duplicate live row", async t => {
  let run: Run = { id: "next", chatId: "c", title: "Next", time: T0, status: "Working",
    reasoning: [{ id: "t", started: T0 + 10, text: "Checking a file" }] };
  const chat = { ...longChat(0), total: 1, messages: [{ role: "user", text: "Next", time: T0, runId: run.id }] };
  const view = mergeChat(undefined, chat as never);
  const saved = prefs.useChatPrefs.getState();
  t.after(() => { prefs.useChatPrefs.setState(saved); });
  prefs.useChatPrefs.setState({ work: "lines", showThinking: true, updates: true });
  useApp.setState({ running: { c: run }, texts: { c: { stream: "", thinking: "" } } });
  function Screen({ dots = true }) {
    const items = feedItems.useFeedItems({ chatId: "c", view, runPart: run, streaming: true, group: false, pending: [], statusInFooter: dots });
    return el("Feed", { items });
  }
  const screen = await mount(el(Screen));
  t.after(screen.unmount);
  const items = () => screen.root.root.findByType("Feed" as never).props.items;
  assert.deepEqual(items().status.reasoningIds, ["t"]);
  assert.equal(items().rows.some(row => row.kind === "live"), false);
  await act(async () => screen.root.update(el(Screen, { dots: false })));
  assert.equal(items().status, undefined);
  assert.equal(items().live, false, "a thought is only ever in the log");
  await act(async () => screen.root.update(el(Screen)));
  await act(async () => useApp.setState({ texts: { c: { stream: "Done", thinking: "" } } }));
  assert.deepEqual(items().status.reasoningIds, ["t"], "the log keeps the thought while the reply is written");
  assert.deepEqual(items().rows.map(row => row.kind), ["message", "live"]);
  // A tool resumes while the last stream still has text.
  run = { ...run, steps: [{ id: "read", name: "read", label: "Read note", status: "Running", started: T0 + 20 }] };
  await act(async () => {
    useApp.setState({ running: { c: run } });
    screen.root.update(el(Screen));
  });
  assert.deepEqual(items().status.reasoningIds, ["t"]);
  assert.equal(items().live, true);
  await act(async () => prefs.useChatPrefs.setState({ work: "off" }));
  assert.equal(items().live, false);
});

test("Ripple stays mounted below tools, replies and quiet gaps, but only moves above the composer in a visible chat", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const phases: number[] = [];
  const list = standInList();
  const viewport = createChatViewport();
  const ripple = animatedDots(phases);
  const { ChatFeed } = feedWith(list, ripple);
  const draw = (rows: unknown[], mode: "active" | "still" | undefined, bottom = 80, position = "latest") => el(ChatFeed, {
    rows, ripple: mode, renderRow: () => el("Message"), me: "owner", viewport, room: { top: 60, dock: 80, bottom },
    position, onPosition() {}, earlier: false, loadingEarlier: false, onEarlier() {}, jumping: false, activityLine: 20,
  });
  const screen = await mount(draw([], "active"));
  t.after(screen.unmount);
  const dots = () => screen.root.root.findAllByType("Dot" as never);
  const mark = dots()[0];
  assert.equal(dots().length, 3);
  assert.deepEqual(phases, [], "the list has not landed yet");
  Object.assign(list.now, { scroll: 2300, content: 3000, viewport: 700 });
  await act(async () => list.now.props.onReady());
  assert.deepEqual(phases, [1]);
  const live = { key: "live", kind: "live", text: "Here's the first result.", thinking: "" };
  for (const rows of [[live], [{ key: "update", kind: "text", text: live.text }], [], [{ ...live, text: "", thinking: "Checking a file" }]]) {
    await act(async () => screen.root.update(draw(rows, "active")));
    assert.equal(dots()[0], mark, "a text or tool boundary must not replace the clock");
    t.mock.timers.tick(120);
  }
  assert.deepEqual(phases, [1], "the native loop survives every row update");
  const renders = list.calls.renders;
  await act(async () => list.scrollTo(2210));
  assert.equal(phases.at(-1), 0, "the footer is under the dock despite being inside the list viewport");
  const hidden = phases.length;
  await act(async () => t.mock.timers.tick(5000));
  assert.equal(phases.length, hidden);
  await act(async () => list.scrollTo(2300));
  assert.equal(list.calls.renders, renders, "crossing the visibility boundary does not render the list");
  assert.equal(phases.at(-1), 1);
  await act(async () => screen.root.update(draw([live], "active", 160)));
  assert.equal(phases.at(-1), 0, "an expanded overlay covers the dots");
  await act(async () => screen.root.update(draw([live], "active")));
  assert.equal(phases.at(-1), 1);
  await act(async () => screen.root.update(draw([live], "still")));
  assert.equal(phases.at(-1), 0);
  assert.equal(dots().length, 3, "still does not mean removed");
  await act(async () => screen.root.update(draw([live], "active")));
  await act(async () => screen.root.update(draw([live], "active", 80, "history")));
  await act(async () => list.now.props.onContentSizeChange(390, 3200));
  assert.equal(phases.at(-1), 0, "content grew below the reader without a scroll");
  await act(async () => screen.root.update(draw([live], "still", 80, "history")));
  await act(async () => screen.root.update(draw([live], "active", 80, "history")));
  assert.equal(phases.at(-1), 0, "returning from a sheet must not forget the new content height");
  await act(async () => list.scrollTo(2500, 3200));
  assert.equal(phases.at(-1), 1);
  await act(async () => screen.root.update(draw([], undefined)));
  assert.equal(dots().length, 0, "the turn ended");
  assert.equal(phases.at(-1), 0);

  // A new turn can arrive before any new text or tool row. The footer alone grows the content.
  const unchanged = [{ key: "update", kind: "text", text: live.text }];
  await act(async () => screen.root.update(draw(unchanged, undefined)));
  await act(async () => screen.root.update(draw(unchanged, "active")));
  assert.equal(list.now.props.maintainScrollAtEnd.on.footerLayout, true);
  const height = 3200 + feedModel.FEED.RIPPLE_HEIGHT + feedModel.FEED.GAP;
  await act(async () => list.now.props.onContentSizeChange(390, height));
  assert.equal(phases.at(-1), 0, "even at latest, the new footer is behind the composer until the list follows");
  await act(async () => list.scrollTo(height - 700, height));
  assert.equal(phases.at(-1), 1, "the same rows now have a visible working footer");
});

test("a turn that folds everything a reader could see takes them to its line; otherwise the list holds its own place", async t => {
  const list = standInList();
  const viewport = createChatViewport();
  const { ChatFeed } = feedWith(list);
  const row = (key: string) => ({ key, kind: "text", text: key });
  const draw = (keys: string[], position = "history") => el(ChatFeed, {
    rows: keys.map(row), renderRow: () => el("Message"), me: "owner", viewport, room: { top: 60, dock: 80, bottom: 80 },
    position, onPosition() {}, earlier: false, loadingEarlier: false, onEarlier() {}, jumping: false, activityLine: 20,
  });
  const open = ["ask", "i1", "i2", "live"], closed = ["ask", "reply"];
  const screen = await mount(draw(open));
  t.after(screen.unmount);
  Object.assign(list.now, { scroll: 2300, content: 3000, viewport: 700 });
  await act(async () => list.now.props.onReady());
  const view = (...keys: string[]) => act(async () => list.now.props.onViewableItemsChanged({ viewableItems: keys.map((key) => ({ key })) }));
  const moves = () => list.calls.toIndex.splice(0);
  moves();
  await view("i1");
  await act(async () => screen.root.update(draw(closed)));
  const [{ index, viewOffset, animated }, ...more] = moves() as { index: number; viewOffset: number; animated: boolean }[];
  assert.deepEqual([index, viewOffset, animated, more.length], [1, 60, false, 0], "the reply that took its place, clear of the bar");
  await act(async () => screen.root.update(draw(open)));
  await view("ask", "i1");
  await act(async () => screen.root.update(draw(closed)));
  assert.deepEqual(moves(), [], "a row in view is still there");
  await act(async () => screen.root.update(draw(open, "latest")));
  await view("i1");
  await act(async () => screen.root.update(draw(closed, "latest")));
  assert.deepEqual(moves(), [], "a list that follows its end goes there itself");
  assert.equal(feedModel.placeAfterFold(["ask", "i1", "steer", "i2"].map(row), ["ask", "steer", "reply"].map(row), ["i2"]), "reply");
  assert.equal(feedModel.placeAfterFold(open.map(row), ["ask"].map(row), ["i1"]), "ask", "nothing took its place");
});

test("the turn's work goes with Ripple at the end of the list: the dots stay last and keep moving, and a growing trail never draws the list", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const phases: number[] = [];
  const list = standInList();
  const viewport = createChatViewport();
  const ripple = animatedDots(phases);
  const { ChatFeed } = feedWith(list, ripple);
  let open = false;
  const work = (dots: ReactNode) => el("Work", {}, open ? el("Trail") : null, el("Beside", {}, dots, el("Action")));
  const draw = () => el(ChatFeed, {
    rows: [], ripple: "active", work, renderRow: () => el("Message"), me: "owner", viewport, room: { top: 60, dock: 80, bottom: 80 },
    position: "latest", onPosition() {}, earlier: false, loadingEarlier: false, onEarlier() {}, jumping: false, activityLine: 20,
  });
  const screen = await mount(draw());
  t.after(screen.unmount);
  Object.assign(list.now, { scroll: 2300, content: 3000, viewport: 700 });
  await act(async () => list.now.props.onReady());
  const mark = screen.root.root.findAllByType("Dot" as never)[0];
  assert.equal(screen.root.root.findByType("Beside" as never).findAllByType("Dot" as never).length, 3, "the action sits beside the dots");
  open = true;
  await act(async () => screen.root.update(draw()));
  const footer = screen.root.root.findByType("Work" as never);
  assert.deepEqual(footer.children.map((child) => (child as { type: unknown }).type), ["Trail", "Beside"], "the work opens above the dots");
  assert.equal(screen.root.root.findAllByType("Dot" as never)[0], mark, "opening the work does not replace the dots");
  const renders = list.calls.renders;
  const box = footer.parent!;
  await act(async () => box.props.onLayout({ nativeEvent: { layout: { height: 300 } } }));
  assert.equal(list.calls.renders, renders, "the trail's height is read without drawing the list");
  t.mock.timers.tick(120);
  assert.deepEqual(phases, [1], "opening work never restarts the native loop");
});

test("a card the person touched stays mounted when they scroll away, with what they entered; the newest cards always do", async (t) => {
  const list = standInList(12);
  const { ChatFeed } = feedWith(list);
  // 200 turns; every tenth reply carries an A2UI surface.
  const chat = longChat(200);
  chat.messages.forEach((message, at) => {
    if (message.role === "assistant" && ((at - 1) / 2) % 10 === 0) (message as { a2uiSurfaces?: unknown[] }).a2uiSurfaces = [{ surfaceId: "s" + at, components: [], dataModel: {} }];
  });
  useApp.setState({ chats: { c: mergeChat(undefined, chat as never) }, running: {}, texts: {}, parts: { live: { active: [], streams: {}, thinking: {}, requests: [], queued: {}, intents: {}, speakers: {} } } as never });
  const mounts = new Map<string, number>();
  function Card({ row }: { row: feedModel.FeedRow }) {
    // What the person typed lives in the mounted row, as an A2UI surface's does.
    const typed = useRef({ text: "" });
    const first = useRef(true);
    if (first.current) {
      first.current = false;
      mounts.set(row.key, (mounts.get(row.key) ?? 0) + 1);
    }
    return el("Card", { testID: row.key, typed: typed.current });
  }
  const renderRow = (row: feedModel.FeedRow) => el(Card, { row });
  let streaming = true;
  let statusInFooter = false;
  function Screen() {
    const view = useApp((state) => state.chats.c)!;
    const runPart = useApp(state => state.running.c);
    const stable = useRef(renderRow).current;
    const items = feedItems.useFeedItems({ chatId: "c", view, runPart, streaming: streaming && !!runPart, group: false, pending: [], statusInFooter });
    return el(ChatFeed, { chatId: "c", rows: items.rows, renderRow: stable, me: "owner", viewport: createChatViewport(), room: { top: 60, dock: 80, bottom: 80 }, position: "latest", onPosition: () => {}, earlier: false, loadingEarlier: false, onEarlier: () => {}, jumping: false, activityLine: 20 });
  }
  const screen = await mount(el(Screen));
  t.after(screen.unmount);
  const rows = list.now.props.data as feedModel.FeedRow[];
  const cards = rows.filter(feedModel.holdsCard).map((row) => row.key);
  assert.equal(cards.length, 20);
  assert.deepEqual(list.now.props.alwaysRender.keys, cards.slice(-6), "the newest six cards are kept mounted");
  const mounted = () => screen.root.root.findAllByType("Card" as never).map((node) => node.props.testID as string);
  const old = cards[2]!;
  assert.ok(!mounted().includes(old), "a card far back is not mounted");

  // The reader goes back to it, touches it and types.
  await act(async () => list.now.show(rows.findIndex((row) => row.key === old) - 3));
  const card = screen.root.root.findAllByType("Card" as never).find((node) => node.props.testID === old)!;
  card.props.typed.text = "half an answer";
  let cell = card.parent;
  while (cell && typeof cell.props.onTouchStart !== "function") cell = cell.parent;
  assert.ok(cell, "the card's row hears a finger land");
  await act(async () => cell!.props.onTouchStart());
  assert.ok(list.now.props.alwaysRender.keys.includes(old), "it is kept from now on");

  // Back at the end, then back to the card: the same mounted row, with what was typed.
  await act(async () => list.now.show(null));
  assert.ok(mounted().includes(old), "still mounted out of view");
  // A later answer changes the tail shape, not the identity of prior decision cards.
  const view = useApp.getState().chats.c!;
  const time = T0 + 500_000;
  const run: Run = { id: "next", chatId: "c", title: "Next", time, status: "Working", steps: [{ id: "step", name: "read", label: "Read note", status: "Done", started: time + 1, finished: time + 1001 }] };
  await act(async () => useApp.setState({
    chats: { c: mergeChat(view, page(view, [{ role: "user", text: "Next", time, runId: run.id }])) },
    running: { c: run }, texts: { c: { stream: "Here", thinking: "" } },
  }));
  assert.deepEqual(list.now.props.data.slice(-2).map((row: feedModel.FeedRow) => row.kind), ["message", "live"]);
  assert.equal(mounted().filter(id => id === old).length, 1, "no duplicate action target as the reply starts");

  // In whole-reply mode the only incoming text may be reasoning. Hide and restore it
  // while the reader has a partially completed card further up the chat.
  const saved = prefs.useChatPrefs.getState();
  t.after(() => { prefs.useChatPrefs.setState(saved); });
  streaming = false;
  await act(async () => {
    prefs.useChatPrefs.setState({ work: "off", showThinking: true });
    useApp.setState({ texts: { c: { stream: "", thinking: "Checking" } } });
  });
  const liveRows = () => list.now.props.data.filter((row: feedModel.FeedRow) => row.kind === "live");
  assert.equal(liveRows().length, 0, "Off leaves no reasoning placeholder");
  await act(async () => prefs.useChatPrefs.setState({ work: "full" }));
  assert.equal(liveRows().length, 0, "Full shows reasoning in the bubble's log");
  statusInFooter = true;
  await act(async () => screen.root.update(el(Screen)));
  assert.equal(liveRows().length, 0);
  streaming = true;
  await act(async () => {
    useApp.setState({ texts: { c: { stream: "Answer", thinking: "" } } });
    prefs.useChatPrefs.setState({ work: "off" });
    screen.root.update(el(Screen));
  });
  assert.deepEqual(list.now.props.data.slice(-2).map((row: feedModel.FeedRow) => row.kind), ["message", "live"]);
  assert.equal(mounted().filter(id => id === old).length, 1, "one action target after changing work visibility");
  await act(async () => list.now.show(rows.findIndex((row) => row.key === old) - 3));
  const again = screen.root.root.findAllByType("Card" as never).find((node) => node.props.testID === old)!;
  assert.equal(again.props.typed.text, "half an answer");
  assert.equal(mounts.get(old), 1, "never mounted a second time");
  // A row of text the person touched is not kept.
  const plain = rows.find((row) => !feedModel.holdsCard(row) && mounted().includes(row.key))!;
  let plainCell = screen.root.root.findAllByType("Card" as never).find((node) => node.props.testID === plain.key)!.parent;
  while (plainCell && plainCell.type !== "View") plainCell = plainCell.parent;
  assert.equal(plainCell!.props.onTouchStart, undefined);
});

test("following, holding, going back to the latest, jumping and paging ask the list for the right thing", async (t) => {
  const { list, screen, viewport, positions, asked, feed, Screen } = await open(200);
  t.after(screen.unmount);
  const props = () => list.now.props;
  Object.assign(list.now, { scroll: 19_300, content: 20_000, viewport: 700 });
  await act(async () => props().onReady());
  await act(async () => list.scrollTo(19_300));

  // A drag into history: the reader's place is theirs, and the newest message going out of view shows the way back.
  list.sizes.set("m399", 120);
  await act(async () => props().onItemSizeChanged({ itemKey: "m399", size: 120, previous: 0, index: 399, itemData: props().data.at(-1) }));
  await act(async () => props().onScrollBeginDrag({ nativeEvent: { contentOffset: { y: 19_300 }, contentSize: { height: 20_000 }, layoutMeasurement: { height: 700 } } }));
  assert.deepEqual(positions, ["history"]);
  await act(async () => list.scrollTo(18_000));
  assert.deepEqual(viewport.latest.controls.getState(), { away: true, showLatest: true }, "the newest message is behind the message box: the button shows");
  await act(async () => screen.root.update(el(Screen, { position: "history" })));
  assert.deepEqual(props().maintainScrollAtEnd, feedModel.FEED_FOLLOW, "the list keeps its own hold: it follows only from its end");

  // Letting go near the end resumes following; far from it does not.
  await act(async () => props().onScrollEndDrag({ nativeEvent: { contentOffset: { y: 18_000 }, targetContentOffset: { y: 18_000 }, contentSize: { height: 20_000 }, layoutMeasurement: { height: 700 } } }));
  assert.deepEqual(positions, ["history"]);
  await act(async () => list.scrollTo(19_270));
  await act(async () => props().onMomentumScrollEnd({ nativeEvent: { contentOffset: { y: 19_270 }, contentSize: { height: 20_000 }, layoutMeasurement: { height: 700 } } }));
  assert.deepEqual(positions, ["history", "latest"], "within the slop of the end: following again");
  assert.equal(list.calls.toEnd.length, 1, "and the list is taken the last few points to its end");

  // Scroll to latest, and a send: the list goes to its end.
  await act(async () => feed.current!.toEnd(true as never));
  assert.deepEqual(list.calls.toEnd.at(-1), { animated: true });

  // A reply shown from its beginning: its top under the bar, and the list no longer follows.
  await act(async () => screen.root.update(el(Screen, { position: "completion" })));
  assert.equal(props().maintainScrollAtEnd, false);
  assert.equal(feed.current!.toRow("m399" as never, 0 as never, { offset: 60, animated: false } as never), true);
  assert.deepEqual(list.calls.toIndex.at(-1), { index: 399, viewPosition: 0, viewOffset: 60, animated: false });
  // A pinned or searched message: to the middle. One that isn't loaded: nothing moves.
  assert.equal(feed.current!.toRow("m120" as never, 0.5 as never, { animated: true } as never), true);
  assert.deepEqual(list.calls.toIndex.at(-1), { index: 120, viewPosition: 0.5, viewOffset: 0, animated: true });
  assert.equal(feed.current!.toRow("m9999" as never, 0.5 as never), false);

  // Earlier messages: asked for a distance before the top, once while they load.
  assert.equal(asked.earlier, 0, "all of this chat is loaded: nothing is asked");
  const more = await open(200);
  t.after(more.screen.unmount);
  await act(async () => useApp.setState({ chats: { c: { ...useApp.getState().chats.c!, from: 600 } } }));
  Object.assign(more.list.now, { scroll: 19_300, content: 20_000, viewport: 700 });
  await act(async () => more.list.now.props.onReady());
  await act(async () => more.list.scrollTo(19_300));
  assert.equal(more.asked.earlier, 0, "at the end of a long page: not yet");
  await act(async () => more.list.scrollTo(5000));
  assert.equal(more.asked.earlier, 0);
  await act(async () => more.list.scrollTo(800));
  assert.equal(more.asked.earlier, 1, "a viewport and a quarter from the top");
  await act(async () => useApp.setState({ chats: { c: { ...useApp.getState().chats.c!, loadingEarlier: true } } }));
  await act(async () => more.list.scrollTo(400));
  assert.equal(more.asked.earlier, 1, "not again while the page is on its way");
  assert.equal(more.screen.root.root.findAllByType("ActivityIndicator" as never).length, 1, "and the top of the list says it is loading");
});
