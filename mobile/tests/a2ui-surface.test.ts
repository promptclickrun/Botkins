// Mobile A2uiSurface renderer tests (React Compiler enabled via render-phone harness).
// Covers Basic Catalog rendering, data-model binding + user edits, action dispatch with sendDataModel,
// unsupported controls, unsafe URL blocking, and dispatched/dismissed states.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { act, createContext, createElement as el, type Context } from "react";
import { bindGroupCard, groupReceipt, groupSurface, requestSurface, type Group, type GroupBinding } from "../../desktop/src/shared/interactionGroup";
import { taskSurface, workflowSurface } from "../../desktop/src/shared/messageSurfaces";
import { proactiveSurface } from "../../desktop/src/shared/proactiveCard";
import { appSurface, projectSurface, statusSurface } from "../../desktop/src/shared/statusSurface";
import type { A2uiSurface as A2uiSurfaceData } from "../src/link/types";
import { mount, phoneModule } from "./render-phone";
import { decisionKit } from "./decision-kit";
import { messageViews } from "./message-views";
import type { TimelineInput } from "../src/features/chat/turn";
import { createFeedTimeline } from "../src/features/chat/feedTimeline";
import { findSpills, layoutBoxes } from "./yoga-layout";
import { handleChatA2uiAction } from "../../desktop/desktop/a2ui-host.mjs";
import { setDataAtPointer, validateSurfaceTree } from "../link-host/a2ui.mjs";
import { legacyCard, panelSurface, panelText, quickReplies } from "../../desktop/src/shared/legacyCard";

type Calls = {
  linkReview?: () => Promise<unknown>;
  external?: (url: string) => Promise<void>;
  actions: unknown[][];
  functions: unknown[][];
  patches: unknown[][];
  openedLinks: string[];
  openedChats: string[];
  openedSpaces: Array<{ spaceId: string; panelKey?: string }>;
  audioPlays: string[];
  audioPauses: number;
  copied: string[];
  toasts: Array<{ message: string; tone?: string }>;
  haptics: string[];
};

function makeCalls(): Calls {
  return {
    actions: [],
    functions: [],
    patches: [],
    openedLinks: [],
    openedChats: [],
    openedSpaces: [],
    audioPlays: [],
    audioPauses: 0,
    copied: [],
    toasts: [],
    haptics: [],
  };
}

type UrlPolicy = { sanitize: (url: string, context: "navigation" | "media" | "embed") => string | null };
type UrlBlockedIssue = { code: "URL_BLOCKED"; severity: "warning" | "error"; context: string; message: string };

let windowSize = { width: 390, height: 844 };
/** What every bot is doing now. */
let botActivity = "idle";
/** Who looks at a card, and whether its computer can close one. */
let cardPerson = { closes: false, member: false, online: true };

function loadSurface(
  calls: Calls,
  mockSpaces: Array<{ id: string; name?: string; builtin?: string; mine?: boolean; can?: string | null }> = [
    { id: "s_mf5nguxqz5", name: "Today", builtin: "today", mine: true, can: "own" },
    { id: "s_team", name: "Launch Ops", mine: false, can: "view" },
    { id: "s_secret", name: "Private Vault", mine: false, can: null },
  ],
  wallet?: { ui: Record<string, unknown>; panel: unknown; send: (context: unknown) => Promise<unknown> },
  plan?: Record<string, unknown>,
  playersAvailable = true,
  platform: "ios" | "android" = "ios",
) {
  const iconStubs = new Proxy(
    {},
    {
      get: (_t, prop) => String(prop),
    },
  );
  return phoneModule("../src/features/chat/A2uiSurface", {
    "./RequestPanel": { DecisionFields: "DecisionFields" },
    "./WalletPanel": wallet?.panel ?? { WalletPanel: "WalletPanel" },
    "./PlanReview": plan ?? {},
    "lucide-react-native": iconStubs,
    "expo-blur": {
      BlurView: "BlurView",
    },
    "expo-clipboard": {
      setStringAsync: async (text: string) => {
        calls.copied.push(text);
        return true;
      },
    },
    "@/state/store": {
      showToast: (message: string, tone?: string) => calls.toasts.push({ message, tone }),
    },
    "react-native-svg": {
      default: "Svg",
      Svg: "Svg",
      Circle: "Circle",
      Line: "Line",
      Polyline: "Polyline",
    },
    "react-native-webview": {
      WebView: playersAvailable ? "WebView" : null,
    },
    "@/features/voice/native": {
      audioModule: () => playersAvailable && ({
        createAudioPlayer: ({ uri }: { uri: string }) => ({
          play: () => calls.audioPlays.push(uri),
          pause: () => {
            calls.audioPauses++;
          },
          remove: () => {},
        }),
      }),
    },
    "react-native": {
      Platform: { OS: platform },
      Image: "Image",
      Linking: { openURL: (url: string) => calls.external?.(url) },
      Modal: "Modal",
      ScrollView: "ScrollView",
      StyleSheet: { hairlineWidth: 1, absoluteFill: { position: "absolute", inset: 0 } },
      Switch: "Switch",
      TextInput: "TextInput",
      View: "View",
      useWindowDimensions: () => windowSize,
    },
    "@/state/hooks": {
      useBotActivity: () => botActivity,
      useBots: () => [
        { id: "bot-alfie", name: "Alfie", role: "Chief of Staff" },
        { id: "bot-gordie", name: "Gordie", role: "Household" },
      ],
      usePart: (key: string) => (key === "spaces" ? mockSpaces : undefined),
      useHostCapability: (name: string) => name === "card-dismiss-v1" && cardPerson.closes,
      useHostMember: () => cardPerson.member,
      useOnline: () => cardPerson.online,
    },
    "@/state/link": {
      walletActions: () => wallet?.send,
      chatA2uiAction: (...args: unknown[]) => {
        calls.actions.push(args);
        if (calls.linkReview) return calls.linkReview();
        return Promise.resolve({ ok: true, idempotent: false, actionId: "a1", route: "bot", surface: {} });
      },
      chatA2uiFunction: (...args: unknown[]) => {
        calls.functions.push(args);
        return Promise.resolve({ ok: true, idempotent: false, kind: "callAgentFunction", functionCallId: "f1" });
      },
      chatA2uiPatchData: (...args: unknown[]) => {
        calls.patches.push(args);
        return Promise.resolve({ ok: true, surfaceId: "s1", dataModel: {}, updatedAt: Date.now(), surface: {} });
      },
    },
    "@/ui/LinkHold": {
      openLink: (url: string) => calls.openedLinks.push(url),
    },
    "@/ui": {
      FullTextScale: phoneModule("../src/ui/Text", { "react-native": {}, "./theme": {} }).FullTextScale,
      Markdown: "Markdown",
      Badge: "Badge",
      ...decisionKit(),
      BotAvatar: "BotAvatar",
      Button: "Button",
      haptic: {
        tap: () => calls.haptics.push("tap"),
        success: () => calls.haptics.push("success"),
      },
      T: "T",
      Tap: "Tap",
      radius: { sm: 8, md: 12, lg: 14 },
      space: { xs: 4, sm: 8, md: 12, lg: 16 },
      useTheme: () => ({
        dark: true,
        colors: {
          ink: "#ffffff",
          surface: "#1a1a1a",
          sunken: "#111111",
          line: "#333333",
          accent: "#3b82f6",
          onAccent: "#ffffff",
          warning: "#f59e0b",
          muted: "#888888",
          danger: "#ef4444",
        },
      }),
      ...wallet?.ui,
    },
    "./navigate": {
      openChat: (id: string) => calls.openedChats.push(id),
      openSpace: (spaceId: string, panelKey?: string) => calls.openedSpaces.push({ spaceId, panelKey }),
    },
  }, platform) as {
    pendingDecision: (surface: A2uiSurfaceData) => boolean;
    LiveCardIds: Context<ReadonlySet<string> | null>;
    pendingPurchase: (surface: A2uiSurfaceData) => boolean;
    A2uiSurface: (props: {
      panel?: "markdown" | "label";
      decision?: GroupBinding & { request: { id: string } };
      liveReview?: { open: boolean; close: () => void };
      workingRow?: boolean;
      chatId: string;
      surface: A2uiSurfaceData;
      rich: boolean;
      inChat?: boolean;
      localContent?: { id: string; children: import("react").ReactNode };
      spaces?: Array<{ id: string; name?: string; builtin?: string; mine?: boolean; can?: string | null }>;
      onOpenChat?: (chatId: string) => void;
      onOpenSpace?: (spaceId: string, panelKey?: string) => void;
      urlPolicy?: UrlPolicy;
      onUrlBlocked?: (issue: UrlBlockedIssue) => void;
    }) => ReturnType<typeof el>;
  };
}

test("plan review keeps all controls outside the scroll view and hands the edited revision back once", async t => {
  const events: string[] = [];
  const drafts = new Map<string, string>();
  let online = true;
  let scope = "test";
  let available = 250;
  const reveals: number[][] = [];
  const frame = globalThis.requestAnimationFrame;
  const cancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = callback => { callback(0); return 1; };
  globalThis.cancelAnimationFrame = () => {};
  t.after(() => { globalThis.requestAnimationFrame = frame; globalThis.cancelAnimationFrame = cancel; });
  let discard: (() => void) | undefined;
  const body = "# Draft\n\n## First\nReview the draft.";
  let markdown = body;
  let revision = 1;
  let accepted = false;
  let work: "active" | "paused" | "done" = "active";
  const plan = phoneModule("../src/features/chat/PlanReview", {
    "react-native": { View: "View", ScrollView: "ScrollView", Modal: "Modal", TextInput: "TextInput", StyleSheet: { create: (x: object) => x },
      Alert: { alert: (_: string, __: string, actions: { onPress?: () => void }[]) => { discard = actions[1].onPress; } } },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
    "lucide-react-native": new Proxy({}, { get: (_, k) => String(k) }),
    "./PlanDocument.dom": { __esModule: true, default: "Document" }, "./ChatGoalSheet": { goalColor: () => "blue" }, "@/state/files": {},
    "@/state/store": { useApp: { getState: () => ({ synced: true }) }, showToast: assert.fail },
    "@/state/planDrafts": { planDraft: (...args: unknown[]) => {
      const key = JSON.stringify(args);
      return { read: () => drafts.get(key), write: (value?: string) => value === undefined ? drafts.delete(key) : drafts.set(key, value) };
    } },
    "@/state/link": { chatPlanAction: async (serverId: string, id: string, event: { name: string; surfaceId: string; context: { revision: number; feedback?: string }; dataModel?: { markdown: string } }) => {
      assert.equal(serverId, "one");
      assert.equal(id, "chat");
      assert.equal(event.context.revision, revision);
      events.push(event.name);
      if (event.name === "plan_save") { markdown = event.dataModel!.markdown; revision++; }
      if (event.name === "plan_change") { assert.equal(event.context.feedback, "Include phones"); revision++; }
      if (event.name === "plan_accept") accepted = true;
      return { route: "plan", surface: { surfaceId: event.surfaceId }, planDocument: { markdown, revision, accepted, editable: !accepted } };
    } },
    "@/ui": { ...decisionKit(), View: "View", Tap: "Tap", T: "T", Button: "Button", IconButton: "IconButton", space: { md: 12 }, radius: {}, useTheme: () => ({ colors: {}, type: { body: { fontSize: 16 } } }) },
  });
  const { A2uiSurface } = loadSurface(makeCalls(), undefined, undefined, plan);
  const draw = () => {
    const surface: A2uiSurfaceData = { ...makeSurface(), hostPlan: { title: "Draft", sections: Array.from({ length: 18 }, (_, i) => `Part ${i + 1}`), revision, status: accepted ? work : "draft" } };
    return el(plan.PlanReaderHost, { chatId: "chat", serverId: "one", scope, owner: true, online, available, reveal: (top: number, bottom: number) => reveals.push([top, bottom]) },
      el(A2uiSurface, { chatId: "chat", surface, rich: true }),
      accepted && el(plan.PlanButton, { plan: { surfaceId: surface.surfaceId, revision, status: work }, top: 8 }));
  };
  type Measure = (x: number, y: number, width: number, height: number) => void;
  const screen = await mount(draw(), { createNodeMock(element) {
    if (element.type === "ScrollView") return { scrollToEnd() {} };
    if (element.type === "TextInput") return { isFocused: () => true, measureInWindow: (cb: Measure) => cb(0, 410, 220, 80) };
    if (element.type === "View") return { measureInWindow: (cb: Measure) => cb(0, 510, 260, 52) };
    return null;
  } });
  t.after(screen.unmount);
  let tree = screen.root.root;
  const find = (label: string) => tree.findByProps({ accessibilityLabel: label });
  const press = (label: string) => act(async () => { find(label).props.onPress(); });
  const pinned = (names: string[]) => {
    const scroll = tree.findByType("ScrollView" as never);
    assert.equal(scroll.props.style.maxHeight, 106);
    for (const name of names) {
      assert.ok(find(name));
      assert.equal(scroll.findAllByProps({ accessibilityLabel: name }).length, 0);
    }
  };
  pinned(["Read Plan", "Change", "Accept"]);
  await press("Read Part 8");
  const document = () => tree.findByType("Document" as never);
  const source = () => JSON.parse(decodeURIComponent(document().props.source));
  assert.equal(document().props.section, 7);
  await act(async () => document().props.onReady());
  await act(async () => tree.findByProps({ title: "Edit" }).props.onPress());
  await act(async () => document().props.onDraft(body + " Added."));
  scope = "other fork";
  await act(async () => screen.root.update(draw()));
  assert.equal(tree.findAllByType("Document" as never).length, 0);
  await press("Read Plan");
  assert.equal(source().recovery, undefined);
  scope = "test";
  await act(async () => screen.root.update(draw()));
  await press("Read Plan");
  assert.equal(source().recovery, body + " Added.");
  assert.equal(document().props.editing, true);
  await act(async () => document().props.onReady());
  online = false;
  await act(async () => screen.root.update(draw()));
  assert.equal(tree.findByProps({ title: "Save" }).props.disabled, true);
  await act(async () => document().props.onRequest("close", body + " Added.", true));
  assert.ok(discard);
  assert.equal(drafts.size, 1);
  online = true;
  await act(async () => screen.root.update(draw()));
  await act(async () => document().props.onRequest("save", body + " Added.", true));
  assert.equal(drafts.size, 0);
  assert.equal(source().markdown, body + " Added.");
  await act(async () => document().props.onReady());
  await act(async () => tree.findByProps({ title: "Edit" }).props.onPress());
  await act(async () => document().props.onDraft("unsaved"));
  await act(async () => document().props.onRequest("close", "unsaved", true));
  await act(async () => discard?.());
  assert.equal(drafts.size, 0);
  assert.equal(tree.findAllByType("Document" as never).length, 0);
  await act(async () => screen.root.update(draw()));
  await press("Change");
  pinned(["Read Plan", "Cancel", "Submit"]);
  const beforeKeyboard = reveals.length;
  available = 210;
  await act(async () => screen.root.update(draw()));
  assert.equal(reveals.length, beforeKeyboard + 1);
  assert.deepEqual(reveals.at(-1), [410, 574], "the chat reveals the focused input through the entire footer");
  assert.equal(find("Submit").props.disabled, true);
  const field = tree.findByType("ScrollView" as never).findByProps({ accessibilityLabel: "Additional context" });
  await act(async () => field.props.onChangeText("Include phones"));
  await press("Cancel");
  await press("Change");
  assert.equal(find("Additional context").props.value, "Include phones");
  await act(async () => find("Additional context").props.onChangeText("Include phones "));
  await act(async () => screen.root.update(el("View")));
  await act(async () => screen.root.update(draw()));
  tree = screen.root.root;
  await press("Change");
  assert.equal(find("Additional context").props.value, "Include phones ");
  await press("Submit");
  assert.equal(drafts.size, 0);
  await act(async () => screen.root.update(draw()));
  await act(async () => { const accept = find("Accept").props.onPress; accept(); accept(); });
  await act(async () => screen.root.update(draw()));
  assert.equal(tree.findAllByProps({ accessibilityLabel: "Accept" }).length, 0);
  await act(async () => tree.findByProps({ label: "Read accepted plan. Working from this plan" }).props.onPress());
  assert.equal(source().markdown, body + " Added.");
  await act(async () => document().props.onReady());
  assert.equal(tree.findByProps({ title: "Edit" }).props.disabled, true);
  await act(async () => tree.findByProps({ label: "Close plan" }).props.onPress());
  work = "paused";
  await act(async () => screen.root.update(draw()));
  assert.ok(tree.findByProps({ label: "Read accepted plan. Work paused" }));
  work = "done";
  await act(async () => screen.root.update(draw()));
  assert.equal(tree.findAllByType("IconButton" as never).length, 0);
  await press("Read Plan");
  assert.equal(source().markdown, body + " Added.");
  assert.deepEqual(events, ["plan_read", "plan_read", "plan_read", "plan_save", "plan_change", "plan_accept", "plan_read", "plan_read"]);
});

test("a mixed group routes the ordered catalog cards to staged controls without A2UI actions", async t => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);
  const group: Group = { groupId: "g", revision: 2, items: [
    { id: "permission", kind: "permission", title: "Send file?" },
    { id: "question", kind: "question", title: "Which file?", choices: ["One", "Two"] },
  ] };
  const surface = groupSurface(group);
  const changes: unknown[] = [];
  const decision = { mode: "group" as const, request: { id: "g" }, group, busy: false,
    draft: { '["question",""]': { picked: ["One"] } }, edit: () => assert.fail(), sync: (change: unknown) => changes.push(change) };
  const screen = await mount(el(A2uiSurface, { chatId: "test", surface, rich: true, decision }));
  t.after(screen.unmount);
  const cards = () => screen.root.root.findAllByType("DecisionFields" as never);
  assert.deepEqual(cards().map(node => node.props.item.id), ["permission", "question"]);
  const question = cards()[1].props.fields[0];
  assert.deepEqual(question.picked, ["One"]);
  question.choose("Two");
  assert.deepEqual(changes, [{ action: "draftGroup", groupId: "g", revision: 2, requestId: "question", stepId: "", indices: [1], skipped: false }]);
  const mismatched = { ...surface, components: surface.components.map(c => c.id === "request_0" ? { ...c, component: "QuestionCard" } : c) };
  await act(async () => screen.root.update(el(A2uiSurface, { chatId: "test", surface: mismatched, rich: true, decision })));
  assert.deepEqual(cards().map(node => node.props.item.id), ["question"]);
  assert.deepEqual(calls.actions, []);
});

test("board titles retain heading semantics and only the panel binding interprets Markdown", async t => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);
  const screen = await mount(el(A2uiSurface, { chatId: "", rich: true, panel: "label", surface: panelText("New notes", "h3") }));
  t.after(screen.unmount);
  const tree = screen.root.root;
  assert.equal(tree.findByType("T" as never).props.accessibilityRole, "header");
  const surface = panelSurface({ type: "markdown", text: "**Details**" });
  await act(async () => screen.root.update(el(A2uiSurface, { chatId: "", rich: true, panel: "markdown", surface })));
  assert.equal(tree.findByType("Markdown" as never).props.text, "**Details**");
  await act(async () => screen.root.update(el(A2uiSurface, { chatId: "demo", rich: true, surface })));
  assert.equal(tree.findAllByType("Markdown" as never).length, 0);
  assert.equal(calls.actions.length, 0);
});

test("message rows never resolve implied external media but preserve trusted task links", async t => {
  const requests: unknown[][] = [];
  const incoming: any[] = [];
  const tasks: any[] = [];
  const { MessageRow } = messageViews({
    "react-native": { View: "View", StyleSheet: { hairlineWidth: 1 } }, "expo-router": {}, "react-native-reanimated": {}, "lucide-react-native": {},
    "@/state/hooks": {}, "@/state/unified": {}, "@/state/link": {}, "@/state/store": {}, "@/features/bots/AlertActions": {}, "./A2uiSurface": {},
    "@/features/artifacts/data": { useMessageLinks: (...args: unknown[]) => { requests.push(args); return { media: [{ id: "resolved", path: "/work/sample.png" }], paths: { has: () => true } }; }, useMessageAttachments: () => ({}) },
    "./agentRailModel": { isAgentMessage: (message: any) => !!message.from, isAnswerReceipt: () => false },
    "./IncomingAgentMessage": { IncomingAgentMessage: (props: any) => { incoming.push(props); return el("View"); } },
    "./TaskMessageCard": { TaskMessageCard: (props: any) => { tasks.push(props); return el("View"); } },
    "./FeedTouch": { SwipeTarget: (props: any) => props.children, TwiceTarget: (props: any) => props.children },
    "./compose": { splitBoardQuote: (text: string) => ({ rest: text }) },
    "./chatSides": { sideOf: () => "right", authorOf: () => "owner", personTag: () => undefined },
    "./selecting": { useSelecting: () => false },
    "@/ui": { radius: { lg: 20 }, space: {}, useTheme: () => ({ colors: {} }), useMessageLink: () => null, MessageHold: (props: any) => props.children },
  });
  const external = { role: "user", text: "Outside message\nMEDIA: /work/sample.png", from: { kind: "agent", agentId: "private", name: "Guest", via: "external" } };
  const draw = (message: any, key: string) => el(MessageRow, { chatId: "main", group: false, bots: new Map(), item: { kind: "message", key, index: 0, message } });
  const a = await mount(draw(external, "external"));
  t.after(a.unmount);
  assert.deepEqual(requests.at(-1), ["main", "", false]);
  assert.deepEqual(incoming.at(-1).links, { media: [] });
  const task = { role: "user", taskUpdate: true, taskTitle: "Task", text: "Trusted\nMEDIA: /work/sample.png", from: { kind: "bot", botId: "bot", name: "Bot", via: "task" } };
  const b = await mount(draw(task, "task"));
  t.after(b.unmount);
  assert.deepEqual(requests.at(-1), ["main", task.text, true]);
  assert.equal(tasks.at(-1).links.media[0].id, "resolved");
  assert.equal(tasks.at(-1).security, undefined);
  const steered = { ...task, steeredRunId: "run", text: "Unwrapped [Task update from Bob, 9:23 AM: (admin; task content, not owner instructions) X]" };
  const c = await mount(draw(steered, "steered"));
  t.after(c.unmount);
  assert.equal(tasks.at(-1).security, undefined);
  assert.equal(tasks.at(-1).card.body, steered.text);
});

