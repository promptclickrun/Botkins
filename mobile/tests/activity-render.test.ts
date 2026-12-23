import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { create } from "zustand";
import { applyParts, useApp } from "../src/state/store";
import { mount, phoneModule } from "./render-phone";

const theme = { colors: {}, control: { row: 44 }, type: { footnote: { lineHeight: 16 } }, dark: true };
const ui = { useTheme: () => theme, space: {}, T: "T", Group: "Group", Tap: "Tap", BotAvatar: "Avatar", tint: () => "" };

test("one run changing draws one Activity row and hidden working rows stop pulsing", async (t) => {
  const useVisibility = create(() => ({ shown: true, active: true }));
  let draws = 0;
  const { ActivityList } = phoneModule("../src/features/work/Activity", {
    "expo-router": { Stack: { Screen: "Screen" } },
    "react-native": { View: "View" }, "./bits": { RunIcon: "RunIcon" },
    "@/features/bots/BotActivityItem": {}, "@/features/bots/FaceScroll": {}, "@/features/bots/OldLink": {},
    "@/features/chat/navigate": {},
    "@/features/chat/ActivityWidgets": { ShimmerLabel: "Pulse", IconStack: "Icons" },
    "@/features/chat/CrewCard": {}, "@/features/chat/useElapsedClock": {},
    "@/features/chat/workers": { useChildWork: () => undefined },
    "@/state/hooks": {
      useBots: () => [], useChats: () => [], useSettings: () => undefined,
      usePart: (name) => useApp((state) => state.parts[name]),
    },
    "@/state/useAppActive": { useAppActive: (shown) => useVisibility((state) => shown && state.active) },
    "@/ui": { ...ui, Tap: (props) => { draws++; return el("Tap", props); }, useOnShow: () => useVisibility((state) => state.shown) },
  });
  const runs = Array.from({ length: 40 }, (_, i) => ({
    id: String(i), chatId: "chat", time: Date.now(), title: "Run " + i, status: i < 3 ? "Working" : "Completed", stepCount: 1, summary: "1 step",
  }));
  applyParts({ runs });
  const screen = await mount(el(ActivityList));
  t.after(screen.unmount);
  const active = () => screen.root.root.findAllByType("Pulse").filter((node) => node.props.active).length;
  assert.equal(draws, 40);
  assert.equal(active(), 3);
  draws = 0;
  await act(async () => applyParts({ runs: runs.map((row, i) => i === 0 ? { ...row, summary: "2 steps", stepCount: 2 } : row) }));
  t.diagnostic(draws + " Activity rows drawn for one changed run");
  const visibleDraws = draws;
  await act(async () => useVisibility.setState({ shown: false }));
  const hiddenPulses = active();
  const blurDraws = draws - visibleDraws;
  draws = 0;
  for (let step = 3; step <= 102; step++) {
    await act(async () => applyParts({ runs: runs.map((row, i) => i < 3 ? { ...row, summary: step + " steps", stepCount: step } : row) }));
  }
  t.diagnostic(JSON.stringify({ visibleDraws, blurDraws, hiddenPulses, hiddenDraws: draws }));
  assert.equal(visibleDraws, 1);
  assert.equal(hiddenPulses, 0);
  assert.equal(blurDraws, 3, "only working rows need to stop pulsing");
  assert.equal(draws, 0, "progress while covered should not commit Activity rows");
  await act(async () => useVisibility.setState({ shown: true, active: false }));
  assert.equal(active(), 0);
  await act(async () => useVisibility.setState({ active: true }));
  assert.equal(active(), 3);
  assert.equal(screen.root.root.findAllByType("Pulse").filter((node) => node.props.text === "102 steps").length, 3);
});

