// Phone interim updates with MEDIA: attachments:
// - TurnText / Aside (inline in chat & expanded fold) must resolve MEDIA: and render InlineMedia instead of raw MEDIA:/path text.
// - RunActivity (activity sheet) must also resolve MEDIA: in interim updates (both while Working and after Completed).
// - Unknown paths stay raw text; known paths render InlineMedia once without the raw MEDIA: line.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, act, createElement as el } from "react";
import type { Artifact, Message, Run } from "../src/link/types";
import { messageParts, mediaOf, linkedSpans } from "../src/features/artifacts/logic";
import { detectPaths } from "../src/features/chat/paths";
import { chatTimeline } from "../src/features/chat/turn";
import { foldStory } from "../src/features/chat/fold";
import { mount, phoneModule } from "./render-phone";

const native = { Animated: { View: "Arc" }, Text: "Text", View: "View", StyleSheet: { hairlineWidth: 0.5 }, Platform: { OS: "ios" }, ActivityIndicator: "ActivityIndicator" };
const theme = { colors: { ink: "ink", ink2: "ink2", muted: "muted", faint: "faint", line: "line", lineStrong: "lineStrong", accent: "accent", accentText: "accentText", danger: "danger", warning: "warning", success: "success", sunken: "sunken" }, type: { body: {}, callout: {}, footnote: {}, subhead: {}, mono: {}, title3: {} } };
const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24, huge: 32 };

const knownShot: Artifact = {
  id: "art-shot",
  botId: "pip",
  chatId: "chat-1",
  path: "/opt/data/files/pip/shot.png",
  name: "shot.png",
  kind: "image",
  mime: "image/png",
  size: 2048,
  time: 1000,
  source: "media",
};
const knownPdf: Artifact = {
  id: "art-pdf",
  botId: "pip",
  chatId: "chat-1",
  path: "/opt/data/files/pip/report.pdf",
  name: "report.pdf",
  kind: "file",
  mime: "application/pdf",
  size: 4096,
  time: 1000,
  source: "media",
};

const knownMacShot: Artifact = {
  id: "art-mac-shot",
  botId: "pip",
  chatId: "chat-1",
  path: "/Users/gordieai/Library/Application Support/Botkins/data/files/04104688/botkins-a2ui-desktop.png",
  name: "botkins-a2ui-desktop.png",
  kind: "image",
  mime: "image/png",
  size: 472000,
  time: 1000,
  source: "media",
};

const knownByChat: Record<string, Record<string, Artifact | null>> = {
  "chat-1": {
    [knownShot.path]: knownShot,
    [knownPdf.path]: knownPdf,
    [knownMacShot.path]: knownMacShot,
    "/tmp/secret.txt": null,
  },
};

function fakeUseMessageLinks(chatId: string, text: string, active: boolean) {
  if (!active || !chatId || !text) return { media: [] };
  const spans = detectPaths(text);
  const known = knownByChat[chatId];
  const resolved = linkedSpans(spans, known);
  if (!resolved.length) return { media: [] };
  const media = mediaOf(spans, known);
  return {
    paths: {
      has: (p: string) => Boolean(known?.[p]),
      find: (part: string) => detectPaths(part).filter((s) => Boolean(known?.[s.path])),
      open: () => {},
    },
    media,
    ...(media.length > 0 && { parts: messageParts(text, spans, known) }),
  };
}

const prefs = {
  useChatPrefs: (sel: (p: { thinking: string; updates: boolean; markdown: boolean }) => unknown) =>
    sel({ work: "full", updates: true, markdown: true }),
};
const uiStub = {
  BotAvatar: "BotAvatar",
  Badge: "Badge",
  EmptyState: "EmptyState",
  Group: "Group",
  Label: "Label",
  Markdown: "Markdown",
  Row: "Row",
  Sheet: "Sheet",
  T: "T",
  Tap: "Tap",
  space,
  tint: (hex: string) => hex,
  useTheme: () => theme,
};
const artifactBitsStub = {
  InlineMedia: "InlineMedia",
};
const artifactDataStub = {
  useMessageLinks: fakeUseMessageLinks,
};