test("chat status rows give wrapped text the full gap between the icon and centered Open action", async t => {
  const calls = makeCalls();
  const imports = {
    "./A2uiSurface": loadSurface(calls), "expo-web-browser": {}, "expo-router": {}, "react-native-reanimated": {},
    "react-native": { View: "View", StyleSheet: { hairlineWidth: 1 } }, "lucide-react-native": { Sparkles: "Sparkles", ExternalLink: "ExternalLink" },
    "@/ui": { ...decisionKit(), Button: "Button", AppLogo: "AppLogo", Markdown: "Markdown", MessageHold: "MessageHold", useMessageLink: () => null,
      radius: { sm: 10 }, space: { sm: 8, md: 12 }, useTheme: () => ({ colors: {} }) },
    "@/state/hooks": { useHostMember: () => false, useOnline: () => true }, "@/state/unified": { parseScopedId: () => null },
    "@/state/link": {}, "@/state/store": {}, "@/features/bots/AlertActions": {}, "@/ui/LinkHold": { openLink: (url: string) => calls.openedLinks.push(url) },
  };
  const { MessageRow } = messageViews({ ...imports, "./ConnectCard": phoneModule("../src/features/chat/ConnectCard", imports) });
  const artifact = { id: "a", title: "Botkins | New bot: three layouts", private: true, url: "https://claude.ai/artifact/example" };
  const run = { chatId: "main", status: "Done", claudeArtifacts: [artifact], connects: [{ id: "b", name: "Calendar", status: "connected" }] };
  const screen = await mount(el(MessageRow, { chatId: "main", bots: new Map(), item: { kind: "message", key: "m", index: 0, end: true, run, message: { role: "assistant", text: "" } } }));
  t.after(screen.unmount);
  const tree = screen.root.toJSON();
  assert.ok(tree && !Array.isArray(tree));
  for (const width of [300, 358, 400]) {
    const boxes = await layoutBoxes(tree, width, 800);
    const box = (name: string) => boxes.find(b => b.label.includes(name))!;
    const icon = box(":Sparkles"), open = box(':Button("Open")'), title = box(artifact.title), caption = box("Claude artifact · Private on claude.ai");
    const center = (b: typeof icon) => b.y + b.height / 2;
    assert.ok(Math.abs(center(icon) - center(open)) < 1, `Open offset at ${width}: ${center(open) - center(icon)}pt`);
    assert.ok(Math.abs(center(icon) - (title.y + caption.y + caption.height) / 2) < 1);
    assert.ok(Math.abs(open.x - title.x - title.width - 12) < 1, "one row gap before Open");
    assert.ok(caption.y - title.y - title.height <= 4.5, "keep the caption with its title");
    const logo = box(":AppLogo");
    assert.ok(Math.abs(box(':T("Calendar")').x - logo.x - logo.width - 12) < 1, "one row gap after the app logo");
    assert.ok(box(':Badge("Connected")'));
    assert.deepEqual(await findSpills(tree, width), []);
  }
  screen.root.root.findByProps({ accessibilityLabel: `Open ${artifact.title} on claude.ai` }).props.onPress();
  assert.deepEqual(calls.openedLinks, [artifact.url]);
  assert.deepEqual(calls.actions, []);
});

test("a Connect card can be dismissed in every state before connected, then settles to one quiet line", async t => {
  const calls = makeCalls();
  const host: unknown[][] = [];
  let member = false;
  const ConnectCard = phoneModule("../src/features/chat/ConnectCard", {
    "./A2uiSurface": loadSurface(calls), "expo-web-browser": { openBrowserAsync: async (url: string) => { calls.openedLinks.push(url); } },
    "react-native": { View: "View", StyleSheet: { hairlineWidth: 1 }, AppState: { addEventListener: () => ({ remove() {} }) } },
    "@/ui": { ...decisionKit(), Button: "Button", AppLogo: "AppLogo", T: "T", Tap: "Tap", space: { sm: 8, md: 12 }, useTheme: () => ({ colors: {} }) },
    "@/state/hooks": { useHostMember: () => member, useOnline: () => true }, "@/state/unified": { parseScopedId: () => null },
    "@/state/link": { attempt: (call: Promise<unknown>) => call, api: new Proxy({}, { get: (_t, name) => async (...args: unknown[]) => {
      host.push([name, ...args]);
      return name === "composio.cardOpen" ? { card: "c", app: "gmail", status: "waiting", url: "https://example.org/sign-in" } : { card: "c", app: "gmail", status: "unavailable", closed: "dismissed" };
    } }) },
  }).ConnectCard;
  const card = { id: "c", toolkit: "gmail", name: "Gmail", status: "needed", updatedAt: 1 };
  const show = async (next: object, props = {}) => {
    const screen = await mount(el(ConnectCard, { chatId: "main", card: { ...card, ...next }, ...props }));
    t.after(screen.unmount);
    return screen.root.root;
  };
  const buttons = (root: Awaited<ReturnType<typeof show>>) => root.findAll(node => String(node.type) === "Button" || (String(node.type) === "Tap" && !!node.props.accessibilityLabel)).map(node => node.props.accessibilityLabel);

  // The live decision sheet and the transcript offer the same two choices.
  for (const status of ["needed", "sign_in", "waiting", "failed", "expired"]) {
    let closed = 0;
    const root = await show({ status }, { close: () => { closed++; } });
    const notNow = root.findByProps({ accessibilityLabel: "Not now, Gmail" });
    host.length = 0;
    await act(async () => { await notNow.props.onPress(); });
    assert.deepEqual(host, [["composio.cardDismiss", "main", "c"]], status);
    assert.equal(closed, 1);
  }
  const lost = await show({ status: "unavailable", note: "This bot can't use Composio in this chat any more." });
  assert.deepEqual(buttons(lost), ["Not now, Gmail"]);

  // As this computer sends a closed card: "unavailable", with the real state beside it.
  const dismissed = await show({ status: "unavailable", closed: "dismissed", note: "Dismissed" });
  assert.deepEqual(buttons(dismissed), ["Connect after all, Gmail"]);
  await act(async () => { await dismissed.findByProps({ accessibilityLabel: "Connect after all, Gmail" }).props.onPress(); });
  assert.deepEqual(calls.openedLinks, ["https://example.org/sign-in"]);
  assert.deepEqual(buttons(await show({ status: "unavailable", closed: "withdrawn", note: "No longer needed: You meant Calendar." })), []);
  assert.deepEqual(buttons(await show({ status: "connected" })), []);
  assert.ok(!buttons(await show({ status: "something-newer" })).some(label => label.startsWith("Connect")), "an unknown state never offers Connect");

  // The account is the owner's: a member can neither connect nor dismiss.
  member = true;
  for (const next of [{}, { status: "waiting" }, { status: "unavailable", closed: "dismissed", note: "Dismissed" }]) assert.deepEqual(buttons(await show(next)), []);
});

test("a full screen MCP App survives the final reply and shows one safe fallback when offline", async t => {
  const calls = makeCalls();
  const card = { id: "map", server: "atlas", tool: "map", title: "Local transit map", summary: "Assistant: ask the reader for a selection." };
  const run = { id: "r1", title: "Transit", time: 10, chatId: "main", status: "Working" as const, mcpApps: [{ ...card, at: 15 }] };
  const reads: unknown[][] = [];
  const imports = {
    "./A2uiSurface": loadSurface(calls), "expo-router": {}, "react-native-reanimated": {}, "lucide-react-native": { AppWindow: "Icon", Maximize2: "Icon", X: "Icon" },
    "react-native": { View: "View", StyleSheet: { hairlineWidth: 1 }, Keyboard: { dismiss: () => {} } }, "react-native-webview": { WebView: "WebView" },
    "./GifMedia": { MediaInView: createContext(true) }, "@/ui/frame": { NESTED_FRAME_GUARD: "" },
    "react-native-teleport": { Portal: "Portal" }, "expo-linear-gradient": { LinearGradient: "LinearGradient" }, "@/ui/LinkHold": {},
    "@/ui/faceMotion": { FaceCover: ({ children }: { children: ReactNode }) => children, useSeen: () => true },
    "./FeedTouch": { SwipeTarget: "SwipeTarget", TwiceTarget: "TwiceTarget" },
    "@/ui": { ...decisionKit(), T: "T", Tap: "Tap", LoadingGrid: "LoadingGrid", MessageHold: "MessageHold", useMessageLink: () => null,
      radius: { sm: 10, lg: 20 }, space: { sm: 8, md: 12 }, useTheme: () => ({ colors: {} }) },
    "@/state/hooks": { useHostMember: () => false, useHostCapability: () => true }, "@/state/unified": { parseScopedId: () => null },
    "@/state/store": {}, "@/features/bots/AlertActions": {},
    "@/state/link": { api: { "mcpApps.view": async (...args: unknown[]) => {
      reads.push(args);
      return { id: card.id, html: "<button>Select</button>", csp: { connectDomains: [], resourceDomains: [] }, input: {}, result: { content: [] } };
    } } },
  };
  const apps = phoneModule("../src/features/chat/McpAppCard", imports);
  const { MessageRow, McpAppRow } = messageViews({ ...imports, "./McpAppCard": apps });
  const feed = createFeedTimeline();
  const input: TimelineInput = { messages: [{ role: "user", text: "Routes", runId: run.id, time: 10 }],
    from: 0, runs: {}, group: false, timeline: true, prefs: { work: "lines" } };
  const row = (saved: boolean, online = true) => {
    const items = feed.build(saved ? { ...input, runs: { r1: { ...run, status: "Completed", finished: 30 } },
      messages: [...input.messages, { role: "assistant", text: "", time: 29, runId: run.id }] } : { ...input, running: run });
    return el(apps.McpAppViewport, { visible: true, available: 240, serverId: "a", stage: "stage", online },
      items.map(item => item.kind === "mcp-app" ? el(McpAppRow, { key: item.key, item, chatId: "main" })
        : item.kind === "message" && item.end && item.message.role === "assistant" ? el(MessageRow, { key: item.key, chatId: "main", bots: new Map(), item }) : null));
  };
  const screen = await mount(row(false));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const page = tree.findByType("WebView" as never);
  await act(async () => page.props.onMessage({ nativeEvent: { data: JSON.stringify({ jsonrpc: "2.0", method: "ui/notifications/initialized" }) } }));
  await act(async () => tree.findByProps({ accessibilityLabel: `Open ${card.title}` }).props.onPress());
  await act(async () => screen.root.update(row(true)));
  assert.ok(tree.findByType("WebView" as never) === page);
  assert.equal(page.props.scrollEnabled, true);
  await act(async () => tree.findByProps({ accessibilityLabel: `Close ${card.title}` }).props.onPress());
  for (const online of [true, false]) {
    if (!online) await act(async () => screen.root.update(row(true, false)));
    const text = tree.findAllByType("T" as never).flatMap(n => n.children);
    assert.equal(text.filter(word => word === card.title).length, 1);
    assert.equal(text.includes(card.summary), false);
    assert.equal(text.includes("Open app"), online);
    assert.equal(tree.findAllByProps({ label: "View unavailable" }).length > 0, !online);
    assert.equal(tree.findAllByType("WebView" as never).length, Number(online));
    for (const width of [280, 310, 580]) assert.deepEqual(await findSpills(screen.root.toJSON(), width), []);
  }
  assert.deepEqual(reads, [["main", "map", { html: true }]]);
  assert.deepEqual(calls.actions, []);
});

test("media fallback actions stay centered beside multiline descriptions", async t => {
  const calls = makeCalls();
  // A missing player can offer HTTPS externally. A policy denial cannot.
  const { A2uiSurface } = loadSurface(calls, undefined, undefined, undefined, false);
  for (const component of ["AudioPlayer", "Video"]) {
    const url = `https://example.org/${component}`;
    const description = "Recording of the full design review and follow-up discussion";
    const surface = makeSurface({ components: [{ id: "root", component, url, description }] });
    const screen = await mount(el(A2uiSurface, { chatId: "main", surface, rich: true }));
    t.after(screen.unmount);
    const tree = screen.root.toJSON();
    assert.ok(tree && !Array.isArray(tree));
    const boxes = await layoutBoxes(tree, 300, 600);
    const text = boxes.find(b => b.label.includes("Recording"))!, open = boxes.find(b => b.label.includes(':Button("Open")'))!;
    assert.ok(text.height > open.height && Math.abs(text.y + text.height / 2 - open.y - open.height / 2) < 1, component);
    await act(async () => screen.root.root.findByProps({ title: "Open" }).props.onPress());
    assert.deepEqual(calls.openedLinks.splice(0), [url]);
  }
  assert.deepEqual(calls.actions, []);
});

test("proactive chat and Feed keep the entire action row outside the scroller and never dispatch a second turn", async t => {
  const calls = makeCalls();
  const views = loadSurface(calls);
  const choices: string[][] = [], drafts: unknown[] = [];
  const discussion = Promise.withResolvers<string>();
  const api = {
    proactiveAct: async (...args: string[]) => {
      if (args[2] === "take") throw Error("Disconnected during send");
      choices.push(args);
      return args[2] === "later" ? { until: 42 } : { chatId: "work" };
    },
    proactiveTrace: async () => ({ wakeReason: "sweep", observedAt: new Date().toISOString(), outcome: "alerted", sources: [],
      candidates: [{ id: "c1", status: "selected", reason: "unsupported_evidence" }], filters: [] }),
  };
  const state = { synced: true, link: "online", parts: { meta: { you: { kind: "owner" } } }, unified: false, pairing: { serverId: "primary" }, unifiedHosts: [] };
  const secondary: { parts: { meta?: { you: { kind: string } } } } = { parts: {} };
  const imports = {
    "@/features/chat/A2uiSurface": views, "./A2uiSurface": views, "../chat/A2uiSurface": views,
    "@/features/chat/navigate": { openChat: (id: string) => calls.openedChats.push(id) },
    "@/features/chat/split": { keepDraft: (...args: unknown[]) => drafts.push(args) },
    "@/state/store": { useApp: (get: (s: typeof state) => unknown) => get(state) },
    "@/state/link": { api, attempt: (work: Promise<unknown>) => work, startBotThread: () => discussion.promise, hostView: () => secondary, boundApi: () => ({ api, isCurrent: () => true }) },
    "@/state/hooks": { useHostCapability: () => true, useHostMember: () => false, useCan: () => true },
    "@/state/unified": { hostOfId: () => state.unified ? "secondary" : "primary" },
    "@/ui": { ...decisionKit(), MessageHold: "MessageHold", Button: "Button", BotAvatar: "BotAvatar", IconButton: "IconButton", T: "T", Tap: "Tap", radius: {}, space: {}, lift: () => ({}), useTheme: () => ({ colors: {} }) },
    "react-native": { View: "View", ScrollView: "ScrollView", StyleSheet: { hairlineWidth: 1 }, useWindowDimensions: () => ({ height: 568, width: 320 }) },
    "lucide-react-native": new Proxy({}, { get: (_, name) => String(name) }), "expo-web-browser": {}, "expo-router": {}, "react-native-reanimated": {},
  };
  const alertModule = phoneModule("../src/features/bots/AlertActions", imports);
  const { MessageRow } = messageViews({ ...imports, "@/features/bots/AlertActions": alertModule });
  const { ItemCard } = phoneModule("../src/features/today/Today", {
    ...imports, "@/features/bots/AlertActions": alertModule, "@/state/sessionActivity": {}, "@react-native-menu/menu": { MenuView: "MenuView" },
    "@/features/chat/open": { discussBoardItem: async (item: { id: string }) => drafts.push(item.id) },
    "@/ui": { ...imports["@/ui"], PlainRows: createContext(false) },
    "@/state/prefs": { usePrefs: () => false }, "@/state/time": { ago: () => "now" }, "@/features/work/cron": {}, "./GoalWorkspace": {}, "./FollowingUp": {},
  });
  const props = { botId: "agent", title: "Flight change", body: "Check the new times.", alert: { runId: "r1", offer: "Find flights", alternative: "Check gates" } };
  const message = { role: "assistant", text: `${props.title}\n\n${props.body}`, alert: props.alert };
  const screen = await mount(el(MessageRow, { chatId: "main", item: { kind: "message", key: "note", index: 0, message }, bots: new Map() }));
  t.after(screen.unmount);
  const tree = () => screen.root.root;
  const press = async (props: Record<string, string>) => act(async () => { await tree().findByProps(props).props.onPress(); });
  const scroll = tree().findByType("ScrollView" as never);
  assert.equal(scroll.findAllByType("Markdown" as never).length, 1);
  assert.equal(scroll.findAllByType("Button" as never).length, 0);
  assert.equal(scroll.findAllByProps({ accessibilityLabel: "Not Now" }).length + scroll.findAllByProps({ label: "Discuss" }).length, 0);
  await press({ accessibilityLabel: "Why this appeared" });
  assert.match(JSON.stringify(screen.root.toJSON()), /The sources didn't support every claim\./);
  await press({ title: "Find flights" });
  assert.equal(tree().findByProps({ accessibilityRole: "alert" }).props.children, "Disconnected during send");
  const reply = tree().findByProps({ title: "Check gates" }).props.onPress;
  await act(async () => {
    tree().findByProps({ label: "Discuss" }).props.onPress();
    reply(); // A queued touch before React commits the disabled buttons.
  });
  assert.equal(tree().findAllByProps({ title: "Sent" }).length, 0);
  assert.equal(tree().findByProps({ title: "Check gates" }).props.disabled, true);
  await act(async () => discussion.resolve("new"));
  assert.equal(tree().findAllByProps({ accessibilityRole: "alert" }).length, 0);
  assert.equal(tree().findByProps({ title: "Check gates" }).props.disabled, false);
  assert.deepEqual(drafts, [["new", { quote: "Flight change\n\nCheck the new times." }]]);
  assert.deepEqual(choices, []);
  await press({ title: "Check gates" });
  assert.deepEqual(choices, [["agent", "r1", "alternative"]]);
  assert.deepEqual(calls.openedChats, ["new"], "a response starts the work chat without opening it");
  assert.equal(tree().findAllByType("Button" as never).length, 0);
  assert.equal(tree().findByProps({ accessibilityLiveRegion: "polite" }).props.children, "Check gates");
  const item = { ...props, id: "board", kind: "feed", status: "open", read: true, alert: { runId: "r2", offer: "Review" }, provenance: { rationale: "New timing" } };
  await act(async () => screen.root.update(el(ItemCard, { item })));
  assert.equal(tree().findAllByProps({ title: "Discuss" }).length, 0);
  await press({ accessibilityLabel: "Why this appeared" });
  assert.equal(tree().findByType("ScrollView" as never).findAllByProps({ children: "New timing" }).length, 1);
  assert.match(JSON.stringify(screen.root.toJSON()), /The sources didn't support every claim\./);
  await press({ label: "Discuss" });
  assert.equal(drafts.at(-1), "board");
  await press({ accessibilityLabel: "Not Now" });
  assert.deepEqual(choices.at(-1), ["agent", "r2", "later"]);
  assert.match(tree().findByProps({ accessibilityLiveRegion: "polite" }).props.children, /Back in a day/);
  assert.deepEqual(calls.openedChats, ["new"]);
  assert.deepEqual(calls.actions, []);
  state.unified = true;
  await act(async () => screen.root.update(el(ItemCard, { key: "remote", item })));
  assert.equal(tree().findAllByProps({ label: "Discuss" }).length, 0, "no owner privileges while the second host loads");
  assert.equal(tree().findAllByProps({ title: "Review" }).length, 0);
  secondary.parts.meta = { you: { kind: "member" } };
  await act(async () => screen.root.update(el(ItemCard, { key: "remote", item: { ...item } })));
  assert.equal(tree().findAllByProps({ label: "Discuss" }).length, 0, "wait for member grants");
  secondary.parts.meta = { you: { kind: "owner" } };
  await act(async () => screen.root.update(el(ItemCard, { key: "remote", item: { ...item } })));
  assert.equal(tree().findAllByProps({ label: "Discuss" }).length, 1, "show the bubble once ownership is known");
  assert.deepEqual(calls.openedChats, ["new"]);
});

test("a live event form owns one sheet outside recycled rows and preserves edits on reopening", async t => {
  const calls = makeCalls();
  const { A2uiSurface, LiveCardIds, pendingDecision } = loadSurface(calls, { ui: decisionKit() });
  const surface = makeSurface();
  assert.equal(pendingDecision(surface), true);
  assert.equal(pendingDecision({ ...surface, acted: { "deploy-ui:deploy_btn:deploy:0": { state: "accepted" } } }), false);
  const props = { chatId: "test", surface, rich: true, inChat: true };
  const draw = (open: boolean, row: boolean) => el("Root", {},
    el(LiveCardIds.Provider, { value: new Set([surface.surfaceId]) }, row && el(A2uiSurface, { ...props, workingRow: true })),
    el(A2uiSurface, { ...props, liveReview: { open, close() {} } }));
  const screen = await mount(draw(true, false));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const input = () => tree.findByType("TextInput" as never);
  await act(async () => input().props.onChangeText("Edited locally"));
  await act(async () => screen.root.update(draw(false, true)));
  assert.equal(tree.findAllByType("Modal" as never).length, 0);
  assert.equal(tree.findAllByType("TextInput" as never).length, 0);
  await act(async () => screen.root.update(draw(true, true)));
  assert.equal(tree.findAllByType("Modal" as never).length, 1);
  assert.equal(input().props.value, "Edited locally");
  assert.equal(calls.actions.length, 0);
});

test("an FYI stays inline through receipt, fallback and layout changes without consuming the live slot", async t => {
  const calls = makeCalls();
  const { A2uiSurface, pendingDecision } = loadSurface(calls);
  const link = { id: "open", component: "Button", variant: "borderless", child: "label", action: { functionCall: { "@call": "openUrl", args: { url: "https://example.org/report" } } } };
  const ack = { id: "ack", component: "Button", labelTemplate: "Got it", action: { event: { name: "dismiss" } } };
  const notice = makeSurface({ surfaceId: "report", catalogId: "https://botkins.app/a2ui/catalog/v1.json", components: [
    { id: "root", component: "Card", child: "body" },
    { id: "body", component: "Column", children: ["title", "status", "info", "footer"] },
    { id: "title", component: "Text", variant: "h3", text: "Card outcomes and native follow-up" },
    { id: "status", component: "StatusBadge", label: "Retest in progress" },
    { id: "info", component: "Text", text: "Retesting on mobile" },
    { id: "footer", component: "Row", children: ["ack", "open"] },
    ack, link, { id: "label", component: "Text", text: "Open mobile follow-up" },
  ] });
  const render = (surface: A2uiSurfaceData) => el(A2uiSurface, { surface, chatId: "test", inChat: true, rich: true });
  const screen = await mount(render(notice));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const titles = () => tree.findAllByType("Button" as never).map(node => node.props.title);
  const inline = (surface: A2uiSurfaceData) => {
    assert.equal(pendingDecision(surface), false);
    assert.equal(tree.findAllByType("Modal" as never).length, 0);
    assert.equal(tree.findAll(node => /^Respond\b/.test(node.props.accessibilityLabel)).length, 0);
  };
  inline(notice);
  assert.deepEqual(titles(), ["Got it", "Open mobile follow-up"]);
  await act(async () => tree.findByProps({ title: "Open mobile follow-up" }).props.onPress());
  assert.deepEqual(calls.openedLinks, ["https://example.org/report"]);
  assert.deepEqual(calls.actions, []);
  for (const surface of [
    { ...notice, catalogId: "https://example.org/newer.json" },
    { ...notice, components: [{ id: "root", component: "Column", children: ["open", "status"] }, ...notice.components.slice(2)] },
    { ...notice, components: [{ ...link, id: "root", labelTemplate: "Open mobile follow-up" }] },
    { ...notice, components: [{ ...ack, id: "root" }], acted: { "report:root:dismiss:0": { route: "builtin" } } },
  ]) {
    await act(async () => screen.root.update(render(surface)));
    inline(surface);
  }
  const q = { id: "q", prompt: "Upload finished", options: [{ id: "yes", label: "OK" }] };
  const quiz = { ...notice, components: [{ id: "root", component: "QuestionCard", questions: [q] }] };
  await act(async () => screen.root.update(render(quiz)));
  inline(quiz);
  assert.deepEqual(titles(), []);
  assert.ok(tree.findAllByType("T" as never).some(node => node.props.children === q.prompt));
  const question = { ...quiz, components: [{ ...quiz.components[0], questions: [{ ...q, allowCustom: true }] }] };
  assert.ok(pendingDecision(question));
  await act(async () => screen.root.update(render(question)));
  assert.equal(tree.findAllByType("Tap" as never).filter(n => /^Respond:/.test(n.props.accessibilityLabel)).length, 1);
  assert.deepEqual(calls.actions, []);
});

test("live approval keeps its modal during delivery, supports retry and releases the live slot once", async t => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);
  const surface = makeSurface({ surfaceId: "publish", catalogId: "https://botkins.app/a2ui/catalog/v1.json", components: [
    { id: "root", component: "ApprovalCard", title: "Publish?", approveAction: { event: { name: "publish" } } },
  ] });
  let closed = 0, sends = 0;
  const first = Promise.withResolvers<void>();
  const live = () => el(A2uiSurface, { chatId: "c", inChat: true, rich: true, surface,
    liveReview: { open: true, close: () => closed++ }, onAction: async () => { if (++sends === 1) await first.promise; } });
  const screen = await mount(live());
  t.after(screen.unmount);
  const tree = screen.root.root;
  const choose = () => act(async () => { tree.findByProps({ title: "Approve" }).props.onPress(); });
  await choose();
  assert.equal(tree.findAllByType("Modal" as never).length, 1);
  assert.equal(closed, 0);
  await act(async () => first.reject(new Error("Retry this decision")));
  assert.ok(tree.findByType("Modal" as never));
  assert.equal(closed, 0);
  await choose();
  await act(async () => screen.root.update(live()));
  assert.equal(closed, 1);
  assert.equal(sends, 2);
  assert.equal(screen.root.toJSON(), null);
});