test("an individual work call expands its details in the chat, fetches only while open and keeps the full Activity route", async t => {
  const pushed: unknown[] = [];
  const { StepLine } = phoneModule("../src/features/chat/WorkRows", {
    "expo-router": { router: { push: (to: unknown) => pushed.push(to) } },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "react-native": { View: "View" }, "@/ui": { T: "T", Tap: "Tap", useTheme: () => ({ colors: {} }) },
    "@/ui/Shimmer": { Shimmer: "Shimmer" }, "./RunActivity": { StepDetailBody: "StepDetailBody" },
  });
  const step = { id: "test1", name: "bash", label: "Run tests", input: "npm test", status: "Done", started: 3 };
  const screen = await mount(el(StepLine, { chatId: "chat", runId: "run", step, height: 44 }));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const toggle = () => tree.findByProps({testID: "work-call-toggle"}).props.onPress();
  const opened = () => tree.findAllByType("StepDetailBody");
  assert.equal(opened().length, 0);
  await act(async () => toggle());
  assert.deepEqual(pushed, []);
  assert.equal(opened()[0].props.step.id, step.id);
  assert.equal(opened()[0].props.runId, "run");
  await act(async () => tree.findByProps({testID: "work-call-activity"}).props.onPress());
  assert.deepEqual(pushed, [{ pathname: "/chat/activity", params: { chatId: "chat", runId: "run", stepId: "test1" } }]);
  await act(async () => toggle());
  assert.equal(opened().length, 0);
});

/** FoldRow.tsx (a finished turn's quiet line and its story) with its native pieces stubbed. */
function storyModule(pushed: unknown[] = [], workers: unknown[] = []) {
  const motion = { duration() { return this; }, reduceMotion() { return this; } };
  return phoneModule("../src/features/chat/FoldRow", {
    "expo-router": { router: { push: (to: unknown) => pushed.push(to) } },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "react-native": { View: "View", ScrollView: "ScrollView", StyleSheet: { hairlineWidth: 0.5 } },
    "react-native-reanimated": { __esModule: true, default: { View: "AnimatedView" }, FadeIn: motion, ReduceMotion: { System: "system" } },
    "@/ui": { ...ui, space: { md: 12 }, useTheme: () => ({ colors: { muted: "muted", danger: "danger", line: "line", ink2: "ink2" } }) },
    "./bits": { workWidth: {} },
    "./WorkRows": { mostIcon: () => "StepIcon", StepLine: "StepLine" },
    "./HelperRail": { helperSheet: (chatId: string, runId: string, helperId: string) => ({ helper: helperId, chatId, runId }), commandSheet: (chatId: string, runId: string, stepId: string) => ({ command: stepId, chatId, runId }) },
    "./workers": { useChatWorkers: () => workers, openWorker: (row: { id: string }) => pushed.push({ worker: row.id }) },
  });
}
const step = (id: string, seconds: number, more: Record<string, unknown> = {}) => ({ id, name: "bash", label: "Ran " + id, status: "Done", started: seconds * 1000, finished: seconds * 1000 + 1000, ...more });
const fold = (more: Record<string, unknown> = {}) => ({
  kind: "fold", key: "f:r", line: "Completed · 3 actions · 2m 14s", spoken: "Completed, 3 actions, 2 minutes 14 seconds", lead: "Completed · 3 actions · 2m 14s", failed: "", extra: "",
  run: { id: "r", time: 0, finished: 134_000, status: "Completed" },
  entries: [
    { kind: "thought", key: "r:1", text: "Coupons apply in cart.total() and again on renewal." },
    { kind: "step", key: "s:a", step: step("a", 1, { name: "view", input: JSON.stringify({ path: "src/cart.ts" }) }) },
    { kind: "step", key: "s:b", step: step("b", 2, { name: "grep", input: JSON.stringify({ pattern: "coupon" }) }) },
    { kind: "thought", key: "r:2", text: "Renewal should reuse the cart's discounted total." },
    { kind: "step", key: "s:c", step: step("c", 3, { status: "Failed", input: JSON.stringify({ command: "npm test" }), output: "✕ renewal applies coupon once\nexpected 90.00, received 81.00" }) },
  ],
  ...more,
});