const { Aside, UpdateBody } = phoneModule("../src/features/chat/Aside", {
  "react-native": native,
  "react-native-svg": { __esModule: true, default: "Svg", Circle: "Circle", Path: "Path" },
  "@/state/chatPrefs": prefs,
  "@/ui": uiStub,
  "@/ui/Shimmer": { Shimmer: "Shimmer" },
  "@/ui/chatMotion": { ChatPhase: createContext(null), ChatLoop: createContext(null) },
  "@/features/artifacts/data": artifactDataStub,
  "@/features/artifacts/ArtifactBits": artifactBitsStub,
  "./bits": { plainPreview: (s: string) => s },
  "./useElapsedClock": { useElapsedClock: () => 0 },
  "./fold": { WORK_FACE: 22 },
});

const { TurnText } = phoneModule("../src/features/chat/LiveTurn", {
  "./AnswerText": { AnswerText: "Markdown" },
  "react-native": native,
  "@/state/chatPrefs": prefs,
  "@/state/prefs": { usePrefs: (sel: (p: { agentMessages: string; agentBubbleColor: string }) => unknown) => sel({ agentMessages: "canvas", agentBubbleColor: "theme" }) },
  "@/state/hooks": { useChatActivity: () => "talking", activityLabel: () => "Working" },
  "@/state/store": { useApp: (sel: (s: Record<string, unknown>) => unknown) => sel({ parts: {}, texts: {}, running: {} }) },
  "@/ui": uiStub,
  "./Aside": { Aside },
  "./liveDisplay": { liveTurnDisplay: () => ({ stream: "" }) },
  "./LiveThought": { LiveThought: "LiveThought" },
  "./turn": { resolveLiveBody: () => ({ text: "", thinking: "" }), segmentThinking: () => "" },
});

const longUpdate = [
  "I checked how checkout calculates the total before and after applying the coupon.",
  "",
  "The first purchase applies it once. A renewal currently applies the same coupon twice.",
  "",
  "I am checking the renewal path next, including the case where a customer changes plans.",
].join("\n");

test("a long inline update displays every paragraph without a message-level toggle", async (t) => {
  const screen = await mount(el(TurnText, { chatId: "chat-1", item: { kind: "text", key: "i1", text: longUpdate } }));
  t.after(screen.unmount);
  const body = screen.root.root.findByType("Markdown" as never);
  assert.equal(body.props.text, longUpdate);
  assert.equal(body.props.foldCode, false);
  assert.equal(screen.root.root.findAllByType("Tap" as never).length, 0);
});