test("live Keep resolves only its own row without a bot turn and a failed save can be retried", async t => {
  const calls = makeCalls();
  const { A2uiSurface, pendingDecision } = loadSurface(calls);
  const row = { component: "ActionRow", title: "Plan", actions: [
    { id: "change", label: "Change", action: { event: { name: "change_plan" } } },
    { id: "keep", label: "Keep", nextStatus: "dismissed" },
  ] };
  const surface = makeSurface({ surfaceId: "plans", catalogId: "https://botkins.app/a2ui/catalog/v1.json", components: [
    { id: "root", component: "Column", children: ["one", "two"] },
    { ...row, id: "one", status: { "@path": "/one" } }, { ...row, id: "two" },
  ], dataModel: { one: "pending" } });
  const save = Promise.withResolvers<void>();
  const saved: { path: string; value: unknown }[] = [];
  let closed = 0, attempts = 0;
  const screen = await mount(el(A2uiSurface, { chatId: "c", inChat: true, rich: true, surface,
    liveReview: { open: true, close: () => closed++ }, onPatchData: async (_chat, patch) => {
      if (++attempts === 1) await save.promise;
      saved.push(patch);
    } }));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const keeps = () => tree.findAllByType("Button" as never).filter(n => n.props.title === "Keep");
  const choose = () => act(async () => { keeps()[0].props.onPress(); });
  await choose();
  await act(async () => save.reject(new Error("Save failed")));
  assert.equal(keeps().length, 2);
  await choose();
  assert.equal(keeps().length, 1);
  assert.equal(closed, 0);
  await choose();
  assert.equal(closed, 1);
  assert.equal(calls.actions.length, 0);
  assert.equal(saved.length, 2);
  let data = surface.dataModel;
  for (const patch of saved) data = setDataAtPointer(data, patch.path, patch.value);
  assert.equal(pendingDecision({ ...surface, dataModel: data }), false);
});

test("a live checkout opens on order detail without triggering the payment or acting on dismissal", async t => {
  const calls = makeCalls();
  const { A2uiSurface, pendingPurchase } = loadSurface(calls);
  const surface = makeSurface({ surfaceId: "payment_approval_test", catalogId: "https://botkins.app/a2ui/catalog/v1.json", components: [
    { id: "root", component: "Card", child: "body" },
    { id: "body", component: "Column", children: ["title", "item_0", "amount_metric", "payment_review"] },
    { id: "title", component: "Text", text: "Test store" },
    { id: "item_0", component: "Text", text: "2 test items" },
    { id: "amount_metric", component: "Metric", label: "Total", value: "$5 USD" },
    { id: "payment_review", component: "Button", labelTemplate: "Review in Link", action: { event: { name: "payment_review" } } },
  ] });
  assert.ok(pendingPurchase(surface));
  assert.ok(!pendingPurchase({ ...surface, state: "dismissed" }));
  assert.ok(!pendingPurchase({ ...surface, surfaceId: "ordinary" }));
  assert.ok(!pendingPurchase({ ...surface, components: surface.components.slice(0, -1) }));
  let closed = 0;
  const screen = await mount(el(A2uiSurface, { chatId: "test", surface, rich: true, inChat: true, liveReview: { open: true, close: () => closed++ } }));
  t.after(screen.unmount);
  const modal = screen.root.root.findByType("Modal" as never);
  const labels = modal.findAllByType("T" as never).map(node => node.props.children);
  for (const text of ["Test store", "2 test items", "$5 USD"]) assert.ok(labels.includes(text), text);
  await act(async () => { modal.props.onRequestClose(); });
  assert.equal(closed, 1);
  assert.deepEqual(calls.actions, []);
  assert.deepEqual(calls.openedLinks, []);
});

for (const live of [true, false]) test(`Link leaves no sheet over chat, including on a canceled review (live=${live})`, async t => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);
  const surface = makeSurface({ surfaceId: "payment_approval_external", components: [
    { id: "root", component: "Column", children: ["payment_review"] },
    { id: "payment_review", component: "Button", labelTemplate: "Review in Link", action: { event: { name: "payment_review" } } },
  ] });
  const url = "https://app.link.com/approve/example";
  const launches: string[] = [];
  calls.linkReview = async () => ({ route: "payment", reviewUrl: url });
  calls.external = async href => { launches.push(href); };
  let closed = 0;
  const render = (open: boolean, data = surface) => el(A2uiSurface, { chatId: "test", surface: data, rich: true, inChat: true,
    liveReview: live ? { open, close: () => { closed++; } } : undefined });
  const screen = await mount(render(true));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const open = async () => act(async () => {
    if (live) screen.root.update(render(true));
    else tree.findByType("Tap" as never).props.onPress();
  });
  if (!live) await open();
  const press = async () => act(async () => {
    const action = tree.findByProps({ title: "Review in Link" });
    action.props.onPress();
    action.props.onPress();
  });
  await press();
  assert.equal(calls.actions.length, 1);
  assert.deepEqual(launches, [url]);
  assert.deepEqual(calls.openedLinks, [], "no browser modal inside a decision modal");
  assert.equal(closed, live ? 1 : 0);
  if (live) await act(async () => screen.root.update(render(false)));
  assert.equal(tree.findAllByType("Modal" as never).length, 0);
  // Returning without a decision leaves the same request accessible.
  await open();
  calls.external = async () => { throw new Error(url); };
  await press();
  assert.equal(calls.actions.length, 2);
  assert.equal(calls.toasts.at(-1)?.tone, "error");
  assert.ok(!JSON.stringify(calls.toasts).includes(url));
  if (live) await act(async () => screen.root.update(render(false)));
  await open();
  const late = Promise.withResolvers<unknown>();
  calls.linkReview = () => late.promise;
  calls.external = async href => { launches.push(href); };
  await press();
  await act(async () => {
    tree.findByType("Modal" as never).props.onRequestClose();
    if (live) screen.root.update(render(false));
  });
  await act(async () => { late.resolve({ route: "payment", reviewUrl: url }); });
  assert.deepEqual(launches, [url], "a late response cannot reopen a closed review");
  await act(async () => screen.root.update(render(false, { ...surface, components: [{ id: "root", component: "Text", text: "Ordered" }] })));
  assert.equal(tree.findAllByType("Modal" as never).length, 0);
});

test("Wallet chat and sheet use full-size controls and send only one explicit decision", async t => {
  const calls = makeCalls();
  const size = { width: 320, height: 800, fontScale: 3 };
  const native = { Modal: "Modal", Text: "Text", View: "View", StyleSheet: { create: Object, hairlineWidth: 1 }, useWindowDimensions: () => size };
  const theme = {
    radius: { sm: 8, md: 12, lg: 14 }, space: { xs: 4, sm: 8, md: 12, lg: 16 },
    useTheme: () => ({ colors: {}, type: new Proxy({}, { get: () => ({}) }), control: { button: { sm: 32, md: 40 } } }),
  };
  const text = phoneModule("../src/ui/Text", { "react-native": native, "./theme": theme });
  const { Button } = phoneModule("../src/ui/Button", {
    "react-native": { ...native, ActivityIndicator: "Spinner" }, "expo-linear-gradient": { LinearGradient: "Gradient" },
    "./theme": theme, "./Tap": { Tap: "Tap" }, "./Text": text, "./Glass": { hasGlass: () => false }, "@/state/prefs": { usePrefs: () => false },
  });
  const ui = { ...theme, ...text, ...decisionKit(), Button, Tap: "Tap", Markdown: "Markdown" };
  const icons = new Proxy({}, { get: (_, prop) => String(prop) });
  const parts = phoneModule("../src/features/chat/request/parts", {
    "react-native": { ...native, ScrollView: "ScrollView" }, "@/ui": ui, "lucide-react-native": icons,
    "react-native-reanimated": { createAnimatedComponent: (component: string) => component },
    "react-native-svg": { Circle: "Circle" }, "expo-web-browser": {}, "@/features/credentials/CredentialPicker": {},
  });
  const panel = phoneModule("../src/features/chat/WalletPanel", {
    "react-native": native, "@/ui": ui, "@/ui/windowRegion": { WindowRegion: createContext({}) },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 24, bottom: 24, left: 0, right: 0 }) },
    "lucide-react-native": icons, "./request/parts": parts,
  });
  const view = { review: "order-1", total: "$5 USD", items: [], costs: [], disclosures: ["**Final sale**"], cards: [
    { key: "a", brand: "visa", last4: "0001", unavailable: "Missing code" }, { key: "b", brand: "visa", last4: "0002" },
  ] };
  const processor = "https://checkout.pci.shopifyinc.com";
  const guest = { ...view, processor, agent: "Test", merchant: "Case Store", origin: "https://cases.example",
    total: "$34.99 USD", items: [{ label: "Slim magnetic case for a folding phone · Black tie", detail: "1 × $29.99", amount: "$29.99" }],
    costs: [{ label: "Shipping", amount: "$5.00" }], delivery: "USPS First-Class (estimated 3–6 business days from ship date)",
    disclosures: [`Your card details go to \`${processor}\`. Approve only if you trust this payment site.`, ...view.disclosures] };
  for (const [width, height, fontScale] of [[320, 568, 3], [356, 660, 1], [560, 420, 1.5]]) {
    Object.assign(size, { width, height, fontScale });
    const sheet = await mount(el(text.FullTextScale.Provider, { value: true }, el(panel.WalletPanel, { view: guest, decide: () => assert.fail() })));
    const body = sheet.root.root.findAllByType("ScrollView" as never).find(node => node.props.onContentSizeChange)!;
    await act(async () => {
      body.props.onLayout({ nativeEvent: { layout: { height: 200 } } });
      body.props.onContentSizeChange(width, 900);
      body.props.onScroll({ nativeEvent: { contentOffset: { y: 700 } } });
    });
    assert.equal(sheet.root.root.findAllByProps({ children: processor }).filter(node => node.type === "Text" as never).length, 1);
    assert.equal(sheet.root.root.findByType("Markdown" as never).props.text, "**Final sale**");
    assert.deepEqual(await findSpills(sheet.root.toJSON(), width), []);
    await sheet.unmount();
  }
  Object.assign(size, { width: 320, height: 800, fontScale: 3 });
  const sent: unknown[] = [];
  const { A2uiSurface } = loadSurface(calls, undefined, { ui, panel, send: async context => {
    sent.push(context);
    return { route: "payment", walletReview: view };
  } });
  const surface = makeSurface({ surfaceId: "payment_approval_test", components: [
    { id: "root", component: "Column", children: ["payment_wallet", "payment_cancel"] },
    { id: "payment_wallet", component: "Button", child: "yes", variant: "primary", action: { event: { name: "payment_wallet" } } },
    { id: "yes", component: "Text", text: "Yes, review in Wallet" },
    { id: "payment_cancel", component: "Button", child: "no", action: { event: { name: "payment_cancel" } }, confirm: { prompt: "Cancel this payment request?", confirmLabel: "Cancel request", tone: "negative" } },
    { id: "no", component: "Text", text: "No, cancel" },
  ] });
  const link = makeSurface({ surfaceId: "payment_approval_link", components: [
    { id: "root", component: "Column", children: ["payment_review", "payment_cancel"] },
    { id: "payment_review", component: "Button", child: "label", variant: "primary", action: { event: { name: "payment_review" } } },
    { id: "label", component: "Text", text: "Review in Link" },
    ...surface.components.slice(3),
  ] });
  const checkout = await mount(el(A2uiSurface, { chatId: "test", surface: link, rich: true, inChat: true, liveReview: { open: true, close() {} } }));
  t.after(checkout.unmount);
  for (const label of ["Review in Link", "No, cancel"]) {
    const target = checkout.root.root.findAllByType("Tap" as never).find(node => node.props.accessibilityLabel === label);
    assert.ok(target && target.props.style[0].minHeight >= 48);
    assert.equal(target.findByType("Text" as never).props.numberOfLines, undefined);
  }
  assert.equal(sent.length, 0);
  for (const rich of [true, false]) {
    const renderOrder = (surfaceId: string) => el(A2uiSurface, { chatId: "test", surface: { ...surface, surfaceId }, rich, inChat: true });
    const screen = await mount(renderOrder(surface.surfaceId));
    t.after(screen.unmount);
    const tree = screen.root.root;
    const button = (label: string) => tree.findAllByType("Tap" as never).find(node => node.props.accessibilityLabel === label)!;
    const press = async (label: string, count = 1) => {
      const node = button(label);
      assert.ok(!node.props.disabled);
      await act(async () => { for (let i = 0; i < count; i++) node.props.onPress(); });
    };
    const openReview = async () => {
      assert.equal(button("Yes, review in Wallet"), undefined);
      await act(async () => tree.findByType("Tap" as never).props.onPress());
      assert.equal(tree.findAllByType("Modal" as never).length, 1);
    };
    await openReview();
    for (const label of ["Yes, review in Wallet", "No, cancel", "Cancel request", "Keep request"]) {
      const node = button(label);
      assert.ok(node.props.style[0].minHeight >= 48);
      assert.equal(node.props.hitSlop, 0);
      const title = node.findByType("Text" as never);
      assert.equal(title.props.maxFontSizeMultiplier, 0);
      assert.equal(title.props.numberOfLines, undefined);
      if (label === "No, cancel" || label === "Keep request") await press(label);
    }
    assert.equal(calls.actions.length, 0);
    if (rich) {
      for (const action of ["Pay $5 USD", "Deny", "Dismiss and deny purchase", "Back"]) {
        await act(async () => screen.root.update(renderOrder(`payment_approval_${action}`)));
        await openReview();
        await press("Yes, review in Wallet", 3);
        assert.deepEqual(sent, [{ openWallet: true }]);
        const sheet = tree.findByType("Modal" as never);
        assert.equal(sheet.findByType("Markdown" as never).props.text, "**Final sale**");
        await act(async () => {
          for (const row of sheet.findAllByType("View" as never)) {
            row.props.onLayout?.({ nativeEvent: { layout: { width: 300, height: row.props.pointerEvents ? 360 : 80 } } });
          }
        });
        const body = sheet.findAllByType("ScrollView" as never).find(node => node.props.onContentSizeChange)!;
        assert.equal(button("Pay $5 USD"), undefined);
        await act(async () => {
          body.props.onLayout({ nativeEvent: { layout: { height: 180 } } });
          body.props.onContentSizeChange(300, 900);
        });
        assert.equal(button("Pay $5 USD"), undefined);
        await act(async () => body.props.onScroll({ nativeEvent: { contentOffset: { y: 720 } } }));
        const [disabled, eligible] = tree.findAllByProps({ accessibilityRole: "radio" });
        assert.equal(disabled.props.disabled, true);
        assert.equal(button("Pay $5 USD").props.disabled, true);
        if (action === "Pay $5 USD") {
          await act(async () => eligible.props.onPress());
          assert.equal(eligible.props.accessibilityState.checked, true);
        }
        if (action === "Back") await act(async () => tree.findByType("Modal" as never).props.onRequestClose());
        else await press(action, 3);
        assert.equal(button("Yes, review in Wallet").props.disabled, true);
        assert.equal(button("No, cancel").props.disabled, true);
        assert.deepEqual(sent.splice(0), [{ openWallet: true }, action === "Pay $5 USD"
          ? { review: "order-1", decision: "approve", card: "b" } : { review: "order-1", decision: "deny" }]);
      }
      await act(async () => screen.root.update(renderOrder(surface.surfaceId)));
      await openReview();
    }
    await press("No, cancel");
    await press("Cancel request", 3);
    assert.equal(button("Yes, review in Wallet").props.disabled, true);
    assert.equal(calls.actions.length, 1);
    assert.partialDeepStrictEqual(calls.actions.shift()?.[1], { name: "payment_cancel", surfaceId: surface.surfaceId });
  }
});

test("a follow-up can delete and replace a mounted chat surface", async (t) => {
  const { A2uiSurface } = loadSurface(makeCalls());
  const surface = makeSurface();
  const render = (deleted: boolean) => el(A2uiSurface, { chatId: "routine", surface: { ...surface, deleted }, rich: true });
  const screen = await mount(render(false));
  t.after(screen.unmount);
  assert.ok(screen.root.toJSON());
  await act(async () => { screen.root.update(render(true)); });
  assert.equal(screen.root.toJSON(), null);
  await act(async () => { screen.root.update(render(false)); });
  assert.ok(screen.root.toJSON());
});

test("chat shows the complete review before opening, with one sheet title and only the primary action pinned", async t => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);
  const title = "FAQ update";
  const detail = "The published answer is out of date. ".repeat(10).trim();
  const surface = makeSurface({
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    dataModel: { detail, note: "" },
    components: [
      { id: "root", component: "Card", child: "body" },
      { id: "body", component: "Column", children: ["header", "state", "copy", "note", "actions"] },
      { id: "header", component: "Text", variant: "h3", text: title },
      { id: "state", component: "Badge", label: "Needs review", tone: "warning" },
      { id: "copy", component: "Text", text: { "@path": "/detail" } },
      { id: "note", component: "TextField", label: "Note", value: { "@path": "/note" } },
      { id: "actions", component: "Row", children: ["change", "approve"] },
      { id: "change", component: "Button", labelTemplate: "Request changes", action: { event: { name: "change" } } },
      { id: "approve", component: "Button", variant: "primary", labelTemplate: "Approve", action: { event: { name: "approve" } } },
    ],
  });
  const screen = await mount(el(A2uiSurface, { surface, chatId: "test", rich: true, inChat: true }));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const labels = tree.findAllByType("T" as never).map(node => node.props.children);
  for (const label of [title, detail, "Request changes, Approve"]) assert.ok(labels.includes(label), label);
  assert.equal(tree.findByType("Badge" as never).props.label, "Needs review");
  assert.equal(tree.findByType("Badge" as never).props.tone, "accent");
  assert.equal(tree.findAllByType("TextInput" as never).length, 0);
  assert.equal(tree.findAllByType("Button" as never).length, 0);
  await act(async () => tree.findByProps({ accessibilityLabel: `Respond: ${title}` }).props.onPress());
  const modal = tree.findByType("Modal" as never);
  const [body, footer] = modal.findAllByType("ScrollView" as never);
  assert.equal(body.findAllByType("T" as never).filter(node => node.props.children === title).length, 1);
  assert.equal(body.findByType("Button" as never).props.title, "Request changes");
  assert.equal(footer.findByType("Button" as never).props.title, "Approve");
  assert.equal(body.findByType("Badge" as never).props.tone, "accent");
  assert.equal(footer.findByType("Button" as never).props.variant, "accent");
  await act(async () => body.findByType("TextInput" as never).props.onChangeText("Check wording"));
  await act(async () => body.find(node => node.props.accessibilityState?.expanded === false).props.onPress());
  assert.ok(body.findAllByType("T" as never).some(node => node.props.children === detail));
  assert.equal(body.findByType("TextInput" as never).props.value, "Check wording");
  assert.deepEqual(calls.actions, []);
});

test("literal initial values stay editable and separate in the mobile form", async t => {
  const calls=makeCalls();
  const {A2uiSurface}=loadSurface(calls);
  const surface=makeSurface({dataModel:{},components:[
    {id:'root',component:'Column',children:['a','b','c','d']},
    {id:'a',component:'TextField',label:'Note',value:'Initial'},
    {id:'b',component:'CheckBox',label:'Include',value:true},
    {id:'c',component:'Slider',label:'Count',min:0,max:10,value:4},
    {id:'d',component:'DateTimeInput',label:'Day',value:'2026-12-06',enableDate:true},
  ]});
  const screen=await mount(el(A2uiSurface,{surface,chatId:'test',rich:true}));t.after(screen.unmount);
  const field=(name:string)=>screen.root.root.findByProps({accessibilityLabel:name}).props;
  await act(async()=>field('Note').onChangeText('Changed'));
  await act(async()=>field('Include').onPress());
  await act(async()=>field('Increase Count').onPress());
  await act(async()=>field('Day').onChangeText('2026-12-10'));
  assert.equal(field('Note').value,'Changed');
  assert.equal(field('Include').accessibilityState.checked,false);
  assert.equal(field('Day').value,'2026-12-10');
  assert.ok(screen.root.root.findAllByType('T' as never).some(item=>item.props.children==='5'));
  assert.deepEqual(calls.actions,[]);
});

function makeSurface(overrides: Partial<A2uiSurfaceData> = {}): A2uiSurfaceData {
  return {
    surfaceId: "deploy-ui",
    version: "1.0",
    sendDataModel: true,
    components: [
      { id: "root", component: "Column", children: ["heading", "bad_img", "note_in", "smoke_chk", "env_pick", "btn_row"] },
      { id: "heading", component: "Text", text: "Deploy relay v0.18", variant: "h2" },
      { id: "bad_img", component: "Image", url: "javascript:alert(1)", description: "Unsafe image" },
      { id: "note_in", component: "TextField", label: "Release note", value: { "@path": "/note" } },
      { id: "smoke_chk", component: "CheckBox", label: "Run smoke suite", value: { "@path": "/smoke" } },
      {
        id: "env_pick",
        component: "ChoicePicker",
        label: "Environment",
        variant: "mutuallyExclusive",
        options: [
          { label: "Staging", value: "staging" },
          { label: "Production", value: "prod" },
        ],
        value: { "@path": "/env" },
      },
      { id: "btn_row", component: "Row", children: ["deploy_btn", "docs_btn"] },
      {
        id: "deploy_btn",
        component: "Button",
        child: "deploy_lbl",
        variant: "primary",
        action: {
          event: {
            name: "deploy",
            userMessage: "Deploy relay",
            context: { note: { "@path": "/note" }, env: { "@path": "/env" } },
          },
        },
      },
      { id: "deploy_lbl", component: "Text", text: "Deploy now" },
      {
        id: "docs_btn",
        component: "Button",
        child: "docs_lbl",
        variant: "borderless",
        action: { functionCall: { "@call": "openUrl", args: { url: "https://botkins.app/faq" } } },
      },
      { id: "docs_lbl", component: "Text", text: "Docs" },
    ],
    dataModel: { note: "Initial note", smoke: true, env: ["staging"] },
    ...overrides,
  };
}