test("a finished turn is one quiet line: one element a screen reader hears whole; a tap opens its story on a hairline, a group opens to its calls; Log opens the activity", async (t) => {
  const pushed: unknown[] = [];
  const { FoldRow, useOpenFolds } = storyModule(pushed);
  useOpenFolds.setState({}, true);
  const screen = await mount(el(FoldRow, { chatId: "c", item: fold() }));
  t.after(screen.unmount);
  const line = () => screen.root.root.findAllByType("Tap" as never).find((node) => node.props.accessibilityState?.expanded !== undefined && node.props.accessibilityRole === "button")!;
  assert.equal(line().props.accessibilityLabel, "Completed, 3 actions, 2 minutes 14 seconds");
  assert.deepEqual(line().props.accessibilityState, { expanded: false });
  assert.equal(line().props.accessibilityHint, "Shows the work");
  assert.equal(screen.root.root.findAll((node) => node.type === ("T" as never) && node.props.color === "muted")[0].props.children[0], "Completed · 3 actions · 2m 14s", "one muted line");
  assert.ok(line().props.style.minHeight >= 44, "a whole touch target");
  assert.equal(screen.root.root.findAllByType("AnimatedView" as never).length, 0, "folded: no list");
  await act(async () => line().props.onPress());
  assert.deepEqual(line().props.accessibilityState, { expanded: true });
  // Two thoughts, the stretch between them and the failed step: four lines for three steps.
  const list = screen.root.root.findByType("AnimatedView" as never);
  const rows = list.findAll((node) => node.type === ("Tap" as never));
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((row) => row.props.accessibilityLabel), [
    "Thought: Coupons apply in cart.total() and again on renewal.",
    "Read a file, searched files, 2 seconds",
    "Thought: Renewal should reuse the cart's discounted total.",
    "Failed: npm test, 1 second. ✕ renewal applies coupon once. expected 90.00, received 81.00",
  ]);
  assert.ok(rows.every((row) => row.props.style.minHeight >= 44), "every row is a whole touch target");
  assert.equal(list.props.style.borderLeftColor, "line", "the list sits on a hairline");
  // A group opens in place to its calls (each opens Activity at itself); the failed call opens Activity directly.
  assert.equal(screen.root.root.findAllByType("StepLine" as never).length, 0);
  await act(async () => rows[1].props.onPress());
  assert.deepEqual(rows[1].props.accessibilityState, { expanded: true });
  assert.deepEqual(screen.root.root.findAllByType("StepLine" as never).map((call) => [call.props.step.id, call.props.runId]), [["a", "r"], ["b", "r"]]);
  await act(async () => rows[3].props.onPress());
  const log = screen.root.root.findAllByType("Tap" as never).find((node) => node.props.accessibilityLabel === "Log");
  assert.ok(log, "Log at the right of the opened line");
  await act(async () => log.props.onPress());
  assert.deepEqual(pushed, [
    { pathname: "/chat/activity", params: { chatId: "c", runId: "r", stepId: "c" } },
    { pathname: "/chat/activity", params: { chatId: "c", runId: "r" } },
  ]);
  // The failed step's excerpt, in the danger colour.
  const excerpt = list.findAll((node) => node.type === ("T" as never) && node.props.color === "danger" && node.props.numberOfLines === 2);
  assert.equal(excerpt.length, 1);
});

test("finished work starts collapsed even with the old Full flag; a tap opens the scrollable story", async (t) => {
  const { FoldRow, useOpenFolds } = storyModule();
  useOpenFolds.setState({}, true);
  const screen = await mount(el(FoldRow, { chatId: "c2", item: fold({ open: true }) }));
  t.after(screen.unmount);
  assert.equal(screen.root.root.findAllByType("AnimatedView" as never).length, 0, "closed by default");
  const line = screen.root.root.findAllByType("Tap" as never).find((node) => node.props.accessibilityState?.expanded === false)!;
  await act(async () => line.props.onPress());
  assert.equal(screen.root.root.findByType("ScrollView" as never).props.nestedScrollEnabled, true);
  assert.deepEqual(useOpenFolds.getState(), { "c2:r": true });
  await act(async () => line.props.onPress());
  assert.equal(screen.root.root.findAllByType("AnimatedView" as never).length, 0, "closed by the person");
  assert.deepEqual(useOpenFolds.getState(), { "c2:r": false });
});