test("mobile TurnText and Aside render InlineMedia for known MEDIA: in interim updates (during and after a run) and keep unknown paths as text", async (t) => {
  const interimText = [
    "Here is the screenshot:",
    `MEDIA:${knownShot.path}`,
    `MEDIA:${knownPdf.path}`,
    "MEDIA:/tmp/secret.txt",
  ].join("\n");

  const ask: Message = { role: "user", text: "Capture it", runId: "r1", time: 100 };
  const interim: Message = { role: "assistant", text: interimText, runId: "r1", time: 200, interim: true };
  const reply: Message = { role: "assistant", text: "Finished.", runId: "r1", time: 500 };
  const liveRun: Run = { id: "r1", chatId: "chat-1", title: "Capture", status: "Working", time: 100, steps: [{ id: "s1", name: "bash", label: "run", status: "Running", started: 250 }] };
  const doneRun: Run = { ...liveRun, status: "Completed", finished: 500, steps: [{ ...liveRun.steps![0]!, status: "Done", finished: 400 }] };

  const during = chatTimeline({
    messages: [ask, interim],
    from: 0,
    runs: {},
    running: liveRun,
    live: { stream: "" },
    timeline: true,
    group: false,
    prefs: { work: "full", updates: true },
  });
  const liveTextItem = during.find((item) => item.kind === "text");
  assert.ok(liveTextItem && liveTextItem.kind === "text", "timeline emits a text item for interim update during Working");

  const screenLive = await mount(el(TurnText, { chatId: "chat-1", item: liveTextItem }));
  t.after(screenLive.unmount);

  const mediaNodes = screenLive.root.root.findAllByType("InlineMedia" as never);
  assert.deepEqual(
    mediaNodes.map((n) => n.props.artifact.id),
    ["art-shot", "art-pdf"],
    "TurnText renders InlineMedia for both image and non-image MEDIA: attachments during a Working run",
  );
  const mdTexts = screenLive.root.root.findAllByType("Markdown" as never).map((n) => String(n.props.text));
  assert.ok(mdTexts.some((txt) => txt.includes("Here is the screenshot:")));
  assert.ok(mdTexts.every((txt) => !txt.includes(knownShot.path) && !txt.includes(knownPdf.path)), "raw MEDIA: lines for known files are stripped");
  assert.ok(mdTexts.some((txt) => txt.includes("MEDIA:/tmp/secret.txt")), "unknown MEDIA: path stays raw text");

  for (const work of ["lines", "full", "off"] as const) {
    const newer = { ...interim, text: "Checking the capture.", time: 300 };
    const chart = { ...interim, text: "MEDIA:/tmp/chart.png", time: 350 };
    const next = chatTimeline({
      messages: [ask, interim, newer, chart], from: 0, runs: {}, running: liveRun,
      live: { stream: "" }, timeline: true, group: false, prefs: { work, updates: true },
    });
    assert.deepEqual(next.flatMap(item => item.kind === "text" ? [item.text] : []), work === "off" ? [] : [newer.text]);
    const files = next.flatMap(item => item.kind === "message" && item.key.startsWith("im") ? [item.message.text] : []);
    assert.equal(files.length, 2);
    assert.ok(files[0].includes(knownShot.path) && files[0].includes(knownPdf.path));
    assert.ok(files[1].includes("/tmp/chart.png"));
    const status = next.find(item => item.kind === "live");
    if (work !== "off") assert.deepEqual(status?.updates?.map(note => note.text), ["Here is the screenshot:"]);
  }

  // After the run completes, its work folds to the turn's line; the attachments stay in the chat as a row of their own.
  const after = chatTimeline({
    messages: [ask, interim, reply],
    from: 0,
    runs: { r1: doneRun },
    running: null,
    timeline: true,
    group: false,
    prefs: { work: "full", updates: true },
  });
  assert.equal(after.some((item) => item.kind === "text"), false, "the update itself is in the turn's line");
  const surfaced = after.find((item) => item.kind === "message" && item.key.startsWith("im"));
  assert.ok(surfaced && surfaced.kind === "message", "the update's attachments are a message row in the chat");
  assert.ok(surfaced.message.text.includes(knownShot.path) && surfaced.message.text.includes(knownPdf.path));
  // Opened, the turn's line says what the bot wrote without the MEDIA: lines its row already shows.
  const fold = after.find((item) => item.kind === "fold");
  assert.ok(fold && fold.kind === "fold");
  const said = foldStory(fold.entries).find((line) => line.kind === "said");
  assert.ok(said && said.kind === "said");
  assert.equal(said.text, "Here is the screenshot:");
});

test("mobile TurnText renders InlineMedia for macOS Application Support MEDIA: path with spaces in interim updates", async (t) => {
  const interimText = `Screenshot ready:\nMEDIA: ${knownMacShot.path}`;
  const ask: Message = { role: "user", text: "Capture on Mac", runId: "r-mac", time: 100 };
  const interim: Message = { role: "assistant", text: interimText, runId: "r-mac", time: 200, interim: true };
  const liveRun: Run = { id: "r-mac", chatId: "chat-1", title: "Capture", status: "Working", time: 100, steps: [{ id: "s1", name: "bash", label: "run", status: "Running", started: 250 }] };

  const during = chatTimeline({
    messages: [ask, interim],
    from: 0,
    runs: {},
    running: liveRun,
    live: { stream: "" },
    timeline: true,
    group: false,
    prefs: { work: "full", updates: true },
  });
  const liveTextItem = during.find((item) => item.kind === "text");
  assert.ok(liveTextItem && liveTextItem.kind === "text");

  const screenLive = await mount(el(TurnText, { chatId: "chat-1", item: liveTextItem }));
  t.after(screenLive.unmount);

  const mediaNodes = screenLive.root.root.findAllByType("InlineMedia" as never);
  assert.deepEqual(
    mediaNodes.map((n) => n.props.artifact.id),
    ["art-mac-shot"],
    "TurnText renders InlineMedia for macOS Application Support path with spaces in interim update",
  );
  const mdTexts = screenLive.root.root.findAllByType("Markdown" as never).map((n) => String(n.props.text));
  assert.ok(mdTexts.every((txt) => !txt.includes("MEDIA:") && !txt.includes("Application Support")), "raw MEDIA: line with spaces is stripped");
});