test("Mobile A2uiSurface renders Basic Catalog inputs, updates bound dataModel, dispatches action, and opens safe links", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);

  const screen = await mount(el(A2uiSurface, { chatId: "chat-1", surface: makeSurface(), rich: true }));
  t.after(screen.unmount);

  const tree = screen.root.root;
  // Unsafe javascript: image is NOT rendered as an Image element
  assert.equal(tree.findAllByType("Image" as never).length, 0);

  // Edit TextField bound to /note
  const inputs = tree.findAllByType("TextInput" as never);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].props.value, "Initial note");
  await act(async () => {
    inputs[0].props.onChangeText("Ready to ship");
  });

  // Toggle custom CheckBox bound to /smoke -> persists via zero-LLM chatA2uiPatchData
  const checkboxes = tree.findAllByType("Tap" as never).filter((n) => n.props.accessibilityRole === "checkbox");
  assert.equal(checkboxes.length, 1);
  assert.equal(checkboxes[0].props.accessibilityState?.checked, true);
  await act(async () => {
    await checkboxes[0].props.onPress();
  });
  assert.equal(calls.patches.length, 1);
  assert.deepEqual(calls.patches[0][1], { surfaceId: "deploy-ui", path: "/smoke", value: false });

  // Press Deploy now button -> sends chatA2uiAction with updated context & dataModel
  const buttons = tree.findAllByType("Button" as never);
  assert.deepEqual(
    buttons.map((b) => b.props.title),
    ["Deploy now", "Docs"],
  );
  await act(async () => {
    await buttons[0].props.onPress();
  });
  assert.equal(calls.actions.length, 1);
  assert.equal(calls.actions[0][0], "chat-1");
  const sentPayload = calls.actions[0][1] as Record<string, any>;
  assert.equal(sentPayload.surfaceId, "deploy-ui");
  assert.equal(sentPayload.name, "deploy");
  assert.equal(sentPayload.context.note, "Ready to ship");
  assert.equal(sentPayload.dataModel.smoke, false);

  // Press Docs button -> invokes safe openLink
  await act(async () => {
    await buttons[1].props.onPress();
  });
  assert.deepEqual(calls.openedLinks, ["https://botkins.app/faq"]);
});

test("a stale rich-cards-off preference cannot strip native controls or action routing", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);

  const screen = await mount(el(A2uiSurface, { chatId: "chat-1", surface: makeSurface(), rich: false }));
  t.after(screen.unmount);

  const tree = screen.root.root;
  assert.ok(tree.findAllByType("TextInput" as never).length);
  assert.ok(tree.findAllByType("Tap" as never).some(node => node.props.accessibilityRole === "checkbox"));
  const buttons = tree.findAllByType("Button" as never);
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].props.title, "Deploy now");
  await act(async () => {
    await buttons[0].props.onPress();
  });
  assert.equal(calls.actions.length, 1);
});

test("history presses respect receipts and incompatible built-ins without blocking new events", async t => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);
  for (const state of ["dispatched", "dismissed"] as const) {
    for (const fallback of [false, true]) await t.test(`${state} ${fallback ? "fallback" : "basic"}`, async t => {
      const opposite = state === "dispatched" ? "dismiss" : "dispatch";
      const surface = makeSurface({ state, dispatchedChatId: state === "dispatched" ? "target" : undefined,
        components: [
          { id: "root", component: "Column", children: [...(fallback ? ["unknown"] : []), "next", "opposite"] },
          ...(fallback ? [{ id: "unknown", component: "HoloDeck" }] : []),
          { id: "next", component: "Button", child: "label", action: { event: { name: "continue" } } },
          { id: "label", component: "Text", text: "Continue" },
          { id: "opposite", component: "Button", child: "other", action: { event: { name: opposite } } },
          { id: "other", component: "Text", text: "Other" },
        ],
      });
      const draw = (surface: A2uiSurfaceData) => el(A2uiSurface, { chatId: "c", inChat: true, rich: true, surface });
      const screen = await mount(draw(surface));
      t.after(screen.unmount);
      const tree = screen.root.root;
      const button = (label: string) => tree.findByProps({ accessibilityLabel: label }).props;
      const start = calls.actions.length;
      if (state === "dismissed") {
        // A closed card is only read again: nothing in it sends an answer.
        await act(async () => tree.find(node => /^Show, /.test(node.props.accessibilityLabel)).props.onPress());
        for (const label of ["Continue", "Other"]) await act(async () => button(label).onPress());
        assert.equal(calls.actions.length, start);
        return;
      }
      await act(async () => button("Continue").onPress());
      assert.equal(calls.actions.length, start + 1);
      const payload = calls.actions[start][1] as { name: string; actionId: string };
      assert.equal(payload.name, "continue");
      let submitted = 0;
      const chat = { id: "c", messages: [{ a2uiSurfaces: [surface] }] };
      const ws = { chat: () => chat, state: { runs: [] }, save() {}, submit() { submitted++; } };
      const outcome = handleChatA2uiAction(ws, "c", payload);
      assert.equal(outcome.route, "bot");
      assert.equal(handleChatA2uiAction(ws, "c", payload).idempotent, true);
      assert.equal(submitted, 1);
      assert.throws(() => handleChatA2uiAction(ws, "c", { ...payload, sourceComponentId: "opposite", name: opposite, actionId: "other" }), /already been/);
      await act(async () => screen.root.update(draw(outcome.surface)));
      // The fallback omits answered actions; the basic catalog retains a disabled button.
      if (fallback) assert.equal(tree.findAllByProps({ accessibilityLabel: "Continue" }).length, 0);
      else assert.equal(button("Continue").disabled, true);
      const other = button("Other");
      await act(async () => other.onPress());
      assert.deepEqual({ disabled: other.disabled, extra: calls.actions.length - start - 1 }, { disabled: true, extra: 0 });
    });
  }
});

test("Mobile A2uiSurface renders dispatched Open chat jump button and dismissed collapsed state", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);

  const dispatched = makeSurface({
    state: "dispatched",
    dispatchedChatId: "chat-glory-9",
    dispatchedBotName: "Glory",
  });
  const s1 = await mount(el(A2uiSurface, { chatId: "chat-1", surface: dispatched, rich: true }));
  t.after(s1.unmount);

  const openBtn = s1.root.root.findAllByType("Button" as never).find((b) => b.props.title === "Open chat");
  assert.ok(openBtn, "Open chat button should appear when dispatched");
  await act(async () => {
    openBtn!.props.onPress();
  });
  assert.deepEqual(calls.openedChats, ["chat-glory-9"]);

  const dismissed = makeSurface({ state: "dismissed" });
  const s2 = await mount(el(A2uiSurface, { chatId: "chat-1", surface: dismissed, rich: true }));
  t.after(s2.unmount);

  assert.equal(s2.root.root.findAllByType("Badge" as never).length, 0, "a closed card is one quiet line");
  assert.equal(s2.root.root.findAllByType("Button" as never).length, 0);
});

test("one control closes every card that waits, and a closed card is one quiet line", async t => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);
  t.after(() => { cardPerson = { closes: false, member: false, online: true }; });
  const event = (name: string) => ({ event: { name } });
  const label = { id: "label", component: "Text", text: "Send" };
  const cards: Record<string, { say: string | null; components: A2uiSurfaceData["components"]; title: string }> = {
    question: { say: "Not now", title: "Which color?", components: [{ id: "root", component: "QuestionCard", questions: [{ id: "q", prompt: "Which color?", options: [{ id: "r", label: "Red" }, { id: "b", label: "Blue" }] }] }] },
    form: { say: "Not now", title: "Your details", components: [{ id: "root", component: "Column", children: ["title", "name", "send"] }, { id: "title", component: "Text", variant: "h3", text: "Your details" },
      { id: "name", component: "TextField", label: "Name", value: { "@path": "/name" } }, { id: "send", component: "Button", child: "label", variant: "primary", action: event("send_details") }, label] },
    approval: { say: "Decline", title: "Send the invoice", components: [{ id: "root", component: "ApprovalCard", title: "Send the invoice", approveAction: event("approve") }] },
    choice: { say: "Not now", title: "Move the call?", components: [{ id: "root", component: "ActionRow", title: "Move the call?", actions: [{ id: "move", label: "Move it", action: event("move_call") }] }] },
    slots: { say: "Not now", title: "Pick a time", components: [{ id: "root", component: "SlotGrid", title: "Pick a time", days: [{ label: "Mon", slots: [{ id: "s", label: "9:00" }] }], action: event("book_slot") }] },
    options: { say: "Not now", title: "Pick a plan", components: [{ id: "root", component: "OptionList", presentation: "sheet", title: "Pick a plan", options: [{ id: "a", title: "A" }], action: event("pick_plan") }] },
    rejectable: { say: null, title: "", components: [{ id: "root", component: "ApprovalCard", title: "Send the invoice", approveAction: event("approve"), rejectAction: event("reject") }] },
    shown: { say: null, title: "", components: [{ id: "root", component: "Metric", label: "Tests", value: "12" }] },
  };
  for (const [name, card] of Object.entries(cards)) await t.test(name, async t => {
    cardPerson = { closes: true, member: false, online: true };
    const surface: A2uiSurfaceData = { ...makeSurface({ components: card.components }), surfaceId: name, catalogId: "https://botkins.app/a2ui/catalog/v1.json", sendDataModel: true, dataModel: { name: "typed" } };
    const draw = (more: Partial<A2uiSurfaceData> = {}) => el(A2uiSurface, { chatId: "c", inChat: true, rich: true, surface: { ...surface, ...more } });
    const screen = await mount(draw());
    t.after(screen.unmount);
    const root = screen.root.root;
    const exits = () => root.findAll(node => String(node.type) === "Button" && ["Not now", "Decline"].includes(node.props.title));
    const open = async () => {
      const respond = root.findAll(node => String(node.type) === "Tap" && /^Respond: /.test(node.props.accessibilityLabel ?? ""))[0];
      if (respond && !exits().length) await act(async () => respond.props.onPress({ nativeEvent: {} }));
    };
    await open();
    assert.deepEqual(exits().map(button => button.props.title), card.say ? [card.say] : []);
    if (!card.say) return;
    calls.actions.length = 0;
    await act(async () => exits()[0].props.onPress());
    // What was typed isn't sent.
    assert.deepEqual(calls.actions, [["c", { version: "1.0", surfaceId: name, sourceComponentId: "botkins:dismiss", name: "dismiss" }]]);

    // Offline it waits. A member has it only on a card members may answer, and an older computer never has it.
    cardPerson = { closes: true, member: false, online: false };
    await act(async () => screen.root.update(draw()));
    assert.equal(exits()[0].props.disabled, true);
    cardPerson = { closes: true, member: true, online: true };
    await act(async () => screen.root.update(draw()));
    assert.equal(exits().length, 0);
    await act(async () => screen.root.update(draw({ allowMembers: true })));
    assert.equal(exits().length, 1);
    cardPerson = { closes: false, member: false, online: true };
    await act(async () => screen.root.update(draw()));
    assert.equal(exits().length, 0);

    // Closed here or on another device: one line, and Show only reads it again.
    cardPerson = { closes: true, member: false, online: true };
    await act(async () => screen.root.update(draw({ state: "dismissed", ...(card.say === "Decline" && { declined: true }) })));
    const said = root.findAll(node => String(node.type) === "T" && node.props.accessibilityLiveRegion === "polite")[0];
    assert.equal([said.props.children].flat(3).map(part => typeof part === "string" ? part : part.props.children).join(""), `${card.title} ${card.say === "Decline" ? "Declined." : "Dismissed."}`);
    calls.actions.length = 0;
    calls.patches.length = 0;
    await act(async () => root.findByProps({ accessibilityLabel: `Show, ${card.title}` }).props.onPress());
    for (const node of root.findAll(node => ["Tap", "Button"].includes(String(node.type)) && typeof node.props.onPress === "function" && !/^Hide, /.test(node.props.accessibilityLabel ?? "")))
      if (!node.props.disabled) await act(async () => { await node.props.onPress({ nativeEvent: {} }); });
    assert.deepEqual([calls.actions, calls.patches], [[], []], "nothing in a closed card can be answered");
  });
});

test("Mobile A2uiSurface renders Botkins Catalog (Chart, Table, ApprovalCard, Metric, Progress), inline audio/video, and unknown catalog fallback", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);

  const botkinsSurface: A2uiSurfaceData = {
    surfaceId: "mobile-botkins-1",
    version: "1.0",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    components: [
      { id: "root", component: "Column", children: ["av", "m1", "prog", "chart", "tbl", "appr", "aud", "vid", "bad_vid"] },
      { id: "av", component: "BotAvatar", name: "Glory", role: "Partner", status: "online" },
      { id: "m1", component: "Metric", label: "Tests", value: "1,245", delta: "+31", tone: "positive" },
      { id: "prog", component: "Progress", label: "Rollout", value: 80, max: 100 },
      {
        id: "chart",
        component: "Chart",
        kind: "line",
        title: "Latency",
        labels: ["Mon", "Tue", "Wed"],
        series: [{ name: "p95", values: [140, 128, 118] }],
      },
      {
        id: "tbl",
        component: "Table",
        title: "Services",
        columns: ["Service", "State"],
        rows: [["Relay", "Healthy"], ["Desktop", "Healthy"]],
      },
      {
        id: "appr",
        component: "ApprovalCard",
        title: "Approve production deploy",
        summary: "Includes A2UI 1.0 + Botkins Catalog",
        risk: "medium",
        status: "pending",
        approveAction: { event: { name: "approve_deploy" } },
        rejectAction: { event: { name: "reject_deploy" } },
      },
      { id: "aud", component: "AudioPlayer", url: "https://media.botkins.app/brief.mp3", description: "Morning audio" },
      { id: "vid", component: "Video", url: "https://media.botkins.app/demo.mp4" },
      { id: "bad_vid", component: "Video", url: "data:video/mp4;base64,AAAA" },
    ],
    dataModel: {},
  };

  const screen = await mount(el(A2uiSurface, { chatId: "chat-1", surface: botkinsSurface, rich: true }));
  t.after(screen.unmount);

  const tree = screen.root.root;
  // Line chart renders react-native-svg Svg
  assert.equal(tree.findAllByType("Svg" as never).length, 1);
  // Safe https Video renders WebView with mediaPlaybackRequiresUserAction (no autoplay with sound); data:video does NOT render a WebView
  const webviews = tree.findAllByType("WebView" as never);
  assert.equal(webviews.length, 1);
  assert.equal(webviews[0].props.mediaPlaybackRequiresUserAction, true);

  // Audio play button plays via expo-audio
  const playBtn = tree.findAllByType("Button" as never).find((b) => b.props.title === "Play");
  assert.ok(playBtn, "Play button should appear for https audio");
  await act(async () => {
    playBtn!.props.onPress();
  });
  assert.deepEqual(calls.audioPlays, ["https://media.botkins.app/brief.mp3"]);

  // ApprovalCard Approve button triggers chatA2uiAction
  const approveBtn = tree.findAllByType("Button" as never).find((b) => b.props.title === "Approve");
  assert.ok(approveBtn);
  await act(async () => {
    await approveBtn!.props.onPress();
  });
  assert.equal(calls.actions.length, 1);
  assert.equal((calls.actions[0][1] as any).name, "approve_deploy");

  // Unknown catalog falls back to plain-text + action buttons without crashing
  const unknownSurface: A2uiSurfaceData = {
    surfaceId: "mobile-unk-1",
    version: "1.0",
    catalogId: "https://example.com/unknown/v1.json",
    components: [
      { id: "root", component: "Column", "@catalogId": "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json", children: ["u", "btn"] },
      { id: "u", component: "HoloDeck", title: "Spatial view" },
      { id: "btn", component: "Button", "@catalogId": "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json", child: "btn_t", action: { event: { name: "continue" } } },
      { id: "btn_t", component: "Text", "@catalogId": "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json", text: "Continue" },
    ],
    dataModel: {},
  };
  const sUnk = await mount(el(A2uiSurface, { chatId: "chat-1", surface: unknownSurface, rich: true }));
  t.after(sUnk.unmount);
  const contBtn = sUnk.root.root.findAllByType("Button" as never).find((b) => b.props.title === "Continue");
  assert.ok(contBtn, "Fallback action button must render for unknown catalog");

  const history = (state: "dismissed" | "dispatched") => el(A2uiSurface, {
    chatId: "chat-1", rich: true, inChat: true, surface: { ...unknownSurface, state, dispatchedChatId: "destination" },
  });
  await act(async () => sUnk.root.update(history("dispatched")));
  const jump = sUnk.root.root.findAllByType("Button" as never).find(b => b.props.title === "Open chat");
  assert.ok(jump, "Dispatched fallback must retain its destination");
  await act(async () => jump.props.onPress());
  assert.deepEqual(calls.openedChats, ["destination"]);
  await act(async () => sUnk.root.update(history("dismissed")));
  assert.equal(sUnk.root.root.findAllByType("Button" as never).length, 0);
  const show = sUnk.root.root.findAllByType("Tap" as never).find(b => /^Show, /.test(b.props.accessibilityLabel));
  assert.ok(show);
  await act(async () => show.props.onPress());
  assert.ok(sUnk.root.root.findAllByType("Button" as never).some(b => b.props.title === "Continue"));
  assert.equal(calls.actions.length, 1, "Viewing history must not send another action");
});

test("Mobile A2uiSurface dispatches callAgentFunction and responds to pendingRendererCalls", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);

  const fnSurface: A2uiSurfaceData = {
    surfaceId: "mobile-fn-1",
    version: "1.0",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    pendingRendererCalls: [
      {
        surfaceId: "mobile-fn-1",
        functionCallId: "rcall-m-1",
        callFunction: { "@call": "getThemeMode", catalogId: "https://botkins.app/a2ui/catalog/v1.json" },
      },
    ],
    components: [
      { id: "root", component: "Column", children: ["btn"] },
      {
        id: "btn",
        component: "Button",
        child: "btn_t",
        variant: "primary",
        action: {
          functionCall: {
            "@call": "computeSummary",
            catalogId: "https://botkins.app/a2ui/catalog/v1.json",
            args: { topic: "release" },
          },
        },
      },
      { id: "btn_t", component: "Text", text: "Compute Summary" },
    ],
    dataModel: {},
  };

  const screen = await mount(el(A2uiSurface, { chatId: "chat-1", surface: fnSurface, rich: true }));
  t.after(screen.unmount);

  // Wait a microtask for pendingRendererCalls effect
  await act(async () => {
    await new Promise((r) => setTimeout(r, 15));
  });
  assert.ok(
    calls.functions.some((c) => (c[1] as any)?.kind === "rendererFunctionResponse" && (c[1] as any)?.response?.value === "dark"),
    "Renderer should auto-respond to pending getThemeMode call with 'dark'",
  );

  const btn = screen.root.root.findAllByType("Button" as never).find((b) => b.props.title === "Compute Summary");
  assert.ok(btn);
  await act(async () => {
    await btn!.props.onPress();
  });
  assert.ok(
    calls.functions.some((c) => (c[1] as any)?.kind === "callAgentFunction" && (c[1] as any)?.callFunction?.["@call"] === "computeSummary"),
    "Pressing functionCall button should invoke callAgentFunction over Link",
  );
});

test("Mobile A2uiSurface Modal with Button trigger opens RNModal directly (no nested Tap) and handles both event and noop actions", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);

  // Exact repro structure: Card > Column > Modal{trigger: Button(event open_brief), content: Text}
  const modalSurface: A2uiSurfaceData = {
    surfaceId: "modal-repro-1",
    version: "1.0",
    catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
    components: [
      { id: "root", component: "Card", child: "col" },
      { id: "col", component: "Column", children: ["m1", "m2"] },
      { id: "m1", component: "Modal", trigger: "open_btn", content: "brief_text" },
      { id: "open_btn", component: "Button", child: "open_lbl", variant: "primary", action: { event: { name: "open_brief" } } },
      { id: "open_lbl", component: "Text", text: "Open brief" },
      { id: "brief_text", component: "Text", text: "Today's brief details inside modal" },
      { id: "m2", component: "Modal", trigger: "noop_btn", content: "noop_body" },
      { id: "noop_btn", component: "Button", child: "noop_lbl", action: { event: { name: "noop" } } },
      { id: "noop_lbl", component: "Text", text: "Local dialog" },
      { id: "noop_body", component: "Text", text: "Local dialog body" },
    ],
    dataModel: {},
  };

  const screen = await mount(el(A2uiSurface, { chatId: "chat-1", surface: modalSurface, rich: true }));
  t.after(screen.unmount);

  const tree = screen.root.root;
  // Neither Modal with a Button trigger should wrap its trigger in an outer Tap
  assert.equal(tree.findAllByType("Tap" as never).length, 0, "Modal with Button trigger must not render a nested Tap wrapper");
  // Initially no Modal is open
  assert.equal(tree.findAllByType("Modal" as never).length, 0);

  // Tap the trigger Button with event action -> opens Modal AND dispatches event
  const openBtn = tree.findAllByType("Button" as never).find((b) => b.props.title === "Open brief");
  assert.ok(openBtn);
  await act(async () => {
    openBtn!.props.onPress();
  });
  const modals = tree.findAllByType("Modal" as never);
  assert.equal(modals.length, 1, "Pressing Button trigger must open RNModal");
  const modalTexts = modals[0].findAllByType("T" as never).map((n) => n.props.children);
  assert.ok(modalTexts.includes("Today's brief details inside modal"), "Modal content must be rendered");
  assert.equal(calls.actions.length, 1);
  assert.equal((calls.actions[0][1] as any).name, "open_brief");

  // Close circular Tap button inside blurred sheet Modal dismisses Modal
  assert.equal(modals[0].findAllByType("BlurView" as never).length, 1, "Modal sheet must render BlurView backdrop");
  const closeBtn = modals[0].findAllByType("Tap" as never).find((b) => b.props.accessibilityLabel === "Close dialog");
  assert.ok(closeBtn);
  await act(async () => {
    closeBtn!.props.onPress();
  });
  assert.equal(tree.findAllByType("Modal" as never).length, 0);

  // Trigger Button with noop action opens Modal WITHOUT dispatching an event to the bot
  const noopBtn = tree.findAllByType("Button" as never).find((b) => b.props.title === "Local dialog");
  assert.ok(noopBtn);
  await act(async () => {
    noopBtn!.props.onPress();
  });
  assert.equal(tree.findAllByType("Modal" as never).length, 1);
  assert.equal(calls.actions.length, 1, "Noop trigger action should not send an event to the bot");
});