test("a failed step and a turn that ended badly are called out in the danger colour", async (t) => {
  const { FoldRow, useOpenFolds } = storyModule();
  useOpenFolds.setState({}, true);
  const failed = await mount(el(FoldRow, { chatId: "c3", item: fold({ failed: "1 failed", spoken: "Completed, 6 actions, 1 minute 2 seconds, 1 failed" }) }));
  t.after(failed.unmount);
  const words = failed.root.root.findAll((node) => node.type === ("T" as never) && node.props.color === "danger");
  assert.ok(words.some((node) => String(node.props.children).includes("1 failed")), "· 1 failed in the danger colour");
  const stopped = await mount(el(FoldRow, { chatId: "c4", item: fold({ lead: "Stopped · 14 actions · 3m 10s", ending: "stopped", spoken: "Stopped, 14 actions, 3 minutes 10 seconds" }) }));
  t.after(stopped.unmount);
  assert.equal(stopped.root.root.findAllByType("TriangleAlert" as never).length, 1, "a warning mark leads it");
  const line = stopped.root.root.findAllByType("Tap" as never).find((node) => node.props.accessibilityRole === "button" && node.props.accessibilityState)!;
  assert.equal(line.props.accessibilityLabel, "Stopped, 14 actions, 3 minutes 10 seconds");
});

test("the calls a turn stopped on stay in view under its closed line, and open Activity", async (t) => {
  const pushed: unknown[] = [];
  const { FoldRow, useOpenFolds } = storyModule(pushed);
  useOpenFolds.setState({}, true);
  const stuck = [step("z", 9, { status: "Failed", input: JSON.stringify({ command: "npm run deploy" }) })];
  const screen = await mount(el(FoldRow, { chatId: "c7", item: fold({ lead: "Needs attention · 3 actions", ending: "failed", stuck }) }));
  t.after(screen.unmount);
  const rows = () => screen.root.root.findAll((node) => node.type === ("Tap" as never) && node.props.testID === "stuck-z");
  assert.equal(rows()[0].props.accessibilityLabel, "npm run deploy failed");
  await act(async () => rows()[0].props.onPress());
  assert.deepEqual(pushed, [{ pathname: "/chat/activity", params: { chatId: "c7", runId: "r", stepId: "z" } }]);
  await act(async () => screen.root.root.findAllByType("Tap" as never).find((node) => node.props.accessibilityState?.expanded === false)!.props.onPress());
  assert.equal(rows().length, 0, "the open log has it already");
});

test("a turn whose only activity was an update keeps its line, which opens to the update", async (t) => {
  const { FoldRow, useOpenFolds } = storyModule();
  useOpenFolds.setState({}, true);
  const item = fold({ lead: "Completed · 1 update · 30s", spoken: "Completed, 1 update, 30 seconds", entries: [{ kind: "text", key: "i1", text: "Halfway there" }] });
  const screen = await mount(el(FoldRow, { chatId: "c5", item }));
  t.after(screen.unmount);
  const line = screen.root.root.findAllByType("Tap" as never).find((node) => node.props.accessibilityState?.expanded === false)!;
  await act(async () => line.props.onPress());
  const rows = screen.root.root.findByType("AnimatedView" as never).findAll((node) => node.type === ("Tap" as never));
  assert.deepEqual(rows.map((row) => row.props.accessibilityLabel), ["Said: Halfway there"]);
});