test("mobile RunActivity sheet renders InlineMedia for MEDIA: in interim updates (during and after a run)", async (t) => {
  const interimText = `Update with chart:\nMEDIA:${knownShot.path}`;
  const liveRun: Run = { id: "r1", chatId: "chat-1", title: "Chart", status: "Working", time: 100, steps: [{ id: "s1", name: "bash", label: "plot", status: "Running", started: 250 }] };
  let activeRun: Run = liveRun;
  const messages: Message[] = [
    { role: "user", text: "Plot", runId: "r1", time: 100 },
    { role: "assistant", text: interimText, runId: "r1", time: 200, interim: true },
  ];

  let requested: string | undefined = "r1";
  let pending = false;
  const { default: RunActivity } = phoneModule("../src/features/chat/RunActivity", {
    "./workers": { useChatWorkers: () => [], activeWorkersOf: (rows) => rows },
    "./useElapsedClock": { useElapsedClock: () => 0 },
    "./AgentMessageRail": { AgentMessageRail: "AgentMessageRail" },
    "react-native": { ...native, ScrollView: "ScrollView" },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ bottom: 0 }) },
    "expo-router": { router: { push: () => {} }, useLocalSearchParams: () => ({ chatId: "chat-1", runId: requested }) },
    "lucide-react-native": { ChevronDown: "ChevronDown", ChevronRight: "ChevronRight", CircleDashed: "CircleDashed", MessageCircle: "MessageCircle" },
    "@/state/chatPrefs": prefs,
    "@/state/hooks": { useBots: () => [], useChat: () => undefined, useChatActivity: () => "working", useModels: () => [], useWatchedChat: () => ({ messages }) },
    "@/state/link": { api: {} },
    "@/state/models": { modelName: (m: string) => m },
    "@/state/store": {
      useApp: (sel: (s: Record<string, unknown>) => unknown) =>
        sel({
          chats: { "chat-1": { runs: { r1: activeRun } } },
          parts: { live: { streams: { "chat-1": "" } } },
          running: { "chat-1": !pending && activeRun.status === "Working" ? activeRun : null },
        }),
    },
    "@/state/time": { compactNumber: String, duration: String },
    "@/ui": uiStub,
    "./Aside": { UpdateBody },
    "./useWatchedReasoning": { useWatchedReasoning: () => {} },
    "./ActivityWidgets": { CommandCard: "CommandCard", DiffCard: "DiffCard", KindIcon: "KindIcon", StepDetailView: "StepDetailView" },
    "./TodoList": { TodoList: "TodoList", TodoSummaryLine: "TodoSummaryLine" },
    "./bits": { StepMark: "StepMark" },
    "./HelperRail": { commandSheet: () => "", helperSheet: () => "" },
  });

  const liveSheet = await mount(el(RunActivity));
  t.after(liveSheet.unmount);
  assert.deepEqual(
    liveSheet.root.root.findAllByType("InlineMedia" as never).map((n) => n.props.artifact.id),
    ["art-shot"],
    "RunActivity renders InlineMedia for interim update MEDIA: while Working",
  );
  assert.ok(
    liveSheet.root.root.findAllByType("Markdown" as never).every((n) => !String(n.props.text).includes(knownShot.path)),
    "RunActivity strips raw MEDIA: line when resolved",
  );

  requested = undefined;
  pending = true;
  const early = await mount(el(RunActivity));
  t.after(early.unmount);
  assert.equal(early.root.root.findAllByType("InlineMedia" as never).length, 0, "a stream-only tap never opens stale activity");
  pending = false;
  await act(() => early.root.update(el(RunActivity)));
  assert.equal(early.root.root.findAllByType("InlineMedia" as never).length, 1, "the open sheet follows the incoming run");
  requested = "r1";
  activeRun = { ...liveRun, status: "Completed", finished: 500, steps: [{ ...liveRun.steps![0]!, status: "Done", finished: 400 }] };
  const doneSheet = await mount(el(RunActivity));
  t.after(doneSheet.unmount);
  assert.deepEqual(
    doneSheet.root.root.findAllByType("InlineMedia" as never).map((n) => n.props.artifact.id),
    ["art-shot"],
    "RunActivity renders InlineMedia for interim update MEDIA: after Completed",
  );
});