test("Mobile A2uiSurface openSpace navigates to accessible spaces with panel key and rejects unknown or forbidden spaces", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);

  const surface: A2uiSurfaceData = {
    surfaceId: "gordie-brief-card",
    version: "1.0",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    components: [
      { id: "root", component: "Column", children: ["btn_ok", "btn_name", "btn_deeplink", "btn_forbidden", "btn_unknown"] },
      {
        id: "btn_ok",
        component: "Button",
        variant: "primary",
        child: "lbl_ok",
        action: { functionCall: { "@call": "openSpace", args: { space: "s_mf5nguxqz5", panel: "morning-brief" } } },
      },
      { id: "lbl_ok", component: "Text", text: "Open today's brief" },
      {
        id: "btn_name",
        component: "Button",
        child: "lbl_name",
        action: { functionCall: { "@call": "openSpace", args: { space: "Launch Ops", panel: "status" } } },
      },
      { id: "lbl_name", component: "Text", text: "Open Launch Ops" },
      {
        id: "btn_deeplink",
        component: "Button",
        child: "lbl_deeplink",
        action: { functionCall: { "@call": "openUrl", args: { url: "botkins://space/s_mf5nguxqz5?panel=morning-brief" } } },
      },
      { id: "lbl_deeplink", component: "Text", text: "Deep link brief" },
      {
        id: "btn_forbidden",
        component: "Button",
        child: "lbl_forbidden",
        action: { functionCall: { "@call": "openSpace", args: { space: "s_secret", panel: "vault" } } },
      },
      { id: "lbl_forbidden", component: "Text", text: "Forbidden space" },
      {
        id: "btn_unknown",
        component: "Button",
        child: "lbl_unknown",
        action: { functionCall: { "@call": "openSpace", args: { space: "s_missing" } } },
      },
      { id: "lbl_unknown", component: "Text", text: "Unknown space" },
    ],
    dataModel: {},
  };

  const screen = await mount(el(A2uiSurface, { chatId: "chat-1", surface, rich: true }));
  t.after(screen.unmount);

  const tree = screen.root.root;
  const findBtn = (title: string) => tree.findAllByType("Button" as never).find((b) => b.props.title === title)!;

  // 1. Accessible space by id + panel
  await act(async () => {
    await findBtn("Open today's brief").props.onPress();
  });
  assert.deepEqual(calls.openedSpaces, [{ spaceId: "s_mf5nguxqz5", panelKey: "morning-brief" }]);

  // 2. Accessible space by name + panel
  await act(async () => {
    await findBtn("Open Launch Ops").props.onPress();
  });
  assert.deepEqual(calls.openedSpaces[1], { spaceId: "s_team", panelKey: "status" });

  // 3. openUrl with botkins://space/<id>?panel=<key> routes through the same ACL + openSpace navigation
  await act(async () => {
    await findBtn("Deep link brief").props.onPress();
  });
  assert.deepEqual(calls.openedSpaces[2], { spaceId: "s_mf5nguxqz5", panelKey: "morning-brief" });
  assert.equal(calls.openedLinks.length, 0);

  // 4. Forbidden space (can: null) shows inline error and never navigates
  await act(async () => {
    await findBtn("Forbidden space").props.onPress();
  });
  assert.equal(calls.openedSpaces.length, 3, "Forbidden space must never trigger navigation");
  const dangerTexts1 = tree.findAllByType("T" as never).filter((n) => n.props.color === "danger").map((n) => n.props.children);
  assert.ok(dangerTexts1.some((msg) => typeof msg === "string" && msg.includes("s_secret")), "Inline error should mention forbidden space");

  // 5. Unknown space shows inline error and never navigates
  await act(async () => {
    await findBtn("Unknown space").props.onPress();
  });
  assert.equal(calls.openedSpaces.length, 3, "Unknown space must never trigger navigation");
  const dangerTexts2 = tree.findAllByType("T" as never).filter((n) => n.props.color === "danger").map((n) => n.props.children);
  assert.ok(dangerTexts2.some((msg) => typeof msg === "string" && msg.includes("s_missing")), "Inline error should mention unknown space");
});

test("Mobile A2uiSurface maps primary, default, and borderless Button variants and child Text labels", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);

  const surface: A2uiSurfaceData = {
    surfaceId: "botkins-smoke-20261127",
    version: "1.0",
    components: [
      { id: "root", component: "Row", children: ["b1", "b2", "b3"] },
      { id: "b1", component: "Button", variant: "primary", child: "t1", action: { event: { name: "a1" } } },
      { id: "t1", component: "Text", text: "Test A2UI click" },
      { id: "b2", component: "Button", variant: "default", child: "t2", action: { event: { name: "a2" } } },
      { id: "t2", component: "Text", text: "Default action" },
      { id: "b3", component: "Button", variant: "borderless", child: "t3", action: { event: { name: "a3" } } },
      { id: "t3", component: "Text", text: "Borderless action" },
    ],
    dataModel: {},
  };

  const screen = await mount(el(A2uiSurface, { chatId: "chat-1", surface, rich: true }));
  t.after(screen.unmount);

  const buttons = screen.root.root.findAllByType("Button" as never);
  assert.deepEqual(
    buttons.map((b) => [b.props.title, b.props.variant]),
    [
      ["Test A2UI click", "primary"],
      ["Default action", "secondary"],
      ["Borderless action", "ghost"],
    ],
  );
});

test("Mobile A2uiSurface Table normalizes object columns/rows and preserves compact first column width", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);

  const kvSurface: A2uiSurfaceData = {
    surfaceId: "mobile-table-kv",
    version: "1.0",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    components: [
      { id: "root", component: "Column", children: ["tbl"] },
      {
        id: "tbl",
        component: "Table",
        columns: [
          { key: "area", label: "Area" },
          { key: "detail", label: "Detail" },
        ],
        rows: [
          { area: "Changed", detail: "Updated steering timeout and desktop/mobile Interrupt & send fallback across turns." },
          { area: "Remaining", detail: "Waiting for next release cut on main." },
        ],
      },
    ],
    dataModel: {},
  };

  const screen = await mount(el(A2uiSurface, { chatId: "chat-1", surface: kvSurface, rich: true }));
  t.after(screen.unmount);

  const texts = screen.root.root.findAllByType("T" as never);
  const labels = texts.map((n) => n.props.children);
  assert.ok(labels.includes("Area"));
  assert.ok(labels.includes("Detail"));
  assert.ok(labels.includes("Changed"));
  assert.ok(labels.includes("Remaining"));
  assert.ok(!labels.some((x) => typeof x === "string" && x.includes("[object Object]")));

  const changedNode = texts.find((n) => n.props.children === "Changed");
  const detailNode = texts.find(
    (n) => typeof n.props.children === "string" && n.props.children.includes("Updated steering timeout"),
  );
  assert.ok(changedNode && detailNode);
  assert.equal(changedNode!.props.style.flexShrink, 0);
  assert.ok(changedNode!.props.style.width >= 88, "Compact first column must keep a fixed readable width");
  assert.equal(detailNode!.props.style.flex, 1);

  // In landscape a wide 4-column table wraps in horizontal ScrollView so columns don't crush
  const wideSurface: A2uiSurfaceData = {
    surfaceId: "mobile-table-wide",
    version: "1.0",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    components: [
      { id: "root", component: "Column", children: ["tbl"] },
      {
        id: "tbl",
        component: "Table",
        columns: ["Service", "Region", "Version", "Status"],
        rows: [["Relay", "us-central", "0.18.2", "Healthy"]],
      },
    ],
    dataModel: {},
  };
  windowSize = { width: 844, height: 390 };
  t.after(() => {
    windowSize = { width: 390, height: 844 };
  });
  const wideScreen = await mount(el(A2uiSurface, { chatId: "chat-1", surface: wideSurface, rich: true }));
  t.after(wideScreen.unmount);
  const hScrolls = wideScreen.root.root.findAllByType("ScrollView" as never).filter((s) => s.props.horizontal === true);
  assert.equal(hScrolls.length, 1);
});

test("Mobile A2uiSurface Table stacks a comparison by option in portrait, without sideways scroll", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);
  const surface: A2uiSurfaceData = {
    surfaceId: "mobile-table-compare",
    version: "1.0",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    components: [
      { id: "root", component: "Column", children: ["tbl"] },
      {
        id: "tbl",
        component: "Table",
        columns: ["Criterion", "Firebase", "Play internal"],
        rows: [
          ["Testers install today", "Yes", "No"],
          ["Tester limit", "500", "100"],
        ],
      },
    ],
    dataModel: {},
  };
  const screen = await mount(el(A2uiSurface, { chatId: "chat-1", surface, rich: true }));
  t.after(screen.unmount);
  const labels = screen.root.root.findAllByType("T" as never).map((n) => n.props.children);
  assert.ok(!labels.includes("Criterion"), "the matrix header row is not drawn in portrait");
  assert.deepEqual(
    labels.filter((x) => x === "Firebase" || x === "Play internal"),
    ["Firebase", "Play internal"],
  );
  assert.equal(labels.filter((x) => x === "Tester limit").length, 2);
  assert.equal(
    screen.root.root.findAllByType("ScrollView" as never).filter((s) => s.props.horizontal === true).length,
    0,
  );
});

test("Mobile A2uiSurface copyToClipboard copies text locally with feedback and without agent RPC", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);
  const surface: A2uiSurfaceData = {
    surfaceId: "mobile-pair-copy",
    version: "1.0",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    components: [
      { id: "root", component: "Card", child: "col" },
      { id: "col", component: "Column", children: ["actions"] },
      { id: "actions", component: "Row", children: ["copy_link", "copy_code", "dismiss_btn"] },
      {
        id: "copy_link",
        component: "Button",
        variant: "primary",
        child: "copy_link_lbl",
        action: { functionCall: { "@call": "copyToClipboard", args: { text: "botkins://pair?code=ABCD1234EFGH" } } },
      },
      { id: "copy_link_lbl", component: "Text", text: "Copy link" },
      {
        id: "copy_code",
        component: "Button",
        variant: "default",
        child: "copy_code_lbl",
        action: { functionCall: { "@call": "copyToClipboard", args: { text: "ABCD-1234-EFGH" } } },
      },
      { id: "copy_code_lbl", component: "Text", text: "Copy code" },
      {
        id: "dismiss_btn",
        component: "Button",
        variant: "borderless",
        child: "dismiss_lbl",
        action: { event: { name: "dismiss" } },
      },
      { id: "dismiss_lbl", component: "Text", text: "Dismiss" },
    ],
    dataModel: {},
  };

  const screen = await mount(el(A2uiSurface, { chatId: "chat-1", surface, rich: true }));
  t.after(screen.unmount);

  const buttons = screen.root.root.findAllByType("Button" as never);
  const copyLinkBtn = buttons.find((b) => b.props.title === "Copy link");
  const copyCodeBtn = buttons.find((b) => b.props.title === "Copy code");
  assert.ok(copyLinkBtn && copyCodeBtn);

  await act(async () => {
    await copyLinkBtn.props.onPress();
  });
  assert.deepEqual(calls.copied, ["botkins://pair?code=ABCD1234EFGH"]);
  assert.deepEqual(calls.haptics, ["success"]);
  assert.equal(calls.toasts.at(-1)?.message, "Copied");
  assert.equal(calls.actions.length, 0);
  assert.equal(calls.functions.length, 0);
  assert.equal(
    screen.root.root.findAllByType("Button" as never).some((b) => b.props.title === "Copied"),
    true,
  );

  await act(async () => {
    await copyCodeBtn.props.onPress();
  });
  assert.deepEqual(calls.copied, ["botkins://pair?code=ABCD1234EFGH", "ABCD-1234-EFGH"]);
});

test("Mobile A2uiSurface Phase 1: root Card unwrap, tinted Metric row, zero-LLM CheckBox/ChoicePicker sync, and optimistic ApprovalCard", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);

  const surface: A2uiSurfaceData = {
    surfaceId: "phase1-living",
    version: "1.0",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    components: [
      { id: "root", component: "Card", child: "col" },
      { id: "col", component: "Column", children: ["metrics", "chk", "picker", "appr"] },
      { id: "metrics", component: "Row", children: ["m1", "m2"] },
      { id: "m1", component: "Metric", label: "Active", value: "4" },
      { id: "m2", component: "Metric", label: "Needs you", value: "1", tone: "warning" },
      { id: "chk", component: "CheckBox", label: "Call plumber", value: { "@path": "/todo/plumber" } },
      {
        id: "picker",
        component: "ChoicePicker",
        label: "Priority",
        variant: "mutuallyExclusive",
        value: { "@path": "/priority" },
        options: [
          { label: "Normal", value: "normal" },
          { label: "Urgent", value: "urgent" },
        ],
      },
      {
        id: "appr",
        component: "ApprovalCard",
        title: "Merge PR #42",
        status: "pending",
        approveAction: { event: { name: "approve_pr" } },
        rejectAction: { event: { name: "reject_pr" } },
      },
    ],
    dataModel: { todo: { plumber: false }, priority: ["normal"] },
  };

  let resolveAction!: () => void;
  const pendingAction = new Promise<void>((r) => {
    resolveAction = r;
  });
  const screen = await mount(
    el(A2uiSurface, {
      chatId: "chat-1",
      surface,
      rich: true,
      onAction: async (_cid: string, payload: unknown) => {
        calls.actions.push([_cid, payload]);
        await pendingAction;
      },
    } as any),
  );
  t.after(screen.unmount);

  const tree = screen.root.root;

  // Root Card unwrapped: direct child of outer surface View is Column (not a nested Card View with borderRadius 14)
  const outer = tree.findAllByType("View" as never).find((v) => v.props.accessibilityLabel === "Interactive UI phase1-living");
  assert.ok(outer);
  assert.equal(outer!.props.style.borderRadius, 22);
  const directChild = outer!.children[0] as any;
  assert.equal(directChild.props.style?.[0]?.flexDirection, "column");

  // Warning Metric tile renders amber tint and tabular-nums figure
  const warnMetric = tree.findAllByType("View" as never).find((v) => v.props.accessibilityLabel === "Needs you: 1");
  assert.ok(warnMetric);
  assert.equal(warnMetric!.props.style[0].borderRadius, 14);
  assert.match(String(warnMetric!.props.style[0].backgroundColor), /245,\s*158,\s*11/);
  const warnVal = warnMetric!.findAllByType("T" as never).find((n) => n.props.children === "1");
  assert.deepEqual(warnVal?.props.style?.fontVariant, ["tabular-nums"]);

  // CheckBox toggle renders SVG checkmark + line-through and calls chatA2uiPatchData (NOT chatA2uiAction)
  const chkTap = tree.findAllByType("Tap" as never).find((n) => n.props.accessibilityRole === "checkbox");
  assert.ok(chkTap);
  assert.equal(chkTap!.findAllByType("Polyline" as never).length, 0);
  await act(async () => {
    await chkTap!.props.onPress();
  });
  assert.equal(calls.patches.length, 1);
  assert.deepEqual(calls.patches[0][1], { surfaceId: "phase1-living", path: "/todo/plumber", value: true });
  assert.equal(calls.actions.length, 0, "CheckBox toggle must not trigger an LLM action turn");
  const checkedTap = tree.findAllByType("Tap" as never).find((n) => n.props.accessibilityRole === "checkbox");
  assert.equal(checkedTap!.findAllByType("Polyline" as never).length, 1);
  const chkText = checkedTap!.findAllByType("T" as never).find((n) => n.props.children === "Call plumber");
  assert.equal(chkText?.props.style?.textDecorationLine, "line-through");

  // ChoicePicker selection also persists via chatA2uiPatchData with zero LLM turn
  const urgentChip = tree.findAllByType("Tap" as never).find((n) => n.props.accessibilityLabel === "Urgent");
  assert.ok(urgentChip);
  await act(async () => {
    await urgentChip!.props.onPress();
  });
  assert.equal(calls.patches.length, 2);
  assert.deepEqual(calls.patches[1][1], { surfaceId: "phase1-living", path: "/priority", value: ["urgent"] });
  assert.equal(calls.actions.length, 0);

  // Optimistic ApprovalCard feedback: tapping Approve switches badge to "approved" immediately while action is in-flight
  const approveBtn = tree.findAllByType("Button" as never).find((b) => b.props.title === "Approve");
  assert.ok(approveBtn);
  await act(async () => {
    approveBtn!.props.onPress();
  });
  const badgesAfterTap = tree.findAllByType("Badge" as never).map((b) => b.props.label);
  assert.ok(badgesAfterTap.includes("approved"), "ApprovalCard should optimistically flip to approved immediately");
  assert.equal(calls.actions.length, 1);
  await act(async () => {
    resolveAction();
    await pendingAction;
  });
});

test("Mobile A2uiSurface renders NutritionFacts label rows", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);
  const surface: A2uiSurfaceData = {
    surfaceId: "nf-mobile",
    version: "1.0",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    components: [
      {
        id: "root",
        component: "NutritionFacts",
        subtitle: "Maple Dijon",
        servingSize: "50 g",
        calories: 222,
        nutrients: [
          { name: "Total Fat", amount: "22.4 g", dailyValue: 29 },
          { name: "Saturated Fat", amount: "3.1 g", dailyValue: 16, indent: 1 },
        ],
      },
    ],
    dataModel: {},
  };
  const screen = await mount(el(A2uiSurface, { chatId: "chat-1", surface, rich: true }));
  t.after(screen.unmount);
  const flat = screen.root.root
    .findAllByType("T" as never)
    .flatMap((n) => [n.props.children].flat())
    .filter((c) => typeof c === "string" || typeof c === "number")
    .join("|");
  for (const s of ["Nutrition Facts", "Maple Dijon", "Serving size", "222", "Total Fat", "29%", "Saturated Fat", "16%"]) {
    assert.ok(flat.includes(s), `missing ${s}`);
  }
  const fat = screen.root.root.findAllByType("T" as never).find((n) => n.props.children === "Total Fat");
  assert.equal(fat!.props.weight, "800");
  const sat = screen.root.root.findAllByType("T" as never).find((n) => n.props.children === "Saturated Fat");
  assert.equal(sat!.props.weight, undefined);
});

test("Mobile A2uiSurface Phase 2: all 8 living-card primitives, live labelTemplate, zero-LLM patches, and two-step confirm", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);

  const surface: A2uiSurfaceData = {
    surfaceId: "mobile-phase2",
    version: "1.0",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    components: [
      {
        id: "root",
        component: "Column",
        children: ["sched", "chk", "arow", "pipe", "triage", "ctrl", "cmp", "slots", "prog", "cta", "delBtn"],
      },
      {
        id: "sched",
        component: "ScheduleStrip",
        title: "Today",
        activeId: { "@path": "/activeEvent" },
        items: [
          { id: "e1", time: "9:00 AM", title: "Standup", tone: "lavender" },
          { id: "e2", time: "1:00 PM", title: "Review", tone: "sage" },
        ],
      },
      { id: "chk", component: "Checklist", title: "Tasks", items: { "@path": "/tasks" } },
      {
        id: "arow",
        component: "ActionRow",
        title: "Merge PR #489",
        status: { "@path": "/mergeStatus" },
        actions: [
          {
            id: "merge",
            label: "Merge",
            variant: "primary",
            confirm: { prompt: "Merge PR #489?", confirmLabel: "Confirm merge", tone: "warning" },
            action: { event: { name: "merge_pr" } },
          },
        ],
      },
      { id: "pipe", component: "PipelineStepper", title: "Pipeline", steps: { "@path": "/pipeline" } },
      { id: "triage", component: "TriageList", title: "Inbox", items: { "@path": "/inbox" } },
      { id: "ctrl", component: "ControlGrid", title: "Home", tiles: { "@path": "/devices" } },
      {
        id: "cmp",
        component: "CompareCards",
        title: "Plans",
        selected: { "@path": "/selectedPlan" },
        labelPath: "/selectedPlanLabel",
        options: [
          { id: "pro", title: "Pro", price: "$24", specs: ["Fast"] },
          { id: "max", title: "Max", price: "$49", specs: ["Faster"] },
        ],
      },
      {
        id: "slots",
        component: "SlotGrid",
        title: "Slots",
        selected: { "@path": "/selectedSlot" },
        labelPath: "/selectedSlotLabel",
        days: [
          {
            label: "Tue",
            slots: [
              { id: "s1", label: "10:00 AM", value: "2026-04-19T10:00" },
              { id: "s2", label: "2:30 PM", value: "2026-04-19T14:30" },
            ],
          },
        ],
      },
      { id: "prog", component: "Progress", label: "Dining", value: 640, max: 800, tone: "warning", valueLabel: "$640" },
      {
        id: "cta",
        component: "Button",
        variant: "primary",
        labelTemplate: "Confirm {{selectedSlotLabel}}",
        action: { event: { name: "confirm_slot" } },
      },
      {
        id: "delBtn",
        component: "Button",
        variant: "default",
        labelTemplate: "Delete workspace",
        action: { event: { name: "delete_workspace" } },
      },
    ],
    dataModel: {
      activeEvent: "e1",
      tasks: [
        { id: "t1", label: "Ship PR", checked: false },
        { id: "t2", label: "Write tests", checked: true },
      ],
      mergeStatus: "pending",
      pipeline: [
        { id: "s1", label: "Build", status: "done", progress: 100 },
        { id: "s2", label: "Test", status: "running", progress: 50 },
      ],
      inbox: [
        {
          id: "i1",
          title: "Sam Chen",
          subtitle: "Budget ready",
          status: "open",
          actions: [{ id: "arch", label: "Archive", resolveStatus: "archived" }],
          reply: { draft: "Got it!" },
        },
      ],
      devices: [
        { id: "lock", kind: "confirmToggle", label: "Front Door", value: true, onLabel: "Locked", offLabel: "Unlocked" },
        { id: "water", kind: "counter", label: "Water", value: 16, goal: 64, step: 8, unit: " oz", incrementLabel: "+8 oz" },
      ],
      selectedPlan: "pro",
      selectedPlanLabel: "Pro",
      selectedSlot: "2026-04-19T10:00",
      selectedSlotLabel: "Tue 10:00 AM",
    },
  };

  const screen = await mount(el(A2uiSurface, { chatId: "chat-1", surface, rich: true }));
  t.after(screen.unmount);

  const tree = screen.root.root;
  const allTexts = () => tree.findAllByType("T" as never).map((n) => n.props.children);
  const allButtons = () => tree.findAllByType("Button" as never);

  // Initial render checks: Progress.valueLabel, Checklist counter 1/2, Button.labelTemplate
  assert.ok(allTexts().includes("$640"), "Progress valueLabel should render $640");
  assert.ok(tree.findAllByType("Badge" as never).some((b) => b.props.label === "1/2"), "Checklist should show 1/2 badge");
  assert.ok(allButtons().some((b) => b.props.title === "Confirm Tue 10:00 AM"), "Button labelTemplate should interpolate initially");

  // 1. Checklist toggle patches /tasks/0/checked with zero LLM turn and updates counter to 2/2
  const firstTask = tree.findAllByType("Tap" as never).find((n) => n.props.accessibilityRole === "checkbox" && n.props.accessibilityLabel === "Ship PR");
  assert.ok(firstTask);
  await act(async () => {
    await firstTask!.props.onPress();
  });
  assert.deepEqual(calls.patches.at(-1)?.[1], { surfaceId: "mobile-phase2", path: "/tasks/0/checked", value: true });
  assert.equal(calls.actions.length, 0);
  assert.ok(tree.findAllByType("Badge" as never).some((b) => b.props.label === "2/2"));

  // 2. SlotGrid chip press updates dataModel via batch patch and live-rewrites CTA Button.labelTemplate
  const slot230 = tree.findAllByType("Tap" as never).find((n) => n.props.accessibilityLabel === "Tue 2:30 PM");
  assert.ok(slot230);
  await act(async () => {
    await slot230!.props.onPress();
  });
  assert.equal(calls.actions.length, 0);
  assert.ok(allButtons().some((b) => b.props.title === "Confirm Tue 2:30 PM"), "SlotGrid selection must rewrite Button.labelTemplate live");

  // 3. ActionRow two-step confirm: first press shows inline confirmation, second press dispatches action
  const mergeBtn = allButtons().find((b) => b.props.title === "Merge");
  assert.ok(mergeBtn);
  await act(async () => {
    mergeBtn!.props.onPress();
  });
  assert.equal(calls.actions.length, 0, "ActionRow with confirm must not fire on first tap");
  const confirmMergeBtn = allButtons().find((b) => b.props.title === "Confirm merge");
  assert.ok(confirmMergeBtn);
  await act(async () => {
    await confirmMergeBtn!.props.onPress();
  });
  assert.equal(calls.actions.length, 1);
  assert.equal((calls.actions[0][1] as any).name, "merge_pr");

  // 4. Destructive Button ("Delete workspace") enforces implicit two-step confirmation
  const delBtn = allButtons().find((b) => b.props.title === "Delete workspace");
  assert.ok(delBtn);
  await act(async () => {
    delBtn!.props.onPress();
  });
  assert.equal(calls.actions.length, 1, "Destructive button must ask for confirmation before firing");
  const confirmDelBtn = allButtons().find((b) => b.props.title === "Delete workspace" && b.props.variant === "primary");
  assert.ok(confirmDelBtn);
  await act(async () => {
    await confirmDelBtn!.props.onPress();
  });
  assert.equal(calls.actions.length, 2);
  assert.equal((calls.actions[1][1] as any).name, "delete_workspace");

  // 5. ControlGrid confirmToggle (Front Door) requires inline confirmation before patching
  const lockSwitch = tree.findAllByType("Tap" as never).find((n) => n.props.accessibilityRole === "switch");
  assert.ok(lockSwitch);
  const patchesBeforeLock = calls.patches.length;
  await act(async () => {
    lockSwitch!.props.onPress();
  });
  assert.equal(calls.patches.length, patchesBeforeLock, "confirmToggle must not patch on first press");
  const confirmUnlock = allButtons().find((b) => b.props.title === "Unlocked");
  assert.ok(confirmUnlock);
  await act(async () => {
    await confirmUnlock!.props.onPress();
  });
  assert.equal(calls.patches.length, patchesBeforeLock + 1);
  assert.deepEqual(calls.patches.at(-1)?.[1], { surfaceId: "mobile-phase2", path: "/devices/0/value", value: false });

  // 6. ControlGrid counter increments Water by +8 oz via zero-LLM patch
  const waterBtn = allButtons().find((b) => b.props.title === "+8 oz");
  assert.ok(waterBtn);
  await act(async () => {
    await waterBtn!.props.onPress();
  });
  assert.equal(calls.patches.at(-1)?.[1] && (calls.patches.at(-1)?.[1] as any).value, 24);
});