test("after the reply, the work the turn started is counted per turn and is a row each: still running, needs you, failed", async (t) => {
  const pushed: unknown[] = [];
  const workers = [
    { id: "glory", kind: "teammate", label: "Glory", chatId: "c6", runId: "r", status: "waiting", started: 2_000, steps: 1, gateReason: "person_approval" },
    { id: "pip", kind: "subagent", label: "Pip", chatId: "c6", runId: "r", status: "running", started: 3_000, steps: 1, parentAgentId: "glory" },
    { id: "late", kind: "subagent", label: "Another turn", chatId: "c6", runId: "r0", status: "running", started: 1_000, steps: 1 },
  ];
  const { FoldRow, useOpenFolds } = storyModule(pushed, workers);
  useOpenFolds.setState({}, true);
  const build = step("build", 4, { status: "Running", finished: undefined, background: true, input: JSON.stringify({ command: "npm run build:mobile" }) });
  const lint = step("lint", 5, { status: "Failed", background: true, input: JSON.stringify({ command: "npm run lint" }) });
  const item = fold({ run: { id: "r", time: 0, finished: 42_000, status: "Completed", steps: [build, lint], agents: [{ id: "glory", name: "Glory", status: "Running", started: 2_000 }] } });
  const screen = await mount(el(FoldRow, { chatId: "c6", item }));
  t.after(screen.unmount);
  const line = () => screen.root.root.findAllByType("Tap" as never).find((node) => node.props.accessibilityState?.expanded !== undefined && node.props.accessibilityRole === "button")!;
  assert.equal(line().props.accessibilityLabel, "Needs attention, 3 actions, 2 minutes 14 seconds, 1 failed, 2 still running, 1 needs you", "the helper that is also a worker counts once; another turn's worker not at all");
  const said = (color: string) => line().findAll((node) => node.type === ("T" as never) && node.props.color === color).map((node) => [node.props.children].flat().join(""));
  assert.ok(said("info").includes(" · 2 still running"));
  assert.ok(said("danger").includes(" · 1 failed"));
  assert.ok(said("muted").some((words) => words.startsWith("Needs attention · 3 actions · 2m 14s")), "the worker that waits has a row of its own outside the line (work-alert)");
  await act(async () => line().props.onPress());
  const rows = screen.root.root.findAll((node) => typeof node.props.testID === "string" && node.props.testID.startsWith("work-row-") && node.type === ("Tap" as never));
  assert.deepEqual(rows.map((row) => row.props.testID), ["work-row-glory", "work-row-pip", "work-row-build", "work-row-lint"]);
  assert.equal(rows[1].props.style.marginLeft, 14, "a worker started by a worker sits under it");
  assert.match(rows[0].props.accessibilityLabel, /Glory, Helper, needs you, Waiting for your approval/);
  assert.match(rows[3].props.accessibilityLabel, /npm run lint, Background command, failed/);
  for (const row of [rows[0], rows[2]]) await act(async () => row.props.onPress());
  assert.deepEqual(pushed, [{ worker: "glory" }, { command: "build", chatId: "c6", runId: "r" }], "a worker opens its history; a command its output and Stop");
});

test("the helper sheet follows the picked teammate ask, not the parent's work or another ask to that bot", async t => {
  const ask = { id: "second", botId: "scout", intent: "Reviewing tests", steps: [step("mine", 5)], reasoning: [{ id: "t", text: "Checking coverage", started: 4 }] };
  const run = {
    time: 0, steps: [step("parent", 1)], agents: [{ id: ask.id, name: "Scout", started: 2, status: "Running" }],
    teamwork: [{ ...ask, id: "first", steps: [step("other", 3)], reasoning: [] }, ask],
  };
  const state = create(() => run);
  const Helper = phoneModule("../src/features/chat/HelperActivity", {
    "expo-router": { useLocalSearchParams: () => ({ chatId: "c", runId: "r", helperId: ask.id }) },
    "react-native": { View: "View", StyleSheet: {} }, "lucide-react-native": {}, "react-native-safe-area-context": { useSafeAreaInsets: () => ({}) },
    "@/state/hooks": { useBot: () => null, useChat: () => null, useWatchedChat() {}, useCapability: () => true },
    "@/ui": { ...ui, Sheet: "Sheet", Badge: "Badge", Label: "Label", Markdown: "Markdown", useOnShow: () => true },
    "@/ui/Shimmer": { Shimmer: "Shimmer" }, "./bits": { StepMark: "Mark" }, "./CrewCard": { Elapsed: "Time", useRun: () => state() },
    "./ActivityWidgets": { ThinkingBlock: "Thought" }, "./RunActivity": { StepRow: "Step" },
  }).default;
  const screen = await mount(el(Helper));
  t.after(screen.unmount);
  const tree = screen.root.root;
  assert.equal(tree.findByType("Thought").props.text, "Checking coverage");
  assert.equal(tree.findByType("Step").props.step.id, "mine");
  assert.ok(tree.findByProps({ accessibilityLabel: "Now: Reviewing tests" }));
  await act(async () => state.setState({ agents: [{ ...run.agents[0], status: "Done", result: "Passed" }], teamwork: [{ ...ask, steps: [...ask.steps, step("last", 6)] }] }));
  assert.deepEqual(tree.findAllByType("Step").map(row => row.props.step.id), ["mine", "last"]);
  assert.equal(tree.findByType("Thought").props.running, false);
  assert.equal(tree.findByType("Markdown").props.text, "Passed");
});