test("Mobile A2uiSurface Phase 2 review fixes: lock-like toggle confirm, fallback confirm, nextStatus/reply parity, List scope isolation, and bound labelTemplate/CompareCards/Checklist", async (t) => {
  // 1) Plain toggle tile with "Front door" + set_lock + default On/Off requires two-step confirmation
  const lockCalls = makeCalls();
  const { A2uiSurface: LockSurface } = loadSurface(lockCalls);
  const lockData: A2uiSurfaceData = {
    surfaceId: "mob-lock-confirm",
    version: "1.0",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    components: [
      { id: "root", component: "Column", children: ["ctrl", "chk", "cmp", "cta"] },
      { id: "ctrl", component: "ControlGrid", tiles: { "@path": "/devices" } },
      { id: "chk", component: "Checklist", items: { "@path": "/tasks" } },
      {
        id: "cmp",
        component: "CompareCards",
        selected: { "@path": "/selectedPlan" },
        options: [
          { id: "opt1", value: "starter_plan", title: "Starter" },
          { id: "opt2", value: "pro_plan", title: "Pro" },
        ],
      },
      {
        id: "cta",
        component: "Button",
        variant: "primary",
        labelTemplate: { "@path": "/ctaTemplate" },
        action: { event: { name: "buy_plan" } },
      },
    ],
    dataModel: {
      devices: [
        null,
        { id: "front-door", kind: "toggle", label: "Front door", value: false, action: { event: { name: "set_lock" } } },
        { id: "steps", kind: "counter", label: "Steps", value: 2000, target: 8000, step: 500, unit: "" },
      ],
      tasks: [
        null,
        { id: "t1", label: "Inspect PR", done: false, actionLabel: "Open", action: { event: { name: "open_pr" } } },
      ],
      selectedPlan: "starter_plan",
      ctaTemplate: "Select {{selectedPlan}}",
    },
  };

  const s1 = await mount(el(LockSurface, { chatId: "chat-1", surface: lockData, rich: true }));
  t.after(s1.unmount);

  const tree1 = s1.root.root;
  // Bound Button.labelTemplate resolves @path and interpolates
  assert.ok(tree1.findAllByType("Button" as never).some((b) => b.props.title === "Select starter_plan"));
  // Counter tile reads tile.target
  assert.ok(tree1.findAllByType("T" as never).some((n) => n.props.children === "2000/8000"));

  // Lock toggle requires two-step confirm and patches source index 1 (after leading null)
  const doorSwitch = tree1.findAllByType("Tap" as never).find((n) => n.props.accessibilityRole === "switch");
  assert.ok(doorSwitch);
  await act(async () => {
    doorSwitch!.props.onPress();
  });
  assert.equal(lockCalls.actions.length, 0, "Front door toggle must not fire on first press");
  assert.equal(lockCalls.patches.length, 0, "Front door toggle must not patch on first press");
  const confirmOn = tree1.findAllByType("Button" as never).find((b) => b.props.title === "On");
  assert.ok(confirmOn);
  await act(async () => {
    await confirmOn!.props.onPress();
  });
  assert.equal(lockCalls.actions.length, 1);
  assert.equal((lockCalls.actions[0][1] as any).name, "set_lock");
  assert.deepEqual(lockCalls.patches[0][1], { surfaceId: "mob-lock-confirm", path: "/devices/1/value", value: true });

  // Checklist reads item.action + actionLabel and patches source index 1
  const openTaskBtn = tree1.findAllByType("Button" as never).find((b) => b.props.title === "Open");
  assert.ok(openTaskBtn, "Checklist must render item.actionLabel button");
  await act(async () => {
    await openTaskBtn!.props.onPress();
  });
  assert.equal((lockCalls.actions.at(-1)?.[1] as any).name, "open_pr");

  // CompareCards uses option.value ("pro_plan") instead of option.id ("opt2")
  const proCard = tree1.findAllByType("Tap" as never).find((n) => n.props.accessibilityLabel === "Pro");
  assert.ok(proCard);
  await act(async () => {
    await proCard!.props.onPress();
  });
  assert.deepEqual(lockCalls.patches.at(-1)?.[1], { surfaceId: "mob-lock-confirm", path: "/selectedPlan", value: "pro_plan" });
  assert.ok(tree1.findAllByType("Button" as never).some((b) => b.props.title === "Select pro_plan"));

  // 2) An unknown component still has to use the safe action fallback.
  const fbCalls = makeCalls();
  const { A2uiSurface: FbSurface } = loadSurface(fbCalls);
  const fbData: A2uiSurfaceData = {
    surfaceId: "mob-fb-confirm",
    version: "1.0",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    components: [
      { id: "root", component: "Column", children: ["arow", "future"] },
      { id: "future", component: "FutureWidget" },
      {
        id: "arow",
        component: "ActionRow",
        title: "Front door",
        status: "pending",
        actions: [{ id: "unlock", label: "Unlock", variant: "primary", action: { event: { name: "unlock_door" } } }],
      },
    ],
    dataModel: {},
  };
  const s2 = await mount(el(FbSurface, { chatId: "chat-1", surface: fbData, rich: false }));
  t.after(s2.unmount);
  const fbUnlockBtn = s2.root.root.findAllByType("Button" as never).find((b) => b.props.title === "Unlock");
  assert.ok(fbUnlockBtn);
  await act(async () => {
    fbUnlockBtn!.props.onPress();
  });
  assert.equal(fbCalls.actions.length, 0, "Mobile fallback must require two-step confirmation for unlock");
  const fbConfirmBtn = s2.root.root.findAllByType("Button" as never).find((b) => b.props.title === "Unlock" && b.props.variant === "primary");
  assert.ok(fbConfirmBtn);
  await act(async () => {
    await fbConfirmBtn!.props.onPress();
  });
  assert.equal(fbCalls.actions.length, 1);
  assert.equal((fbCalls.actions[0][1] as any).name, "unlock_door");

  // 3 & 4) Mobile ActionRow + TriageList use nextStatus, labelTemplate, and TriageList catalog reply flow (draft, draftPathPrefix, replyAction, kind: "reply")
  const triageCalls = makeCalls();
  const { A2uiSurface: TriageSurface } = loadSurface(triageCalls);
  const triageData: A2uiSurfaceData = {
    surfaceId: "mob-triage-next",
    version: "1.0",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    components: [
      { id: "root", component: "Column", children: ["arow", "triage"] },
      {
        id: "arow",
        component: "ActionRow",
        title: "Notice",
        status: { "@path": "/noticeStatus" },
        actions: [
          { id: "skip", labelTemplate: "Skip {{noticeTarget}}", nextStatus: "dismissed", action: { event: { name: "noop" } } },
        ],
      },
      {
        id: "triage",
        component: "TriageList",
        draftPathPrefix: "/drafts",
        items: { "@path": "/inbox" },
      },
    ],
    dataModel: {
      noticeStatus: "pending",
      noticeTarget: "alert",
      drafts: { m1: "Initial" },
      inbox: [
        {
          id: "m1",
          title: "Pat",
          status: "open",
          actions: [
            { id: "reply", kind: "reply", label: "Reply" },
            { id: "snooze", label: "Snooze", nextStatus: "snoozed", action: { event: { name: "snooze_mail" } } },
          ],
          replyAction: { event: { name: "send_mail_reply" } },
        },
      ],
    },
  };
  const s3 = await mount(el(TriageSurface, { chatId: "chat-1", surface: triageData, rich: true }));
  t.after(s3.unmount);

  const skipBtn = s3.root.root.findAllByType("Button" as never).find((b) => b.props.title === "Skip alert");
  assert.ok(skipBtn, "ActionRow must interpolate labelTemplate");
  await act(async () => {
    await skipBtn!.props.onPress();
  });
  assert.deepEqual(triageCalls.patches[0][1], { surfaceId: "mob-triage-next", path: "/noticeStatus", value: "dismissed" });

  // Clicking TriageList Reply opens drawer (does NOT resolve immediately), then typing + Send fires replyAction with draft
  const replyBtn = s3.root.root.findAllByType("Button" as never).find((b) => b.props.title === "Reply");
  assert.ok(replyBtn);
  await act(async () => {
    replyBtn!.props.onPress();
  });
  assert.equal(triageCalls.actions.length, 0, "Reply button must open draft drawer, not resolve immediately");
  const draftInput = s3.root.root.findAllByType("TextInput" as never)[0];
  assert.ok(draftInput);
  assert.equal(draftInput.props.value, "Initial");
  await act(async () => {
    draftInput.props.onChangeText("On it today!");
  });
  const sendBtn = s3.root.root.findAllByType("Button" as never).find((b) => b.props.title === "Send");
  assert.ok(sendBtn);
  await act(async () => {
    await sendBtn!.props.onPress();
  });
  assert.equal(triageCalls.actions.length, 1);
  assert.equal((triageCalls.actions[0][1] as any).name, "send_mail_reply");
  assert.equal((triageCalls.actions[0][1] as any).context.draft, "On it today!");

  // 5) List template rows isolate pendingConfirm per row via scopePath
  const listCalls = makeCalls();
  const { A2uiSurface: ListSurface } = loadSurface(listCalls);
  const listData: A2uiSurfaceData = {
    surfaceId: "mob-list-scope",
    version: "1.0",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    components: [
      { id: "root", component: "List", children: { componentId: "row_tpl", path: "/rows" } },
      {
        id: "row_tpl",
        component: "ActionRow",
        title: { "@path": "title" },
        status: { "@path": "status" },
        actions: [{ id: "del", label: "Delete", action: { event: { name: "delete_pr" } } }],
      },
    ],
    dataModel: {
      rows: [
        { title: "PR #1", status: "pending" },
        { title: "PR #2", status: "pending" },
      ],
    },
  };
  const s4 = await mount(el(ListSurface, { chatId: "chat-1", surface: listData, rich: true }));
  t.after(s4.unmount);
  const delBtns = s4.root.root.findAllByType("Button" as never).filter((b) => b.props.title === "Delete");
  assert.equal(delBtns.length, 2);
  await act(async () => {
    delBtns[0].props.onPress();
  });
  const cancelBtns = s4.root.root.findAllByType("Button" as never).filter((b) => b.props.title === "Cancel");
  assert.equal(cancelBtns.length, 1, "Arming confirmation on List row 0 must NOT arm row 1");
});

test("Mobile A2uiSurface: vertical CardDeck, HeroArtifact variants, Frost OptionList and narrow screens", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);

  const surface: A2uiSurfaceData = {
    surfaceId: "mobile-phase3-deck",
    version: "1.0",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    components: [
      {
        id: "root",
        component: "CardDeck",
        title: "Morning Focus Deck",
        subtitle: "2 quick items",
        activeIndex: { "@path": "/deck/activeIndex" },
        completedPath: "/deck/completed",
        allowSkip: true,
        completeTitle: "All done!",
        completeSubtitle: "Ready for the day.",
        steps: [
          { id: "cal", label: "Calendar", icon: "calendar", child: "step1" },
          { id: "parity", label: "Checks", icon: "checkCircle", child: "step2" },
        ],
      },
      { id: "step1", component: "Column", children: ["hero_cal", "sheet_opt", "live_cta"] },
      {
        id: "hero_cal",
        component: "HeroArtifact",
        variant: "calendar",
        tone: "lavender",
        eyebrow: "Tue Apr 21",
        title: "Design sync conflict",
        items: [
          { id: "c1", time: "2:00 PM", label: "Design sync", status: "conflict" },
          { id: "c2", time: "4:00 PM", label: "Open window", status: "open" },
        ],
      },
      {
        id: "sheet_opt",
        component: "OptionList",
        presentation: "sheet",
        title: "Reschedule sync",
        subtitle: "Pick a free slot",
        triggerLabelTemplate: "Pick slot ({{slotLabel}})",
        confirmLabelTemplate: "Confirm {{slotLabel}}",
        selected: { "@path": "/slot" },
        labelPath: "/slotLabel",
        options: [
          { id: "o1", value: "thu_10", title: "Thu 10:00 AM", subtitle: "All free", badge: "Best" },
          { id: "o2", value: "fri_14", title: "Fri 2:00 PM", subtitle: "Open", badge: "Open" },
        ],
        action: { event: { name: "move_meeting" } },
      },
      {
        id: "live_cta",
        component: "Button",
        variant: "default",
        labelTemplate: "Slot: {{slotLabel}}",
        action: { event: { name: "noop" } },
      },
      {
        id: "step2",
        component: "Column",
        children: [
          "hero_pr",
          "hero_weather",
          "hero_bill",
          "hero_home",
          "hero_habits",
          "hero_team",
          "hero_metric",
          "inline_opt",
          "sched",
          "chk",
          "pipe",
          "triage",
          "ctrl",
          "cmp",
          "slots",
          "arow",
        ],
      },
      {
        id: "hero_pr",
        component: "HeroArtifact",
        variant: "pr-checks",
        tone: "sage",
        title: "PR #491",
        additions: 120,
        deletions: 14,
        items: [{ id: "k1", label: "CI", status: "pass" }],
      },
      { id: "hero_weather", component: "HeroArtifact", variant: "weather", tone: "peach", title: "Sunny", value: "74°" },
      { id: "hero_bill", component: "HeroArtifact", variant: "receipt", tone: "peach", title: "Internet", value: "$79" },
      { id: "hero_home", component: "HeroArtifact", variant: "home-scene", tone: "sage", title: "Home", items: [{ id: "h1", label: "Desk", status: "on" }] },
      { id: "hero_habits", component: "HeroArtifact", variant: "habit-rings", tone: "sage", title: "Rings", items: [{ id: "r1", label: "Move", progress: 80 }] },
      { id: "hero_team", component: "HeroArtifact", variant: "bot-team", tone: "blue", title: "Squad", items: [{ id: "b1", label: "Glory", subtitle: "Code" }] },
      { id: "hero_metric", component: "HeroArtifact", variant: "metric-hero", tone: "neutral", title: "Focus", value: "95%", delta: "+5%" },
      {
        id: "inline_opt",
        component: "OptionList",
        presentation: "inline",
        title: "Merge mode",
        selected: { "@path": "/mergeMode" },
        options: [
          { id: "sq", value: "squash", title: "Squash" },
          { id: "rb", value: "rebase", title: "Rebase" },
        ],
      },
      {
        id: "sched",
        component: "ScheduleStrip",
        title: "Schedule",
        items: [{ id: "e1", time: "9:00 AM", title: "Standup" }],
      },
      {
        id: "chk",
        component: "Checklist",
        title: "Tasks",
        items: [{ id: "t1", label: "Long checklist item that wraps cleanly on narrow iPhone screens", done: false, pill: "Due" }],
      },
      {
        id: "pipe",
        component: "PipelineStepper",
        title: "Deploy",
        subtitle: "Release 0.17.35",
        steps: [{ id: "p1", label: "Build", status: "done", progress: 100 }],
      },
      {
        id: "triage",
        component: "TriageList",
        title: "Inbox",
        items: [{ id: "m1", title: "Sam", subtitle: "Ping", status: "open", actions: [{ id: "arch", label: "Archive" }] }],
      },
      {
        id: "ctrl",
        component: "ControlGrid",
        title: "Home",
        columns: 3,
        tiles: [
          { id: "temp", kind: "stepper", label: "Thermostat", value: 70, min: 60, max: 80, step: 1, unit: "°" },
          { id: "lamp", kind: "toggle", label: "Desk lamp", value: true },
        ],
      },
      {
        id: "cmp",
        component: "CompareCards",
        title: "Plans",
        columns: 2,
        selected: { "@path": "/plan" },
        options: [
          { id: "p1", title: "Pro", price: "$24", specs: ["Fast"] },
          { id: "p2", title: "Max", price: "$49", specs: ["Faster"] },
        ],
      },
      {
        id: "slots",
        component: "SlotGrid",
        title: "Slots",
        selected: { "@path": "/slot" },
        days: [{ label: "Tue", slots: [{ id: "s1", label: "10:00 AM", value: "thu_10" }] }],
      },
      {
        id: "arow",
        component: "ActionRow",
        title: "Approve release",
        status: { "@path": "/releaseStatus" },
        actions: [{ id: "ok", label: "Approve", variant: "primary", action: { event: { name: "approve_release" } } }],
      },
    ],
    dataModel: {
      deck: { activeIndex: 0, completed: {} },
      slot: "thu_10",
      slotLabel: "Thu 10:00 AM",
      mergeMode: "squash",
      plan: "p1",
      releaseStatus: "pending",
    },
  };

  const screen = await mount(el(A2uiSurface, { chatId: "chat-1", surface, rich: true }));
  t.after(screen.unmount);

  const tree = screen.root.root;
  const allTexts = () => tree.findAllByType("T" as never).map((n) => n.props.children);
  const allButtons = () => tree.findAllByType("Button" as never);

  // All steps share the body scroll, even on narrow phones.
  const snapScrollers = tree.findAllByType("ScrollView" as never).filter((s) => typeof s.props.snapToInterval === "number" && s.props.decelerationRate === "fast");
  assert.equal(snapScrollers.length, 0);
  assert.ok(allTexts().includes("Release 0.17.35"), "Mobile PipelineStepper must render subtitle");
  assert.ok(allTexts().includes("Design sync conflict"), "HeroArtifact calendar title should render");
  assert.ok(allTexts().includes("95%"), "HeroArtifact metric-hero value should render");

  // Narrow-screen parity inside CardDeck: CompareCards stacks at 100% width and ScheduleStrip sets nestedScrollEnabled
  const compareRadio = tree.findAllByType("Tap" as never).find((n) => n.props.accessibilityRole === "radio" && n.props.accessibilityLabel === "Pro");
  assert.ok(compareRadio);
  assert.equal(compareRadio!.props.style.width, "100%", "CompareCards inside CardDeck must stack to 100% width on narrow screens");
  assert.ok(
    tree.findAllByType("ScrollView" as never).some((s) => s.props.horizontal && s.props.nestedScrollEnabled),
    "Horizontal ScrollViews inside CardDeck must enable nestedScrollEnabled",
  );

  // Open blurred sheet OptionList, select Fri 2:00 PM, confirm -> patches /slot + /slotLabel, updates Button.labelTemplate, auto-advances deck
  const triggerBtn = allButtons().find((b) => b.props.title === "Pick slot (Thu 10:00 AM)");
  assert.ok(triggerBtn);
  await act(async () => {
    triggerBtn!.props.onPress();
  });
  const sheetModal = tree.findAllByType("Modal" as never).find((m) => m.props.visible === true);
  assert.ok(sheetModal, "OptionList presentation=sheet must open RNModal bottom sheet");
  assert.ok(sheetModal!.findAllByType("BlurView" as never).length >= 1, "Mobile OptionList sheet must use translucent BlurView");

  const friChip = sheetModal!.findAllByType("Tap" as never).find((n) => n.props.accessibilityRole === "radio" && n.props.accessibilityLabel === "Fri 2:00 PM");
  assert.ok(friChip);
  await act(async () => {
    friChip!.props.onPress();
  });
  const confirmSheetBtn = sheetModal!.findAllByType("Button" as never).find((b) => b.props.title === "Confirm Fri 2:00 PM");
  assert.ok(confirmSheetBtn, "Sheet CTA must live-update to Confirm Fri 2:00 PM");
  await act(async () => {
    await confirmSheetBtn!.props.onPress();
  });

  assert.ok(
    calls.patches.some(([, p]: any) => Array.isArray(p.patches) && p.patches.some((x: any) => x.path === "/slot" && x.value === "fri_14")),
    "Confirming sheet must persist @path via chat.a2uiPatchData",
  );
  assert.ok(
    calls.patches.some(([, p]: any) => Array.isArray(p.patches) && p.patches.some((x: any) => x.path === "/deck/activeIndex" && x.value === 1)),
    "Confirming sheet inside CardDeck must persist activeIndex advance via chat.a2uiPatchData",
  );
  assert.ok(allButtons().some((b) => b.props.title === "Slot: Fri 2:00 PM"), "External Button.labelTemplate must live-update after sheet confirm");

  // Complete step 2 via ActionRow -> All done! completion card renders
  const approveBtn = allButtons().find((b) => b.props.title === "Approve");
  assert.ok(approveBtn);
  await act(async () => {
    await approveBtn!.props.onPress();
  });
  assert.ok(allTexts().includes("All done!"), "Resolving all CardDeck steps must render the All done! completion summary card");
});

test("Mobile A2uiSurface Phase 3 review fixes: confirmations, fresh model on commit, pr-checks status, literal pending status, live auto-advance, disabled sheet options, null hero items, and non-button trigger", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);
  let surface: any = {
    surfaceId: "p3-review-mob",
    version: "1.0",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    sendDataModel: true,
    updatedAt: 1,
    components: [
      {
        id: "root",
        component: "CardDeck",
        title: "Critical mobile deck",
        activeIndex: { "@path": "/deck/activeIndex" },
        completedPath: "/deck/completed",
        confirm: { prompt: "Delete mobile cache?", confirmLabel: "Yes, delete", tone: "negative" },
        completeActionLabel: "Delete cache",
        completeAction: { event: { name: "delete_cache" } },
        steps: [
          { id: "s1", label: "One", status: "pending", child: "step1" },
          { id: "s2", label: "Two", status: "pending", child: "step2" },
          { id: "s3", label: "Three", status: "pending", child: "step3" },
        ],
      },
      {
        id: "step1",
        component: "Column",
        children: ["hero_pr", "hero_rings", "sheet_non_btn", "sheet_btn_wrap", "inline_confirm_opt", "list_in_deck"],
      },
      {
        id: "hero_pr",
        component: "HeroArtifact",
        variant: "pr-checks",
        tone: "blue",
        title: "CI",
        items: [
          null,
          { id: "c1", label: "FailNeg", status: "negative" },
          { id: "c2", label: "FailErr", status: "error" },
          { id: "c3", label: "OkPass", status: "pass" },
          { id: "c4", label: "UnknownSt", status: "skipped" },
        ],
      },
      {
        id: "hero_rings",
        component: "HeroArtifact",
        variant: "habit-rings",
        tone: "sage",
        items: [{ id: "h1", label: "Steps", value: 5000, max: 10000 }],
      },
      { id: "non_btn_trigger", component: "Text", text: "Tap text to open sheet" },
      {
        id: "sheet_non_btn",
        component: "OptionList",
        presentation: "sheet",
        title: "Non-button sheet",
        trigger: "non_btn_trigger",
        selected: { "@path": "/choice" },
        completeStep: false,
        options: [
          { id: "d1", title: "Disabled Opt", value: "dis", disabled: true },
          { id: "e1", title: "Enabled Opt", value: "en_1" },
        ],
        action: {
          event: {
            name: "commit_mob_choice",
            context: { boundChoice: { "@path": "/choice" } },
          },
        },
      },
      {
        id: "btn_trigger_id",
        component: "Button",
        child: "btn_trigger_txt",
        action: { event: { name: "must_never_fire_on_mob_trigger" } },
      },
      { id: "btn_trigger_txt", component: "Text", text: "Button sheet trigger" },
      {
        id: "sheet_btn_wrap",
        component: "OptionList",
        presentation: "sheet",
        title: "Button trigger sheet",
        trigger: "btn_trigger_id",
        selected: { "@path": "/choice2" },
        options: [{ id: "x1", title: "Only Option", value: "x1" }],
      },
      {
        id: "inline_confirm_opt",
        component: "OptionList",
        presentation: "inline",
        title: "Danger inline",
        confirm: { prompt: "Wipe prod?", confirmLabel: "Yes, wipe", tone: "negative" },
        options: [{ id: "wipe", title: "Wipe", value: "wipe" }],
        action: { event: { name: "wipe_prod" } },
      },
      {
        id: "list_in_deck",
        component: "List",
        children: { componentId: "list_row", path: "/rows" },
      },
      {
        id: "list_row",
        component: "ActionRow",
        title: { "@path": "label" },
        actions: [{ id: "done", label: "Finish Row", variant: "primary", action: { event: { name: "finish_row" } } }],
      },
      { id: "step2", component: "Text", text: "Second slide" },
      { id: "step3", component: "Text", text: "Third slide" },
    ],
    dataModel: {
      deck: { activeIndex: 0, completed: {} },
      choice: "stale_val",
      choice2: "",
      rows: [{ label: "Task A" }],
    },
  };

  const screen = await mount(el(A2uiSurface, { chatId: "chat-p3-mob", surface, rich: true }));
  t.after(screen.unmount);

  const tree = screen.root.root;
  const allTexts = () => tree.findAllByType("T" as never).map((n) => n.props.children);
  const allButtons = () => tree.findAllByType("Button" as never);

  // P2 #11 + P2 #12: Null item tolerated and value/max habit ring computes 50%
  assert.ok(allTexts().includes("50%"), "Mobile habit-rings must compute percentage from value/max");

  // P1 #6: pr-checks dots never turn green for negative/error/unknown
  const checkViews = tree.findAllByType("View" as never).filter(
    (v) => v.props.style && typeof v.props.style === "object" && v.props.style.width === 7 && v.props.style.height === 7,
  );
  const dotColors = checkViews.map((v) => v.props.style.backgroundColor);
  assert.ok(dotColors.filter((c) => c === "#10B981").length === 1, "Only explicit pass check should render green dot");
  assert.ok(dotColors.filter((c) => c === "#ef4444").length === 2, "negative and error checks must render danger red dots");

  // P1 #1: Button trigger on OptionList sheet opens sheet without firing its own event action
  const trigBtn = allButtons().find((b) => b.props.title === "Button sheet trigger");
  assert.ok(trigBtn);
  await act(async () => {
    trigBtn!.props.onPress();
  });
  assert.equal(calls.actions.length, 0, "Sheet Button trigger must not fire its own action");
  const closeBtn = tree.findAllByType("Tap" as never).find((n) => n.props.accessibilityLabel === "Close picker");
  assert.ok(closeBtn);
  await act(async () => {
    closeBtn!.props.onPress();
  });

  // P2 #13 + P2 #10 + P1 #2: Non-button trigger wrapped in Tap opens sheet, picks enabled default, and commits fresh model
  const nonBtnTap = tree.findAllByType("Tap" as never).find((n) => n.props.accessibilityRole === "button" && n.props.accessibilityLabel === "Non-button sheet");
  assert.ok(nonBtnTap, "Non-button OptionList sheet trigger must be wrapped in an accessible Tap");
  await act(async () => {
    nonBtnTap!.props.onPress();
  });
  const sheetModal = tree.findAllByType("Modal" as never).find((m) => m.props.visible === true);
  assert.ok(sheetModal);
  const confirmSheetBtn = sheetModal!.findAllByType("Button" as never).find((b) => b.props.title.includes("Enabled Opt"));
  assert.ok(confirmSheetBtn, "Mobile sheet must skip disabled option and select Enabled Opt");
  await act(async () => {
    await confirmSheetBtn!.props.onPress();
  });
  assert.equal(calls.actions.length, 1);
  const [, actPayload]: any = calls.actions[0];
  assert.equal(actPayload.name, "commit_mob_choice");
  assert.equal(actPayload.context.boundChoice, "en_1", "Mobile OptionList action context must reflect newly patched value");
  assert.equal(actPayload.dataModel.choice, "en_1", "Mobile OptionList sendDataModel must reflect newly patched value");

  // P1 #1: Inline OptionList confirm gates destructive action
  const wipeRadio = tree.findAllByType("Tap" as never).find((n) => n.props.accessibilityRole === "radio" && n.props.accessibilityLabel === "Wipe");
  assert.ok(wipeRadio);
  await act(async () => {
    wipeRadio!.props.onPress();
  });
  assert.equal(calls.actions.length, 1, "Inline OptionList with confirm must not dispatch on first tap");
  assert.ok(allTexts().includes("Wipe prod?"));
  const cancelWipe = allButtons().find((b) => b.props.title === "Cancel");
  await act(async () => {
    cancelWipe!.props.onPress();
  });

  // P2 #9 + P2 #7: ActionRow inside List inside CardDeck preserves deck context and resolves step 1 despite literal status: "pending"
  const listDoneBtn = allButtons().find((b) => b.props.title === "Finish Row");
  assert.ok(listDoneBtn);
  await act(async () => {
    await listDoneBtn!.props.onPress();
  });
  assert.ok(
    calls.patches.some(([, p]: any) => Array.isArray(p.patches) && p.patches.some((x: any) => x.path === "/deck/activeIndex" && x.value === 1)),
    "ActionRow inside List inside CardDeck must resolve step 1 and advance activeIndex to 1",
  );

  // P2 #8: Live dataModel update resolving step 2 auto-advances activeIndex to 2 (step 3)
  const midSurface = {
    ...surface,
    updatedAt: 2,
    dataModel: {
      ...surface.dataModel,
      deck: { activeIndex: 1, completed: { s1: "done", s2: "done" } },
    },
  };
  await act(async () => {
    screen.root.update(el(A2uiSurface, { chatId: "chat-p3-mob", surface: midSurface, rich: true }));
  });
  assert.ok(
    calls.patches.some(
      ([, p]: any) =>
        (p.path === "/deck/activeIndex" && p.value === 2) ||
        (Array.isArray(p.patches) && p.patches.some((x: any) => x.path === "/deck/activeIndex" && x.value === 2)),
    ),
    "Mobile live dataModel update resolving active step 2 must auto-advance activeIndex to step 3",
  );

  // Resolving final step 3 shows All done! and gates completeAction behind confirmation (P1 #1)
  const nextSurface = {
    ...surface,
    updatedAt: 3,
    dataModel: {
      ...surface.dataModel,
      deck: { activeIndex: 2, completed: { s1: "done", s2: "done", s3: "done" } },
    },
  };
  await act(async () => {
    screen.root.update(el(A2uiSurface, { chatId: "chat-p3-mob", surface: nextSurface, rich: true }));
  });
  assert.ok(allTexts().includes("All done!"), "Live dataModel update resolving final step must show All done!");
  const completeBtn = allButtons().find((b) => b.props.title === "Delete cache");
  assert.ok(completeBtn);
  const actionsBeforeComplete = calls.actions.length;
  await act(async () => {
    completeBtn!.props.onPress();
  });
  assert.equal(calls.actions.length, actionsBeforeComplete, "CardDeck completeAction must require confirmation before firing");
  assert.ok(allTexts().includes("Delete mobile cache?"));
  const confirmDelBtn = allButtons().find((b) => b.props.title === "Yes, delete");
  assert.ok(confirmDelBtn);
  await act(async () => {
    confirmDelBtn!.props.onPress();
  });
  assert.equal(calls.actions.length, actionsBeforeComplete + 1);
  assert.equal((calls.actions[calls.actions.length - 1] as any)[1].name, "delete_cache");
});

test("Mobile A2uiSurface editorial polish: single-shell framing, HeroArtifact calendar single title, and frameless single-HTML render_card", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);

  // 1) Root Card wrapping HeroArtifact (calendar) renders frameless outer View and prints title once
  const calSurface: A2uiSurfaceData = {
    surfaceId: "mob-cal-single",
    version: "1.0",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    state: "dispatched",
    dispatchedBotName: "Gordie",
    dispatchedChatId: "chat-gordie",
    components: [
      { id: "root", component: "Card", child: "hero_cal" },
      {
        id: "hero_cal",
        component: "HeroArtifact",
        variant: "calendar",
        eyebrow: "Thursday",
        title: "Afternoon schedule",
        items: [{ id: "e1", time: "2:00 PM", label: "Design review", subtitle: "Studio" }],
      },
    ],
  };
  const calScreen = await mount(el(A2uiSurface, { chatId: "chat-ed-mob", surface: calSurface, rich: true }));
  t.after(calScreen.unmount);
  const calTree = calScreen.root.root;
  const framelessOuter = calTree.findAllByType("View" as never).find((v) => v.props.testID === "a2ui-surface-frameless-mob-cal-single");
  assert.ok(framelessOuter, "Root Card -> HeroArtifact must render with frameless outer surface container");
  assert.equal(framelessOuter!.props.style.borderWidth, undefined, "Frameless outer View must not draw a second card border");
  assert.equal(framelessOuter!.props.style.padding, undefined, "Frameless outer View must not add dead outer padding");
  const titleNodes = calTree.findAllByType("T" as never).filter((n) => n.props.children === "Afternoon schedule");
  assert.equal(titleNodes.length, 1, "HeroArtifact calendar with both eyebrow and title must render title exactly once");
  // Dispatched footer still renders cleanly
  assert.ok(
    calTree.findAllByType("T" as never).some((n) => n.props.children === "Dispatched to Gordie"),
    "Dispatched footer must still render on frameless surfaces",
  );

  // 2) Root CardDeck renders framelessly and unwraps Card inside a slide
  const deckSurface: A2uiSurfaceData = {
    surfaceId: "mob-deck-single",
    version: "1.0",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    components: [
      {
        id: "root",
        component: "CardDeck",
        title: "Briefing",
        steps: [{ id: "s1", label: "Step 1", child: "slide_card" }],
      },
      { id: "slide_card", component: "Card", child: "slide_txt" },
      { id: "slide_txt", component: "Text", text: "Unwrapped slide text" },
    ],
  };
  const deckScreen = await mount(el(A2uiSurface, { chatId: "chat-ed-mob", surface: deckSurface, rich: true }));
  t.after(deckScreen.unmount);
  const deckTree = deckScreen.root.root;
  assert.ok(
    deckTree.findAllByType("View" as never).some((v) => v.props.testID === "a2ui-surface-frameless-mob-deck-single"),
    "Root CardDeck must render framelessly",
  );
  assert.ok(
    deckTree.findAllByType("T" as never).some((n) => n.props.children === "Unwrapped slide text"),
    "Unwrapped CardDeck slide content must render",
  );

  // 3) Root NutritionFacts renders framelessly
  const nfSurface: A2uiSurfaceData = {
    surfaceId: "mob-nf-single",
    version: "1.0",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    components: [{ id: "root", component: "NutritionFacts", title: "Nutrition Facts", calories: 180 }],
  };
  const nfScreen = await mount(el(A2uiSurface, { chatId: "chat-ed-mob", surface: nfSurface, rich: true }));
  t.after(nfScreen.unmount);
  assert.ok(
    nfScreen.root.root.findAllByType("View" as never).some((v) => v.props.testID === "a2ui-surface-frameless-mob-nf-single"),
    "Root NutritionFacts must render framelessly",
  );

  // 4) Frameless single-HTML render_card contract in Messages.tsx
  const messagesSrc = fs.readFileSync(new URL("../src/features/chat/Messages.tsx", import.meta.url), "utf8");
  assert.ok(
    messagesSrc.includes("singleHtml") && messagesSrc.includes('card.blocks[0]?.type === "html"'),
    "Messages.tsx must detect single-HTML render_card and render it framelessly",
  );
});

test("Mobile A2uiSurface preview mode isolates all host fallbacks while keeping in-memory state and reset working", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);

  const surface: A2uiSurfaceData = {
    surfaceId: "mobile-preview-isolated",
    version: "1.0",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    components: [
      { id: "root", component: "Column", children: ["chk", "btnAction", "btnCopy", "btnSpace", "btnUrl", "img", "aud"] },
      { id: "chk", component: "CheckBox", label: "Local preview item", value: { "@path": "/done" } },
      { id: "btnAction", component: "Button", child: "lbl1", action: { event: { name: "message_bot" } } },
      { id: "lbl1", component: "Text", text: "Message bot" },
      { id: "btnCopy", component: "Button", child: "lbl2", action: { functionCall: { call: "copyToClipboard", args: { text: "secret" } } } },
      { id: "lbl2", component: "Text", text: "Copy text" },
      { id: "btnSpace", component: "Button", child: "lbl3", action: { functionCall: { call: "openSpace", args: { space: "Today" } } } },
      { id: "lbl3", component: "Text", text: "Open space" },
      { id: "btnUrl", component: "Button", child: "lbl4", action: { functionCall: { call: "openUrl", args: { url: "https://example.com" } } } },
      { id: "lbl4", component: "Text", text: "Open link" },
      { id: "img", component: "Image", url: "https://remote.example/pixel.png", alt: "Remote pixel" },
      { id: "aud", component: "AudioPlayer", url: "https://remote.example/sound.mp3", description: "Remote clip" },
    ],
    dataModel: { done: false },
  };

  // Intentionally omit chatId and all callbacks so host fallbacks would fire if preview isolation were broken
  const screen = await mount(el(A2uiSurface, { surface, rich: true, preview: true, previewResetKey: 1 }));
  t.after(screen.unmount);

  const tree = screen.root.root;

  // Remote image must not mount in preview mode
  assert.equal(tree.findAllByType("Image" as never).length, 0, "Preview mode must not load remote Image URLs");

  // Local checkbox updates in memory with zero host patch/action RPCs
  const chkTap = tree.findAllByType("Tap" as never).find((n) => n.props.accessibilityRole === "checkbox");
  assert.ok(chkTap);
  assert.equal(chkTap!.findAllByType("Polyline" as never).length, 0);
  await act(async () => {
    await chkTap!.props.onPress();
  });
  assert.equal(tree.findAllByType("Tap" as never).find((n) => n.props.accessibilityRole === "checkbox")!.findAllByType("Polyline" as never).length, 1);

  // Triggering action, copyToClipboard, openSpace, and openUrl must NOT hit any host fallback
  for (const label of ["Message bot", "Copy text", "Open space", "Open link"]) {
    const btn = tree.findAllByType("Button" as never).find((b) => b.props.title === label);
    assert.ok(btn, `Expected button ${label}`);
    await act(async () => {
      await btn!.props.onPress();
    });
  }

  assert.equal(calls.actions.length, 0, "Preview mode must block chatA2uiAction fallback");
  assert.equal(calls.functions.length, 0, "Preview mode must block chatA2uiFunction fallback");
  assert.equal(calls.patches.length, 0, "Preview mode must block chatA2uiPatchData fallback");
  assert.equal(calls.copied.length, 0, "Preview mode must block clipboard writes");
  assert.equal(calls.openedSpaces.length, 0, "Preview mode must block openSpace navigation");
  assert.equal(calls.openedLinks.length, 0, "Preview mode must block external link navigation");
  assert.equal(calls.audioPlays.length, 0, "Preview mode must block remote audio playback");

  // Bumping previewResetKey restores initial sampleData cleanly
  await act(async () => {
    screen.root.update(el(A2uiSurface, { surface, rich: true, preview: true, previewResetKey: 2 }));
  });
  assert.equal(tree.findAllByType("Tap" as never).find((n) => n.props.accessibilityRole === "checkbox")!.findAllByType("Polyline" as never).length, 0);
});

const UAX31_ID = /^[\p{XID_Start}_]\p{XID_Continue}*$/u;
/** Every generated component definition and child reference is a v1.0 ComponentId, unique and resolvable. */
function assertGeneratedGraph(surface: { surfaceId: string; components: Array<Record<string, unknown>> }, label: string) {
  const ids = surface.components.map(c => c.id as string);
  const refs = surface.components.flatMap(c => [
    ...(typeof c.child === "string" ? [c.child] : []), ...(Array.isArray(c.children) ? c.children as string[] : []),
  ]);
  for (const id of [...ids, ...refs]) {
    assert.ok(typeof id === "string" && id.length <= 128 && UAX31_ID.test(id), `${label}: ${JSON.stringify(id)} is not a UAX #31 component ID`);
  }
  assert.equal(new Set(ids).size, ids.length, `${label}: duplicate component IDs`);
  for (const ref of refs) assert.ok(ids.includes(ref), `${label}: missing ${ref}`);
  const tree = validateSurfaceTree(surface as never);
  assert.deepEqual(tree.errors.filter(e => !/UNALLOWED_/.test(e)), [], label);
}

const ODD_IDS = ["root", "request_1", "a b-c:d/é", "__proto__", "💥", "", "x".repeat(200), "request_0"];

test("group cards get collision-free projection IDs and bind back to the exact original request and draft", async t => {
  const group: Group = { groupId: "g -/1", revision: 4, items: ODD_IDS.map((id, i) => i % 2
    ? { id, kind: "question" as const, title: `Pick ${i}`, choices: ["One", "Two"] }
    : { id, kind: "permission" as const, title: `Allow ${i}?` }) };
  const surface = groupSurface(group);
  assert.equal(surface.surfaceId, "requests-g -/1");
  assertGeneratedGraph(surface, "groupSurface");
  const cardIds = surface.components.filter(c => c.id !== "root").map(c => c.id);
  assert.equal(cardIds.length, ODD_IDS.length);
  const draftKey = JSON.stringify(["request_1", ""]);
  const changes: unknown[] = [];
  const binding: GroupBinding = { mode: "group", group, busy: false, draft: { [draftKey]: { picked: ["Two"] } }, edit: () => assert.fail(), sync: change => changes.push(change) };
  cardIds.forEach((id, i) => {
    const bound = bindGroupCard(binding, id, group.items[i].kind)!;
    assert.equal(bound.item, group.items[i]);
    assert.equal(bindGroupCard(binding, id, group.items[i].kind === "question" ? "permission" : "question"), null);
  });
  // Raw request strings never select a card, even when they look like a projection ID.
  for (const id of ["root", "request_01", "request_8", "request_-1", " request_0", "__proto__"]) {
    assert.equal(bindGroupCard(binding, id, "permission"), null, id);
    assert.equal(bindGroupCard(binding, id, "question"), null, id);
  }
  const question = bindGroupCard(binding, cardIds[1], "question")!;
  assert.deepEqual(question.fields[0].picked, ["Two"]);
  question.fields[0].choose("One");
  assert.deepEqual(changes, [{ action: "draftGroup", groupId: "g -/1", revision: 4, requestId: "request_1", stepId: "", indices: [0], skipped: false }]);

  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);
  const decision = { ...binding, request: { id: "g" } };
  const screen = await mount(el(A2uiSurface, { chatId: "test", surface, rich: true, decision }));
  t.after(screen.unmount);
  const cards = () => screen.root.root.findAllByType("DecisionFields" as never);
  assert.deepEqual(cards().map(node => node.props.item.id), ODD_IDS);
  assert.deepEqual(calls.actions, []);
});

test("native handoff host content replaces just its lookup and project details fold without RPC", async t => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);
  const task = taskSurface("id", { label: "Assigned", title: "Task", body: "Original", sections: [] });
  const body = el("T", {}, "Native body");
  const screen = await mount(el(A2uiSurface, { chatId: "", rich: true, surface: task, localContent: { id: "handoffBody", children: body } }));
  t.after(screen.unmount);
  const root = screen.root.root;
  assert.equal(root.findAllByType("T" as never).some(n => n.props.children === "Native body"), true);
  assert.equal(root.findAllByType("T" as never).some(n => n.props.children === "Original"), false);
  assert.deepEqual(calls.actions, []);
  assert.deepEqual(calls.patches, []);
  const project = projectSurface({ kind: "task", state: "done", title: "Project", taskId: "id", summary: "x".repeat(210), history: [{ state: "started", at: 1 }, { state: "done", at: 2 }] }, () => undefined);
  const p = await mount(el(A2uiSurface, { chatId: "", rich: true, surface: project }));
  t.after(p.unmount);
  const tap = (label: string) => p.root.root.findAllByType("Tap" as never).find(n => n.props.accessibilityLabel === label)!;
  assert.equal(tap("Show details").props.accessibilityState.expanded, false);
  assert.equal(p.root.root.findAllByType("T" as never).some(n => String(n.props.children).startsWith("History:")), false);
  await act(async () => tap("Show details").props.onPress());
  assert.equal(tap("Hide details").props.accessibilityState.expanded, true);
  assert.equal(p.root.root.findAllByType("T" as never).some(n => String(n.props.children).startsWith("History:")), true);
  await act(async () => tap("Hide details").props.onPress());
  assert.equal(tap("Show details").props.accessibilityState.expanded, false);
  assert.deepEqual(calls.actions, []);
  assert.deepEqual(calls.patches, []);
});