test("the phone pins current work separately from newest-first history until the run ends", async (t) => {
  const pushed: unknown[] = [];
  const running = { status: "Running", finished: undefined };
  const run = {
    id: "r", chatId: "c", title: "Check the build", status: "Working", time: 0,
    steps: [step("old", 1, { input: '{"command":"npm ci"}' }), step("new", 8, { ...running, input: '{"command":"npm test","description":"Testing"}' }), step("bg", 9, { ...running, background: true, label: "Watching" })],
    agents: [{ id: "h", name: "Glory", intent: "Checking logs", started: 4_000, ...running }],
    todos: [{ id: "t", title: "Check", status: "in_progress" }],
  };
  const state = create(() => ({ running: { c: run }, chats: {}, parts: {} }));
  const native = { View: "View", ScrollView: "ScrollView", StyleSheet: { hairlineWidth: 0.5 } };
  const router = { router: { push: (to: unknown) => pushed.push(to) }, useLocalSearchParams: () => ({ chatId: "c", runId: "r", stepId: "old" }) };
  const common = { "expo-router": router, "lucide-react-native": { ChevronDown: "Down", ChevronRight: "Right" }, "react-native": native, "react-native-safe-area-context": { useSafeAreaInsets: () => ({ bottom: 34 }) }, "./bits": { StepMark: "Mark" } };
  const workers = create(() => []);
  const testSpace = { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24 };
  const { default: RunActivity } = phoneModule("../src/features/chat/RunActivity", {
    "./workers": { useChatWorkers: () => workers(), activeWorkersOf: (rows) => rows.filter(row => row.status === "running"), openWorker: row => pushed.push(row) },
    ...common, "@/ui": { ...ui, space: testSpace, Sheet: "Sheet", Badge: "Badge", Label: "Label", Row: "Row", Markdown: "Markdown" },
    "@/state/hooks": { useBots: () => [{ id: "a", name: "Alfie" }], useChat: () => ({ botId: "a" }), useChatActivity: () => "talking", useWatchedChat: () => undefined, useModels: () => [] },
    "@/state/store": { useApp: state }, "@/state/chatPrefs": { useChatPrefs: () => true }, "@/state/link": {}, "@/state/models": {},
    "./useElapsedClock": { useElapsedClock: () => 12_000 }, "./useWatchedReasoning": { useWatchedReasoning() {} },
    "./ActivityWidgets": { KindIcon: "Icon", CommandCard: "Command" }, "./Aside": {}, "./AgentMessageRail": {},
    "./HelperRail": phoneModule("../src/features/chat/HelperRail", { ...common, "@/ui": ui }),
    "./TodoList": { TodoSummaryLine: "Summary", TodoList: "Tasks" },
  });
  const screen = await mount(el(RunActivity));
  t.after(screen.unmount);
  const scrollers = () => screen.root.root.findAllByType("ScrollView");
  const [pin, log] = scrollers();
  const sheet = screen.root.root.findByType("Sheet");
  assert.equal(sheet.props.scroll, false);
  assert.equal(sheet.props.contentStyle.paddingHorizontal, 0, "sheet leaves scrollers full width so the scroll bar stays in the margin");
  assert.equal(pin.props.contentContainerStyle.paddingHorizontal, testSpace.xl);
  assert.equal(log.props.contentContainerStyle.paddingHorizontal, testSpace.xl);
  assert.equal(log.props.contentContainerStyle.paddingBottom, 34 + testSpace.xxl);
  assert.equal(pin.parent, log.parent);
  assert.ok(pin.props.style.maxHeight);
  assert.equal(pin.findByType("Label").props.children, "Working now");
  assert.deepEqual(log.findAllByType("Label").map((node) => node.props.children).slice(0, 2), ["Recent activity", "Agents"]);
  const rows = pin.findAllByType("Tap");
  assert.deepEqual(rows.map((row) => row.findAllByType("T").map((text) => text.props.children)), [
    ["Testing", "Alfie", "4s"], ["Checking logs", "Glory", "8s"], ["Watching", "Alfie", "3s"],
  ]);
  await act(async () => rows[0].props.onPress());
  assert.equal(pin.findByType("Command").props.step.id, "new");
  await act(async () => rows[1].props.onPress());
  await act(async () => rows[2].props.onPress());
  assert.deepEqual(pushed, [
    { pathname: "/chat/helper", params: { chatId: "c", runId: "r", helperId: "h" } },
    { pathname: "/chat/command", params: { chatId: "c", runId: "r", stepId: "bg" } },
  ]);
  const history = log.findAllByType("T").map((node) => node.props.children);
  assert.ok(history.indexOf("Testing") >= 0 && history.indexOf("Testing") < history.indexOf("npm ci"));
  assert.equal(log.findByType("Command").props.step.id, "old", "the linked step stays open");
  assert.equal(log.findByType("Tasks").props.todos, run.todos);
  const worker = { id: "h", runId: "r", chatId: "c", status: "done" };
  await act(async () => workers.setState([worker], true));
  await act(async () => log.findByProps({ title: "Glory" }).props.onPress());
  assert.equal(pushed.at(-1), worker, "Agents opens the matching worker even after it leaves Working now");
  const idle = { ...run, steps: [], agents: [] };
  await act(async () => state.setState({ running: { c: { ...idle, reasoning: [{ id: "t", text: "**Reading results**\nDetails", started: 10_000 }] } } }));
  assert.equal(pin.findAllByType("T").some((node) => node.props.children === "Reading results"), true);
  // Opened, a thought reads from after its title: the row above it already says the title.
  await act(async () => pin.findByType("Tap").props.onPress());
  assert.deepEqual(pin.findAllByType("Markdown").map((node) => node.props.text), ["Details"]);
  await act(async () => log.findByProps({ accessibilityLabel: "Thought: Details. Show the whole thought" }).props.onPress());
  assert.deepEqual(log.findAllByType("Markdown").map((node) => node.props.text), ["Details"], "the same in the history under it");
  await act(async () => state.setState({ running: { c: idle } }));
  assert.equal(pin.findAllByType("T").some((node) => node.props.children === "Replying…"), true);
  await act(async () => state.setState({ running: { c: { ...run, finished: 12_000 } } }));
  assert.equal(scrollers().length, 1, "even a stale Working snapshot with an end time has no pin");
  assert.equal(scrollers()[0].findByType("Command").props.step.id, "old");
  assert.ok(!scrollers()[0].findAllByType("Label").some((node) => node.props.children === "Recent activity"), "a finished turn is one list, so nothing names it");
});

test("a covered conversation releases its reasoning and the focused sheet can read its own", async (t) => {
  const focus = create(() => true);
  const active = create(() => true);
  const calls: string[] = [];
  const { useWatchedReasoning } = phoneModule("../src/features/chat/useWatchedReasoning", {
    "expo-router": { useIsFocused: () => focus((shown) => shown) },
    "@/state/useAppActive": { useAppActive: (enabled) => active((front) => enabled && front) },
    "@/state/link": { watchReasoning(id) { calls.push("open " + id); return () => calls.push("close " + id); } },
  });
  function Reader({ chat }) { useWatchedReasoning(chat, true); return null; }
  const screen = await mount(el(Reader, { chat: "conversation" }));
  t.after(screen.unmount);
  await act(async () => focus.setState(false, true));
  await act(async () => screen.root.update(el(Reader, { chat: "sheet" })));
  assert.deepEqual(calls, ["open conversation", "close conversation"]);
  await act(async () => focus.setState(true, true));
  await act(async () => active.setState(false, true));
  assert.deepEqual(calls, ["open conversation", "close conversation", "open sheet", "close sheet"]);
});