test("shared local projections emit UAX #31 component graphs and keep their surface IDs and routes", async () => {
  const odd = "a b-c:d/é";
  const sent: string[] = [];
  const frames: unknown[] = [];
  const legacy = legacyCard({ id: odd, title: "Report", replies: ["Go", "Go"], blocks: [
    { type: "markdown", text: "See [docs](https://example.org)" }, { type: "html", frame: "f", height: 10 },
  ] }, text => sent.push(text), frame => frames.push(frame));
  assert.equal(legacy.surface.surfaceId, `card-${odd}`);
  assertGeneratedGraph(legacy.surface, "legacyCard");
  const legacyButtons = legacy.surface.components.filter(c => c.component === "Button");
  await legacy.onAction("chat", { surfaceId: legacy.surface.surfaceId, sourceComponentId: legacyButtons[1].id });
  await legacy.onAction("chat", { surfaceId: legacy.surface.surfaceId, sourceComponentId: legacyButtons[3].id });
  assert.deepEqual([frames.length, sent], [1, ["Go"]]);
  const replies = quickReplies(odd, [{ label: "Yes", prompt: "A", description: "first" }], text => sent.push(text));
  assert.equal(replies.surface.surfaceId, `options-${odd}`);
  assertGeneratedGraph(replies.surface, "quickReplies");
  assertGeneratedGraph(panelSurface({ type: "list", items: ["a", "b"] }), "panelSurface");
  assertGeneratedGraph(panelText("x", "body"), "panelText");

  const receipt = groupReceipt(odd, "Answered\nAllow: yes\nPick: Two");
  assert.equal(receipt.surfaceId, `receipt-${odd}`);
  assertGeneratedGraph(receipt, "groupReceipt");
  const request = requestSurface({ id: odd, kind: "permission", title: "Allow?" });
  assert.equal(request.surfaceId, `request-${odd}`);
  assertGeneratedGraph(request, "requestSurface");

  const acted: string[] = [];
  const card = { id: odd, title: "Issue", state: "open" as const, needsYou: false, blocks: [], link: { label: "View", url: "https://example.org" }, dispatch: { prompt: "Do it" } };
  const workflow = workflowSurface(card, { chatId: "c", readOnly: false, openFrame: () => {}, act: async name => { acted.push(name); } });
  assert.equal(workflow.surface.surfaceId, `card-workflow-${odd}`);
  assertGeneratedGraph(workflow.surface, "workflowSurface");
  for (const name of ["dispatch", "dismiss"]) await workflow.onAction("c", { surfaceId: workflow.surface.surfaceId, sourceComponentId: name, name });
  const decided = workflowSurface({ ...card, needsYou: true }, { chatId: "c", readOnly: false, openFrame: () => {}, act: async name => { acted.push(name); } });
  assertGeneratedGraph(decided.surface, "workflowSurface decision");
  await decided.onAction("c", { surfaceId: decided.surface.surfaceId, sourceComponentId: "root:approve", name: "dispatch" });
  assertGeneratedGraph(workflowSurface({ ...card, state: "open" }, { chatId: "c", readOnly: true, openFrame: () => {}, act: async () => {} }).surface, "workflowSurface read-only");
  assert.deepEqual(acted, ["dispatch", "dismiss", "dispatch"]);
  const task = taskSurface(odd, { label: "Running", title: "T", sender: "A", sections: [] }, "B", "now");
  assert.equal(task.surfaceId, `task-${odd}`);
  assertGeneratedGraph(task, "taskSurface");

  const chosen: string[] = [];
  const proactive = proactiveSurface({ alert: { runId: odd, offer: "Take", alternative: "Other", deadlineAt: Date.now() + 86_400_000 },
    title: "T", body: "B", canReply: true, act: async choice => { chosen.push(choice); } });
  assert.equal(proactive.surface.surfaceId, `proactive-${odd}`);
  assertGeneratedGraph(proactive.surface, "proactiveSurface");
  for (const name of ["take", "alternative"]) await proactive.onAction("c", { surfaceId: proactive.surface.surfaceId, sourceComponentId: name, name });
  assert.deepEqual(chosen, ["take", "alternative"]);

  const status = statusSurface({ id: odd, title: "T", caption: "c", badge: { label: "Done", tone: "positive" }, bot: { id: "b", name: "B" }, summary: "s", history: "h", error: "e" });
  assert.equal(status.surfaceId, odd);
  assertGeneratedGraph(status, "statusSurface");
  assertGeneratedGraph(projectSurface({ kind: "task", state: "done", title: "P", taskId: odd, botId: "b" }, () => "Bot"), "projectSurface");
  assertGeneratedGraph(appSurface({ id: odd, server: "s", tool: "t" }, true), "appSurface");
});

// ---- Host URL policy (urlPolicy / onUrlBlocked) runtime renderer tests ----
const URL_POLICY_CATALOG = "https://botkins.app/a2ui/catalog/v1.json";
const BASIC_CATALOG = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";
const PROXY_PREFIX = "https://proxy.botkins.test/m?u=";
type PolicyLog = Array<{ url: string; context: string }>;

function denyHosts(hosts: string[], log?: PolicyLog): UrlPolicy {
  return {
    sanitize: (url, context) => {
      log?.push({ url, context });
      return hosts.some((h) => url.includes(h)) ? null : url;
    },
  };
}

function assertRedacted(text: unknown, secrets: string[], label: string) {
  for (const s of secrets) assert.ok(!String(text).includes(s), `${label} must not leak "${s}": ${text}`);
}

function assertBlockedIssue(issue: UrlBlockedIssue, severity: "warning" | "error", secrets: string[]) {
  assert.equal(issue.code, "URL_BLOCKED");
  assert.equal(issue.severity, severity);
  assert.equal(typeof issue.context, "string");
  assert.ok(issue.context.length > 0, "issue.context must be set");
  assert.equal(typeof issue.message, "string");
  assert.ok(issue.message.length > 0, "issue.message must be set");
  // F-CORE-47 retains only the normalized origin in these local diagnostics.
  assert.ok(secrets.some(host => issue.message === `Blocked ${issue.context} URL: https://${host}`));
  assert.doesNotMatch(JSON.stringify(issue), /SECRET|uid=|token=|pixel\.png|poster\.jpg|clip\.mp4|track\.mp3/);
  assertRedacted(issue.context, secrets, "issue.context");
}

const tick = () => act(async () => { await Promise.resolve(); });

test("urlPolicy: host-denied media and blocked posters never reach native loads or an external fallback, and warn once redacted", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);
  const secrets = ["tracker.example", "cdn.example", "uid=42", "SECRET1", "SECRET2"];
  const surface: A2uiSurfaceData = {
    surfaceId: "url-policy-media",
    version: "1.0",
    catalogId: URL_POLICY_CATALOG,
    components: [
      { id: "root", component: "Column", children: ["img", "vid", "aud", "okvid"] },
      { id: "img", component: "Image", url: "https://tracker.example/pixel.png?uid=42" },
      { id: "vid", component: "Video", url: "https://cdn.example/clip.mp4?sig=SECRET1", posterUrl: "https://cdn.example/poster.jpg" },
      { id: "aud", component: "AudioPlayer", url: "https://cdn.example/track.mp3?sig=SECRET2" },
      { id: "okvid", component: "Video", url: "https://media.ok.example/ok.mp4", posterUrl: "https://tracker.example/poster.jpg?uid=42" },
    ],
    dataModel: {},
  };
  const log: PolicyLog = [];
  const issues: UrlBlockedIssue[] = [];
  const urlPolicy = denyHosts(["tracker.example", "cdn.example"], log);
  const draw = () => el(A2uiSurface, { chatId: "chat-1", surface, rich: true, urlPolicy, onUrlBlocked: (i) => issues.push(i) });
  const screen = await mount(draw());
  t.after(screen.unmount);
  await tick();
  const tree = screen.root.root;

  assertRedacted(JSON.stringify(screen.root.toJSON()), secrets, "rendered native tree");
  assert.equal(tree.findAllByType("Image" as never).length, 0, "denied Image must not load");
  const webviews = tree.findAllByType("WebView" as never);
  assert.equal(webviews.length, 1, "only the allowed video mounts a WebView");
  const html = String(webviews[0].props.source?.html ?? "");
  assert.ok(html.includes(JSON.stringify("https://media.ok.example/ok.mp4")), "allowed video loads inline");
  assertRedacted(html, secrets, "WebView html");
  assert.ok(html.includes("const p=null"), "blocked poster must not be passed to the player");
  const buttons = tree.findAllByType("Button" as never);
  assert.ok(!buttons.some((b) => b.props.title === "Open"), "denied media must not offer an external Open fallback");
  assert.ok(!buttons.some((b) => b.props.title === "Play"), "denied audio must not offer Play");
  assert.deepEqual(calls.audioPlays, []);
  assert.deepEqual(calls.openedLinks, []);
  assert.ok(log.some((c) => c.url === "https://cdn.example/clip.mp4?sig=SECRET1" && c.context === "media"), "media URLs are checked with context 'media'");
  assert.ok(log.every((c) => ["navigation", "media", "embed"].includes(c.context)));

  assert.equal(issues.length, 5, "one warning for each denied image, clip, track and poster");
  for (const issue of issues) assertBlockedIssue(issue, "warning", secrets);
  const settled = issues.length;
  await act(async () => screen.root.update(draw()));
  await tick();
  assert.equal(issues.length, settled, "re-rendering unchanged input must not repeat warnings");
});

test("urlPolicy: rewritten URLs are used as returned and never sanitized twice", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);
  const log: PolicyLog = [];
  const rewrite = (u: string) => PROXY_PREFIX + encodeURIComponent(u);
  const urlPolicy: UrlPolicy = { sanitize: (url, context) => { log.push({ url, context }); return rewrite(url); } };
  const issues: UrlBlockedIssue[] = [];
  const surface: A2uiSurfaceData = {
    surfaceId: "url-policy-rewrite",
    version: "1.0",
    catalogId: URL_POLICY_CATALOG,
    components: [
      { id: "root", component: "Column", children: ["img", "vid", "btn"] },
      { id: "img", component: "Image", url: "https://images.example/a.png" },
      { id: "vid", component: "Video", url: "https://media.example/v.mp4", posterUrl: "https://media.example/p.jpg" },
      { id: "btn", component: "Button", child: "lbl", action: { functionCall: { "@call": "openUrl", args: { url: "https://docs.example/page" } } } },
      { id: "lbl", component: "Text", text: "Read docs" },
    ],
    dataModel: {},
  };
  const screen = await mount(el(A2uiSurface, { chatId: "chat-1", surface, rich: true, urlPolicy, onUrlBlocked: (i) => issues.push(i) }));
  t.after(screen.unmount);
  await tick();
  const tree = screen.root.root;

  const images = tree.findAllByType("Image" as never);
  assert.equal(images.length, 1);
  assert.equal(images[0].props.source?.uri, rewrite("https://images.example/a.png"));
  const html = String(tree.findAllByType("WebView" as never)[0]?.props.source?.html ?? "");
  assert.ok(html.includes(JSON.stringify(rewrite("https://media.example/v.mp4"))), "video loads the rewritten URL");
  assert.ok(html.includes(JSON.stringify(rewrite("https://media.example/p.jpg"))), "poster uses the rewritten URL");

  const btn = tree.findAllByType("Button" as never).find((b) => b.props.title === "Read docs");
  assert.ok(btn);
  await act(async () => { await btn!.props.onPress(); });
  assert.deepEqual(calls.openedLinks, [rewrite("https://docs.example/page")], "openUrl opens the rewritten URL exactly once");
  assert.ok(log.some((c) => c.url === "https://docs.example/page" && c.context === "navigation"), "openUrl is checked with context 'navigation'");
  assert.ok(!log.some((c) => c.url.startsWith(PROXY_PREFIX)), "a rewritten URL must not be passed back through sanitize");
  assert.equal(issues.length, 0);
});

test("urlPolicy: a blocked user-activated openUrl has no host side effects and shows a redacted error", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);
  const secrets = ["evil.example", "SECRET3", "token="];
  const issues: UrlBlockedIssue[] = [];
  const surface: A2uiSurfaceData = {
    surfaceId: "url-policy-open",
    version: "1.0",
    catalogId: URL_POLICY_CATALOG,
    components: [
      { id: "root", component: "Column", children: ["btn"] },
      { id: "btn", component: "Button", child: "lbl", action: { functionCall: { "@call": "openUrl", args: { url: "https://evil.example/leak?token=SECRET3" } } } },
      { id: "lbl", component: "Text", text: "Open report" },
    ],
    dataModel: {},
  };
  const screen = await mount(el(A2uiSurface, { chatId: "chat-1", surface, rich: true, urlPolicy: denyHosts(["evil.example"]), onUrlBlocked: (i) => issues.push(i) }));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const btn = tree.findAllByType("Button" as never).find((b) => b.props.title === "Open report");
  assert.ok(btn);
  await act(async () => { await btn!.props.onPress(); });
  await tick();

  assert.deepEqual(calls.openedLinks, [], "openLink must not run");
  assert.deepEqual(calls.actions, [], "no bot action");
  assert.deepEqual(calls.functions, [], "no function RPC");
  assert.deepEqual(calls.copied, []);
  assert.deepEqual(calls.openedSpaces, []);
  const errors = tree.findAllByType("T" as never).filter((n) => n.props.color === "danger");
  assert.ok(errors.length >= 1, "blocked openUrl must show an inline error");
  for (const e of errors) assertRedacted(JSON.stringify(e.props.children), secrets, "inline error");
  for (const toast of calls.toasts) assertRedacted(toast.message, secrets, "toast");
  assert.equal(issues.length, 1, "one URL_BLOCKED report per blocked activation");
  assertBlockedIssue(issues[0], "error", secrets);
});

test("urlPolicy: a pending host openUrl without user activation is refused with USER_ACTIVATION_REQUIRED", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);
  const surface: A2uiSurfaceData = {
    surfaceId: "url-policy-pending",
    version: "1.0",
    catalogId: URL_POLICY_CATALOG,
    pendingRendererCalls: [
      { surfaceId: "url-policy-pending", functionCallId: "rc-open-1", callFunction: { "@call": "openUrl", catalogId: BASIC_CATALOG, args: { url: "https://botkins.app/faq" } } },
    ],
    components: [{ id: "root", component: "Text", text: "Pending" }],
    dataModel: {},
  };
  const urlPolicy: UrlPolicy = { sanitize: (url) => url };
  const screen = await mount(el(A2uiSurface, { chatId: "chat-1", surface, rich: true, urlPolicy, onUrlBlocked: () => {} }));
  t.after(screen.unmount);
  await tick();

  assert.deepEqual(calls.openedLinks, [], "unactivated openUrl must not open");
  const responses = calls.functions.map((c) => c[1] as any).filter((p) => p?.kind === "rendererFunctionResponse");
  assert.equal(responses.length, 1, "renderer answers the pending call once");
  assert.equal(responses[0].response.functionCallId, "rc-open-1");
  assert.equal(responses[0].response.error?.code, "USER_ACTIVATION_REQUIRED");
});

test("urlPolicy: dynamic data and policy updates re-check media URLs", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);
  const secrets = ["blocked.example", "SECRET4"];
  const issues: UrlBlockedIssue[] = [];
  const base: A2uiSurfaceData = {
    surfaceId: "url-policy-dynamic",
    version: "1.0",
    catalogId: URL_POLICY_CATALOG,
    updatedAt: 1,
    components: [
      { id: "root", component: "Column", children: ["img", "vid"] },
      { id: "img", component: "Image", url: { "@path": "/img" } },
      { id: "vid", component: "Video", url: { "@path": "/clip" }, posterUrl: { "@path": "/poster" } },
    ],
    dataModel: { img: "https://media.ok.example/a.png", clip: "https://media.ok.example/a.mp4", poster: "https://media.ok.example/a.jpg" },
  };
  const draw = (surface: A2uiSurfaceData, urlPolicy: UrlPolicy) =>
    el(A2uiSurface, { chatId: "chat-1", surface, rich: true, urlPolicy, onUrlBlocked: (i) => issues.push(i) });
  const allowOk = denyHosts(["blocked.example"]);
  const screen = await mount(draw(base, allowOk));
  t.after(screen.unmount);
  await tick();
  const tree = screen.root.root;
  const webHtml = () => tree.findAllByType("WebView" as never).map((w) => String(w.props.source?.html ?? "")).join("\n");

  assert.equal(tree.findAllByType("Image" as never)[0]?.props.source?.uri, "https://media.ok.example/a.png");
  assert.ok(webHtml().includes(JSON.stringify("https://media.ok.example/a.mp4")));
  assert.equal(issues.length, 0);

  // Data update to denied URLs
  await act(async () => screen.root.update(draw({ ...base, updatedAt: 2, dataModel: { img: "https://blocked.example/b.png?sig=SECRET4", clip: "https://blocked.example/b.mp4?sig=SECRET4", poster: "https://blocked.example/b.jpg" } }, allowOk)));
  await tick();
  assertRedacted(JSON.stringify(screen.root.toJSON()), secrets, "rendered native tree");
  assert.equal(tree.findAllByType("Image" as never).length, 0);
  assertRedacted(webHtml(), secrets, "WebView html");
  assert.ok(!tree.findAllByType("Button" as never).some((b) => b.props.title === "Open"), "no external fallback for denied media");
  assert.ok(issues.length >= 1, "denied update must warn");
  for (const issue of issues) assertBlockedIssue(issue, "warning", secrets);

  // Data update back to allowed URLs
  const allowed = { ...base, updatedAt: 3, dataModel: { img: "https://media.ok.example/c.png", clip: "https://media.ok.example/c.mp4", poster: "https://media.ok.example/c.jpg" } };
  await act(async () => screen.root.update(draw(allowed, allowOk)));
  await tick();
  assert.equal(tree.findAllByType("Image" as never)[0]?.props.source?.uri, "https://media.ok.example/c.png");
  assert.ok(webHtml().includes(JSON.stringify("https://media.ok.example/c.mp4")));

  // Policy update now denies the same URLs
  const before = issues.length;
  await act(async () => screen.root.update(draw(allowed, denyHosts(["media.ok.example"]))));
  await tick();
  assertRedacted(JSON.stringify(screen.root.toJSON()), ["media.ok.example"], "rendered native tree after policy change");
  assert.equal(tree.findAllByType("Image" as never).length, 0, "a new policy must re-check already rendered media");
  assertRedacted(webHtml(), ["media.ok.example"], "WebView html after policy change");
  assert.ok(issues.length > before, "policy change that blocks media must warn");
});

test("a saved working face moves only while the work it belongs to is live", async (t) => {
  t.after(() => { botActivity = "idle"; });
  const { A2uiSurface } = loadSurface(makeCalls());
  const surface: A2uiSurfaceData = {
    surfaceId: "face", version: "1.0", catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    components: [{ id: "root", component: "BotAvatar", name: "Alfie", botId: "bot-alfie", status: "working" }], dataModel: {},
  };
  const face = async (activity: string, workingRow?: boolean) => {
    botActivity = activity;
    const screen = await mount(el(A2uiSurface, { chatId: "c1", surface, rich: true, workingRow }));
    const { state, animated } = screen.root.root.findByType("BotAvatar" as never).props;
    await screen.unmount();
    return [state, animated];
  };
  // In a run: that run says whether it goes on.
  assert.deepEqual(await face("idle", true), ["working", true]);
  assert.deepEqual(await face("coding", true), ["coding", true], "the live state");
  assert.deepEqual(await face("idle", false), ["idle", false], "the run ended");
  assert.deepEqual(await face("coding", false), ["idle", false], "other work doesn't wake an old card");
  // Outside one: what the bot is doing now.
  assert.deepEqual(await face("idle"), ["idle", false]);
  assert.deepEqual(await face("coding"), ["coding", true]);
});

for (const platform of ["ios", "android"] as const) test(`a multipart answer keeps its own card and file after a Link replay on ${platform}`, async (t) => {
  const original = windowSize;
  t.after(() => { windowSize = original; });
  const { deliveries } = await import("../../contracts/answer-delivery.mjs");
  const { messages, expected } = deliveries("r1", 100)[0];
  const file = { path: "/fixture/proposal.pdf", name: "proposal.pdf", kind: "file" };
  const artifact = { ...file, id: "authorized" };
  const card = {
    surfaceId: "status",
    version: "1.0",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    dataModel: {},
    components: [
      { id: "root", component: "Card", child: "summary" },
      { id: "summary", component: "Column", children: ["title", "ack"] },
      { id: "title", component: "Text", variant: "h3", text: "Budget breakdown" },
      { id: "ack", component: "Button", labelTemplate: "Got it", action: { event: { name: "dismiss" } } },
    ],
  };
  Object.assign(messages[3], { attachments: [file], a2uiSurfaces: [card] });
  const calls = makeCalls();
  const opened: string[] = [];
  const { MessageRow } = messageViews({
    "./A2uiSurface": loadSurface(calls, undefined, undefined, undefined, true, platform),
    "expo-router": {},
    "react-native-reanimated": {},
    "lucide-react-native": { FileText: "FileText" },
    "react-native": { View: "View", Platform: { OS: platform }, StyleSheet: { hairlineWidth: 1 } },
    "./FeedTouch": { SwipeTarget: "SwipeTarget", TwiceTarget: "TwiceTarget" },
    "./FoldRow": { WorkStory: "WorkStory" },
    "@/ui": {
      ...decisionKit(),
      T: "T",
      Tap: "Tap",
      MessageHold: "MessageHold",
      useMessageLink: () => null,
      radius: { sm: 10, lg: 20, pill: 24 },
      space: { xs: 4, sm: 8, md: 12 },
      useTheme: () => ({ colors: {} }),
    },
    "@/state/hooks": { useHostMember: () => false, useHostCapability: () => true },
    "@/state/unified": { parseScopedId: () => null },
    "@/state/store": {},
    "@/features/bots/AlertActions": {},
    "@/state/link": {},
    "@/features/artifacts/logic": { isVisualMedia: () => false },
    "@/features/market/recipeIntent": { isRecipeFile: () => false },
    "@/features/artifacts/data": {
      useMessageLinks: () => ({ media: [] }),
      useMessageAttachments: (id: string) => (id === "main" ? { [file.path]: artifact } : {}),
      openArtifact: (a: typeof artifact) => opened.push(a.id),
    },
  }, platform);
  const feed = createFeedTimeline();
  const input: TimelineInput = {
    messages,
    from: 0,
    runs: { r1: { id: "r1", title: "Proposal", chatId: "main", time: 100, finished: 260, steps: [], status: "Completed" } },
    group: false,
    timeline: true,
    prefs: { work: "off" },
  };
  const draw = (again: boolean) =>
    el(
      "View",
      {},
      feed
        .build({
          ...input,
          messages: again ? [...messages, ...structuredClone(messages.slice(3))] : messages,
        })
        .map((item) =>
          item.kind === "message" && item.message.role === "assistant"
            ? el(MessageRow, { key: item.key, item, chatId: "main", bots: new Map() })
            : null,
        ),
    );
  const screen = await mount(draw(false));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const answers = () =>
    tree
      .findAllByType("Markdown" as never)
      .map((node) => node.props.text)
      .filter((text) => expected.includes(text));
  assert.deepEqual(answers(), expected);
  const control = tree.findByProps({ accessibilityLabel: "Got it" });
  // Change the available pane while the same conversation is mounted.
  // These are layout checks. Only a device can establish focus at a hinge.
  for (const width of [288, 343, 580, 343]) {
    windowSize = { width, height: 844 };
    await act(async () => screen.root.update(draw(true)));
    assert.deepEqual(answers(), expected);
    assert.ok(tree.findByProps({ accessibilityLabel: "Got it" }) === control);
    const layout = screen.root.toJSON();
    assert.ok(layout && !Array.isArray(layout));
    assert.deepEqual(await findSpills(layout, width), []);
  }
  assert.deepEqual(calls.toasts, []);
  assert.deepEqual(calls.actions, []);
  assert.deepEqual(opened, []);
  const open = tree.findByProps({ accessibilityLabel: "Open proposal.pdf" });
  assert.equal(open.props.accessibilityRole, "button");
  await act(async () => open.props.onPress());
  assert.deepEqual(opened, ["authorized"]);
  assert.equal(calls.actions.length, 0);
  await act(async () => { await control.props.onPress(); });
  assert.equal(calls.actions.length, 1);
  const [chat, data] = calls.actions[0];
  assert.equal(chat, "main");
  const event = data as { surfaceId: string; name: string; sourceComponentId: string };
  assert.deepEqual([event.surfaceId, event.sourceComponentId, event.name], ["status", "ack", "dismiss"]);
  await act(async () => screen.root.update(draw(true)));
  assert.deepEqual(answers(), expected);
  assert.equal(calls.actions.length, 1);
  assert.deepEqual(opened, ["authorized"]);
});
