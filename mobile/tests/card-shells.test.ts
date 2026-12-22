// Mounted production phone card shell tests: RequestSheet, InboxUpdates, InboxUpdates.NeedsYou,
// and NeedsYou wired to real RequestPanel, A2uiSurface, Decision sheets, and isolated host mocks.
// Verifies exact chat targeting, busy/expired handling, editable draft/answer outcomes, rerender
// survival, and zero wrong or stray host requests.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test, type TestContext } from "node:test";
import { act, createContext, createElement as el, type ReactElement, type ReactNode } from "react";
import { create } from "zustand";
import { askPersonTool } from "../../desktop/desktop/ask.mjs";
import { Interactions } from "../../desktop/desktop/interactions.mjs";
import { withInboxActions } from "../../desktop/desktop/inbox-actions.mjs";
import type { AgentRequest, Bot, BotTask, ChatSummary } from "../src/link/types";
import * as storeModule from "../src/state/store";
import { useApp } from "../src/state/store";
import { scopeId } from "../src/state/unified";
import { decisionKit } from "./decision-kit";
import { mount, phoneModule } from "./render-phone";

type Deferred<T = void> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T = void>(): Deferred<T> {
  let resolve!: Deferred<T>["resolve"];
  let reject!: Deferred<T>["reject"];
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type RespondCall = { id: string; answer: unknown };

async function mountTracked(t: TestContext, element: ReactElement) {
  const screen = await mount(element);
  let unmounted = false;
  const unmount = async () => {
    if (unmounted) return;
    unmounted = true;
    await screen.unmount();
  };
  t.after(unmount);
  return { root: screen.root, unmount };
}

function createShellHarness(options: {
  params?: { id?: string; chatId?: string; host?: string };
  focused?: () => boolean;
  respondImpl?: (id: string, answer: unknown) => Promise<unknown>;
  pool?: unknown[];
} = {}) {
  const params = { ...(options.params ?? {}) };
  let isFocused = options.focused ?? (() => true);
  const pool = options.pool ?? [];

  const calls = {
    respond: [] as RespondCall[],
    a2uiAction: [] as unknown[][],
    a2uiFunction: [] as unknown[][],
    a2uiPatch: [] as unknown[][],
    routerPush: [] as unknown[],
    routerReplace: [] as unknown[],
    routerBack: 0,
    openChat: [] as Array<{ id: string; params?: unknown }>,
    openSpace: [] as Array<{ spaceId: string; panelKey?: string }>,
    openLink: [] as string[],
    alerts: [] as unknown[][],
    toasts: [] as Array<{ text: string; tone?: string }>,
  };

  let respondOverride = options.respondImpl;
  const heldQueue: Array<{ gate: Deferred<void>; started: Deferred<RespondCall> }> = [];

  const holdNextRespond = () => {
    const entry = { gate: deferred<void>(), started: deferred<RespondCall>() };
    heldQueue.push(entry);
    return {
      started: entry.started.promise,
      release: () => entry.gate.resolve(),
      fail: (error: Error) => entry.gate.reject(error),
    };
  };

  const respond = async (id: string, answer: unknown) => {
    const record = { id, answer };
    calls.respond.push(record);
    const held = heldQueue.shift();
    if (held) {
      held.started.resolve(record);
      await held.gate.promise;
    }
    if (respondOverride) return respondOverride(id, answer);
    return undefined;
  };

  const showToast = (text: string, tone?: string) => {
    calls.toasts.push({ text, tone });
  };

  const attempt = async <T,>(work: Promise<T>, done?: string): Promise<T | undefined> => {
    try {
      const result = await work;
      if (done) showToast(done, "success");
      return result;
    } catch (error) {
      showToast(error instanceof Error ? error.message : "That didn't work.", "error");
      return undefined;
    }
  };

  const usePrefs = create(() => ({ backdrop: "clean", inboxOrders: {}, inboxCleared: [] as string[] }));
  const prefs = { usePrefs, setPrefs: usePrefs.setState, INBOX_CLEAR_LIMIT: 400 };

  const native = {
    View: "View",
    Text: "Text",
    ScrollView: "ScrollView",
    Pressable: "Pressable",
    TextInput: "TextInput",
    Switch: "Switch",
    Image: "Image",
    Modal: "Modal",
    KeyboardAvoidingView: "KeyboardAvoidingView",
    Alert: { alert: (...args: unknown[]) => calls.alerts.push(args) },
    AccessibilityInfo: {
      announceForAccessibility() {},
      setAccessibilityFocus() {},
      isScreenReaderEnabled: async () => false,
      addEventListener: () => ({ remove() {} }),
    },
    findNodeHandle: () => null,
    StyleSheet: { hairlineWidth: 1, absoluteFill: { position: "absolute", inset: 0 } },
    I18nManager: { isRTL: false },
    Platform: { OS: "ios", Version: 18 },
    Keyboard: { dismiss() {} },
    useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
  };

  const theme = {
    dark: false,
    colors: {
      ink: "#111111",
      ink2: "#333333",
      muted: "#666666",
      faint: "#999999",
      surface: "#ffffff",
      sunken: "#f4f4f4",
      canvas: "#fafafa",
      raised: "#ffffff",
      line: "#dddddd",
      lineStrong: "#cccccc",
      accent: "#336699",
      accentText: "#336699",
      accentSoft: "#ddeeff",
      onAccent: "#ffffff",
      danger: "#cc2222",
      dangerSoft: "#ffeeee",
      warning: "#bb7700",
      success: "#117744",
      info: "#115599",
      infoSoft: "#eeeeff",
      scrim: "rgba(0,0,0,0.4)",
    },
    type: {
      mono: {},
      callout: { lineHeight: 22 },
      headline: { fontSize: 16 },
    },
    control: { row: 44, field: 46, icon: 40 },
  };

  const ui = {
    ...decisionKit(),
    FullTextScale: createContext(false),
    Sheet: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => el("Sheet", props, children),
    EmptyState: "EmptyState",
    LinkBanner: "LinkBanner",
    Button: "Button",
    T: "T",
    Badge: "Badge",
    Tap: "Tap",
    BotAvatar: "BotAvatar",
    Dot: "Dot",
    Group: "Group",
    Row: "Row",
    IconButton: "IconButton",
    IconTile: "IconTile",
    Field: "Field",
    Markdown: "Markdown",
    useFrozenWhenHidden: <T,>(value: T) => value,
    switchColors: () => ({}),
    space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20 },
    radius: { sm: 8, md: 12, lg: 14, xl: 24, pill: 999 },
    haptic: { success() {}, select() {}, tap() {} },
    useTheme: () => theme,
  };

  const icons = new Proxy({}, { get: (_target, key) => String(key) });
  const storeMock = { ...storeModule, useApp, showToast };
  const linkMock = {
    api: { respond },
    attempt,
    pooledEntries: () => pool,
    walletActions: () => undefined,
    chatA2uiAction: (...args: unknown[]) => {
      calls.a2uiAction.push(args);
      return Promise.resolve({ ok: true });
    },
    chatA2uiFunction: (...args: unknown[]) => {
      calls.a2uiFunction.push(args);
      return Promise.resolve({ ok: true });
    },
    chatA2uiPatchData: (...args: unknown[]) => {
      calls.a2uiPatch.push(args);
      return Promise.resolve({ ok: true });
    },
  };

  const router = {
    push: (target: unknown) => calls.routerPush.push(target),
    replace: (target: unknown) => calls.routerReplace.push(target),
    back: () => {
      calls.routerBack++;
    },
  };
  const expoRouter = {
    router,
    useIsFocused: () => isFocused(),
    useLocalSearchParams: () => params,
  };
  const navigateMock = {
    openChat: (id: string, navParams?: unknown) => calls.openChat.push({ id, params: navParams }),
    openSpace: (spaceId: string, panelKey?: string) => calls.openSpace.push({ spaceId, panelKey }),
  };

  const hooks = phoneModule("../src/state/hooks", {
    "@/ui/useOnShow": {},
    "./useAppActive": {},
    "./link": linkMock,
    "./store": storeMock,
  });

  const useWorkAccessMod = phoneModule("../src/features/home/useWorkAccess", {
    "@/state/link": linkMock,
    "@/state/store": storeMock,
  });

  const reanimated = {
    View: "AnimatedView",
    createAnimatedComponent: (component: string) => component,
    useAnimatedProps: () => ({}),
    useSharedValue: (value: number) => ({ value }),
    useAnimatedStyle: () => ({}),
    withTiming: (value: number) => value,
  };

  const parts = phoneModule("../src/features/chat/request/parts", {
    "react-native": native,
    "@/ui": ui,
    "lucide-react-native": icons,
    "react-native-reanimated": reanimated,
    "react-native-svg": { Circle: "Circle" },
    "expo-web-browser": { openBrowserAsync: async (url: string) => { calls.openLink.push(url); } },
    "@/features/credentials/CredentialPicker": { CredentialPicker: "CredentialPicker" },
  });

  const panelControls: Record<string, unknown> = {};
  const a2uiMod = phoneModule("../src/features/chat/A2uiSurface", {
    "./RequestPanel": panelControls,
    "./WalletPanel": { WalletPanel: "WalletPanel" },
    "./PlanReview": {},
    "@/ui/HtmlFrame": {},
    "@/features/voice/native": { audioModule: () => null },
    "expo-clipboard": { setStringAsync: async () => true },
    "react-native-svg": { Svg: "Svg", Circle: "Circle", Line: "Line", Polyline: "Polyline" },
    "react-native": native,
    "lucide-react-native": icons,
    "@/state/hooks": hooks,
    "@/state/link": linkMock,
    "@/state/store": storeMock,
    "@/ui/LinkHold": { openLink: (url: string) => calls.openLink.push(url) },
    "@/ui": ui,
    "./navigate": navigateMock,
  });

  const secureInputMod = phoneModule("../src/features/chat/request/SecureInput", {
    "lucide-react-native": icons,
    "../A2uiSurface": a2uiMod,
    "react-native": native,
    "@/features/credentials/CredentialPicker": { CredentialPicker: "CredentialPicker" },
    "@/state/link": linkMock,
    "@/state/store": storeMock,
    "@/ui": ui,
    "./parts": parts,
  });

  const requestPanelMod = phoneModule("../src/features/chat/RequestPanel", {
    "lucide-react-native": icons,
    "react-native": native,
    "expo-crypto": { randomUUID: () => crypto.randomUUID() },
    "@/state/link": linkMock,
    "@/state/store": storeMock,
    "@/ui": ui,
    "./request/parts": parts,
    "./request/SecureInput": secureInputMod,
    "./A2uiSurface": a2uiMod,
  });
  Object.assign(panelControls, requestPanelMod);

  const RequestSheet = phoneModule("../src/features/chat/RequestSheet", {
    "./navigate": navigateMock,
    "expo-router": expoRouter,
    "react-native": native,
    "@/state/hooks": hooks,
    "@/features/home/useWorkAccess": useWorkAccessMod,
    "@/state/store": storeMock,
    "@/ui": ui,
    "./RequestPanel": requestPanelMod,
  }).default;

  const inboxUpdatesMod = phoneModule("../src/features/home/InboxUpdates", {
    "@/features/chat/open": { openInboxChat: navigateMock.openChat },
    "expo-router": expoRouter,
    "lucide-react-native": icons,
    "react-native": native,
    "react-native-gesture-handler": { GestureDetector: "GestureDetector", usePanGesture: (config: unknown) => config },
    "react-native-reanimated": reanimated,
    "react-native-worklets": { scheduleOnRN: (fn: () => void) => fn() },
    "@/features/chat/navigate": navigateMock,
    "@/features/chat/RequestPanel": requestPanelMod,
    "@/features/chat/A2uiSurface": a2uiMod,
    "@/state/prefs": prefs,
    "@/state/store": storeMock,
    "@/ui": ui,
  });

  const NeedsYouCard = phoneModule("../src/features/home/NeedsYou", {
    "expo-router": expoRouter,
    "react-native": native,
    "@/features/chat/A2uiSurface": a2uiMod,
    "@/state/store": storeMock,
    "@/ui": ui,
  }).NeedsYou;

  const workMod = phoneModule("../src/features/work/Work", {
    "@/features/bots/FaceScroll": {},
    "expo-router": expoRouter,
    "@react-native-menu/menu": { MenuView: "MenuView" },
    "lucide-react-native": icons,
    "react-native": native,
    "@/features/chat/navigate": navigateMock,
    "@/features/home/InboxUpdates": inboxUpdatesMod,
    "@/features/home/useWorkAccess": useWorkAccessMod,
    "@/features/projects/colors": { projectColor: () => "blue" },
    "@/state/hooks": hooks,
    "@/state/link": linkMock,
    "@/state/prefs": prefs,
    "@/state/store": storeMock,
    "@/ui": ui,
    "./bits": { isFinished: () => false, routineName: () => "", routineSubtitle: () => "", SplitRow: "SplitRow", taskSubtitle: () => "" },
    "./notifyTargets": { buildNotifyTargetView: () => null },
    "@/features/workflows/github": { workflowGithubRevokedLabel: () => undefined },
    "./cron": { cronLabel: () => "", scheduleLabel: () => "" },
    "./overview": { dayWord: () => "", projectProgress: () => ({ done: 0, total: 0 }), taskCounts: () => ({ active: 0, later: 0, done: 0 }), tasksIn: () => [], upNext: () => [] },
    "./pipelines": { findPipeline: () => undefined, stageChip: () => null },
  });

  return {
    RequestSheet,
    InboxUpdates: inboxUpdatesMod.InboxUpdates,
    InboxNeedsYou: inboxUpdatesMod.NeedsYou,
    NeedsYouCard,
    useNeeds: workMod.useNeeds,
    useWorkAccess: useWorkAccessMod.useWorkAccess,
    usePrefs,
    calls,
    params,
    setFocused: (fn: () => boolean) => { isFocused = fn; },
    setRespond: (fn: (id: string, answer: unknown) => Promise<unknown>) => { respondOverride = fn; },
    holdNextRespond,
  };
}

function makeHostFixture() {
  const chatAlpha = { id: "chat-alpha", botId: "bot-pip", title: "Alpha thread", messages: [] as unknown[] };
  const chatBeta = { id: "chat-beta", botId: "bot-muse", title: "Beta thread", messages: [] as unknown[] };
  const taskAlpha = { run: { id: "run-alpha" } };
  const taskBeta = { run: { id: "run-beta" } };
  const ws = {
    events: new EventEmitter(),
    active: new Map([[chatAlpha.id, taskAlpha], [chatBeta.id, taskBeta]]),
    notify() {},
    save() {},
    state: { chats: [chatAlpha, chatBeta], settings: {} },
  };
  const host = new Interactions(ws);
  const bots: Bot[] = [
    { id: "bot-pip", name: "Pip", hostName: "Studio" } as Bot,
    { id: "bot-muse", name: "Muse", hostName: "Studio" } as Bot,
  ];
  const chats: ChatSummary[] = [
    { id: "chat-alpha", botId: "bot-pip", title: "Alpha thread", time: Date.now(), count: 2 } as ChatSummary,
    { id: "chat-beta", botId: "bot-muse", title: "Beta thread", time: Date.now(), count: 2 } as ChatSummary,
  ];
  const syncStore = (extraParts: Record<string, unknown> = {}, extraState: Record<string, unknown> = {}) => {
    const live = {
      active: [] as string[],
      streams: {} as Record<string, boolean>,
      thinking: {} as Record<string, boolean>,
      speakers: {} as Record<string, string>,
      queued: {} as Record<string, unknown[]>,
      requests: host.snapshot().map((item) => structuredClone(item)),
      ...(extraParts.live as Record<string, unknown> | undefined),
    };
    useApp.setState({
      pairing: { serverId: "host-a" } as never,
      unified: false,
      unifiedHosts: [],
      link: "online",
      synced: true,
      parts: {
        meta: { serverId: "host-a", name: "Studio", capabilities: ["main-chat-v1"] } as never,
        bots,
        chats,
        ...extraParts,
        live,
      },
      ...extraState,
    });
  };
  return { ws, host, chatAlpha, chatBeta, taskAlpha, taskBeta, bots, chats, syncStore };
}

function allText(root: { findAllByType: (t: never) => Array<{ props: { children?: unknown } }> }) {
  return [...root.findAllByType("T" as never), ...root.findAllByType("Text" as never)]
    .flatMap((node) => {
      const c = node.props.children;
      if (typeof c === "string") return [c];
      if (Array.isArray(c)) return c.filter((x): x is string => typeof x === "string");
      return [];
    });
}

test("RequestSheet targets the exact chat, survives rerenders and failed busy sends with editable drafts, and never substitutes another request", async (t) => {
  const previous = useApp.getState();
  const fixture = makeHostFixture();
  t.after(async () => {
    fixture.host.cancel();
    await act(async () => useApp.setState(previous));
  });

  const [askAlpha] = askPersonTool(fixture.ws, {}, fixture.chatAlpha, fixture.taskAlpha.run, fixture.taskAlpha,
    (req) => fixture.host.question(fixture.chatAlpha, fixture.taskAlpha, req));
  let alphaWakes = 0;
  let betaWakes = 0;
  const alphaPromise = askAlpha.handler({
    question: "Card preferences",
    questions: [
      { id: "design", prompt: "Which design?", options: [{ label: "Ink" }, { label: "Paper" }], allowCustom: false },
      { id: "opening", prompt: "Which opening?", options: [{ label: "Auto" }, { label: "Manual" }], allowCustom: true },
    ],
  }).then((result: string) => {
    alphaWakes++;
    return JSON.parse(result).answers;
  });
  const betaPromise = fixture.host.question(fixture.chatBeta, fixture.taskBeta, {
    question: "Ship tonight?",
    choices: ["Yes", "No"],
    allowFreeform: false,
  }).then((result: unknown) => {
    betaWakes++;
    return result;
  });

  const [reqAlpha, reqBeta] = fixture.host.snapshot();
  assert.equal(reqAlpha.chatId, "chat-alpha");
  assert.equal(reqBeta.chatId, "chat-beta");
  fixture.syncStore();

  const shell = createShellHarness({
    params: { id: reqAlpha.id, chatId: "chat-alpha" },
    respondImpl: async (id, answer) => fixture.host.respond(id, answer),
  });

  const screen = await mountTracked(t, el(shell.RequestSheet));
  const tree = screen.root.root;

  // Correct chat header & Thread action route strictly to chat-alpha.
  const sheet = tree.findByType("Sheet" as never);
  assert.equal(sheet.props.action, "Thread");
  assert.ok(allText(tree).includes("Alpha thread"));
  assert.equal(allText(tree).includes("Ship tonight?"), false);
  sheet.props.onAction();
  assert.deepEqual(shell.calls.openChat, [{ id: "chat-alpha", params: undefined }]);
  assert.deepEqual(shell.calls.routerReplace, []);

  // Closing the modal via Close review calls router.back without sending any host response.
  const closeBtn = tree.findByProps({ accessibilityRole: "button", accessibilityLabel: "Close review" });
  closeBtn.props.onPress();
  assert.equal(shell.calls.routerBack, 1);
  assert.equal(shell.calls.respond.length, 0);
  shell.calls.routerBack = 0;

  const radios = () => tree.findAllByType("Pressable" as never).filter((n) => n.props.accessibilityRole === "radio");
  const button = (pattern: RegExp) => tree.findAllByType("Button" as never).find((b) => pattern.test(b.props.title))!;
  const customInput = () => tree.findByType("TextInput" as never);

  // Pick step 1 option, verify Send stays disabled until step 2 is filled; verify choice <-> custom text mutual exclusion.
  assert.equal(radios().length, 4);
  await act(async () => radios()[0].props.onPress());
  assert.equal(button(/^Send/).props.disabled, true);
  await act(async () => radios()[3].props.onPress());
  assert.equal(button(/^Send/).props.disabled, false);
  await act(async () => customInput().props.onChangeText("Only on demand"));
  assert.equal(radios()[3].props.accessibilityState.checked, false, "typing custom text clears picked radio");
  assert.equal(button(/^Send/).props.disabled, false);

  // Rerender under sibling arrival in the SAME chat + streaming in the other chat + cloned request object.
  const siblingAlpha = fixture.host.question(fixture.chatAlpha, fixture.taskAlpha, {
    question: "Second alpha question",
    choices: ["Later", "Now"],
    allowFreeform: false,
  });
  await act(async () => {
    fixture.syncStore({
      live: {
        active: ["chat-beta"],
        streams: { "chat-beta": true },
        requests: fixture.host.snapshot().map((item) => structuredClone(item)),
      },
    });
    screen.root.update(el(shell.RequestSheet));
  });
  assert.deepEqual(
    radios().filter((n) => n.props.accessibilityState.checked).map((n) => n.props.accessibilityLabel),
    ["Ink"],
    "rerender must preserve picked choice",
  );
  assert.ok(allText(tree).includes("Only on demand"), "rerender must preserve typed draft");
  assert.equal(allText(tree).includes("Second alpha question"), false);

  // Hold in-flight respond: double-tap sends only once, controls lock while busy, failed send keeps editable draft.
  const firstAttempt = shell.holdNextRespond();
  await act(async () => {
    button(/^Send/).props.onPress();
    button(/^Send/).props.onPress();
  });
  await firstAttempt.started;
  assert.equal(shell.calls.respond.length, 1);
  assert.equal(button(/^Send/).props.disabled, true);
  assert.equal(button(/^Send/).props.loading, true);
  assert.equal(button(/^Dismiss$/).props.disabled, true);
  assert.ok(radios().every((r) => r.props.disabled === true));
  assert.equal(customInput().props.editable, false);

  await act(async () => {
    firstAttempt.fail(new Error("Temporary link drop"));
    await Promise.resolve();
  });
  assert.equal(shell.calls.toasts.at(-1)?.text, "Temporary link drop");
  assert.equal(alphaWakes, 0);
  assert.equal(betaWakes, 0);
  assert.equal(button(/^Send/).props.loading, false);
  assert.equal(button(/^Send/).props.disabled, false);
  assert.equal(customInput().props.editable, true);
  assert.ok(allText(tree).includes("Only on demand"));

  // Edit BOTH steps after the failed attempt and send the edited final answer.
  await act(async () => radios()[1].props.onPress());
  await act(async () => customInput().props.onChangeText("Manual trigger only"));
  await act(async () => button(/^Send/).props.onPress());

  assert.deepEqual(await alphaPromise, { design: "Paper", opening: "Manual trigger only" });
  assert.equal(alphaWakes, 1);
  assert.equal(betaWakes, 0);
  assert.deepEqual(shell.calls.respond.at(-1), {
    id: reqAlpha.id,
    answer: { action: "answer", answers: { design: "Paper", opening: "Manual trigger only" } },
  });
  assert.equal(fixture.chatAlpha.messages.filter((m: any) => m.receipt).length, 1);
  assert.equal(fixture.chatBeta.messages.filter((m: any) => m.receipt).length, 0);
  assert.ok(allText(tree).includes("Sent"), "question shows compact Sent receipt before snapshot sync");

  // Sync host removal of reqAlpha while siblingAlpha (same chat) and reqBeta (other chat) remain open.
  await act(async () => fixture.syncStore());
  assert.equal(tree.findAllByType("Modal" as never).length, 0);
  assert.equal(tree.findByType("EmptyState" as never).props.title, "This request is no longer available");
  assert.equal(shell.calls.routerBack, 1);
  const remaining = fixture.host.snapshot();
  assert.deepEqual(
    remaining.map((r) => r.id).sort(),
    [reqBeta.id, remaining.find((r) => r.title === "Second alpha question")!.id].sort(),
  );
  assert.deepEqual(shell.calls.a2uiAction, []);
  assert.deepEqual(shell.calls.a2uiFunction, []);
  assert.deepEqual(shell.calls.a2uiPatch, []);

  fixture.host.cancel();
  await Promise.allSettled([betaPromise, siblingAlpha]);
});

test("RequestSheet blocks mismatched chat, mismatched host, nodeJob, member-restricted, and expired requests, and handles unified host offline/online", async (t) => {
  const now = new Date(2026, 2, 15, 12, 0, 0).getTime();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const previous = useApp.getState();
  const fixture = makeHostFixture();
  t.after(async () => {
    fixture.host.cancel();
    await act(async () => useApp.setState(previous));
  });

  const liveReq: AgentRequest = {
    id: "req-live",
    chatId: "chat-alpha",
    botId: "bot-pip",
    kind: "question",
    title: "Choose color",
    choices: ["Blue", "Green"],
    time: now,
    expiresAt: now + 5000,
  };
  const siblingReq: AgentRequest = {
    id: "req-sibling",
    chatId: "chat-alpha",
    botId: "bot-pip",
    kind: "question",
    title: "Sibling question",
    choices: ["Stay", "Go"],
    time: now,
  };
  const expiredReq: AgentRequest = {
    id: "req-expired",
    chatId: "chat-alpha",
    botId: "bot-pip",
    kind: "question",
    title: "Already expired",
    choices: ["Old"],
    time: now - 10_000,
    expiresAt: now - 1,
  };
  const nodeReq: AgentRequest = {
    id: "req-node",
    chatId: "node-job-9",
    botId: "bot-pip",
    kind: "permission",
    title: "Node command",
    nodeJob: true,
    time: now,
  };
  const permReq: AgentRequest = {
    id: "req-perm",
    chatId: "chat-alpha",
    botId: "bot-pip",
    kind: "permission",
    title: "Owner approval",
    time: now,
  };

  const setRequests = (requests: AgentRequest[], extraParts: Record<string, unknown> = {}, extraState: Record<string, unknown> = {}) => {
    fixture.syncStore({ ...extraParts, live: { requests } }, extraState);
  };

  const pool = [
    { pairing: { serverId: "host-a" }, synced: true, link: "online", parts: { meta: { serverId: "host-a" } } },
    { pairing: { serverId: "host-b" }, synced: true, link: "online", parts: { meta: { serverId: "host-b" } } },
  ];

  const shell = createShellHarness({
    params: { id: "req-live", chatId: "chat-beta" },
    pool,
    respondImpl: async (id) => {
      if (id === "req-live" && Date.now() >= liveReq.expiresAt!) throw new Error("This request has expired.");
      if (id === scopeId("host-b", "req-remote")) return { ok: true };
      throw new Error("Unexpected request: " + id);
    },
  });

  // 1. Mismatched chatId.
  setRequests([liveReq, siblingReq, expiredReq, nodeReq, permReq]);
  let screen = await mountTracked(t, el(shell.RequestSheet));
  assert.equal(screen.root.root.findAllByType("Modal" as never).length, 0);
  assert.equal(screen.root.root.findByType("EmptyState" as never).props.title, "This request is no longer available");
  await screen.unmount();

  // 2. Mismatched host param.
  Object.assign(shell.params, { id: "req-live", chatId: "chat-alpha", host: "host-other" });
  screen = await mountTracked(t, el(shell.RequestSheet));
  assert.equal(screen.root.root.findAllByType("Modal" as never).length, 0);
  assert.equal(screen.root.root.findByType("EmptyState" as never).props.title, "This request is no longer available");
  await screen.unmount();

  // 3. Explicit nodeJob request is blocked.
  Object.assign(shell.params, { id: "req-node", chatId: "node-job-9", host: undefined });
  screen = await mountTracked(t, el(shell.RequestSheet));
  assert.equal(screen.root.root.findAllByType("Modal" as never).length, 0);
  assert.equal(screen.root.root.findByType("EmptyState" as never).props.title, "This request is no longer available");
  await screen.unmount();

  // 4. Member without permission authority cannot answer a permission request.
  Object.assign(shell.params, { id: "req-perm", chatId: "chat-alpha", host: undefined });
  setRequests([permReq], {
    meta: { serverId: "host-a", you: { kind: "member", memberId: "m-1" } },
    team: { me: { memberId: "m-1", role: { perms: { agents: ["chat"] } } } },
  });
  screen = await mountTracked(t, el(shell.RequestSheet));
  assert.equal(screen.root.root.findAllByType("Modal" as never).length, 0);
  assert.equal(screen.root.root.findByType("EmptyState" as never).props.title, "This request is no longer available");
  await screen.unmount();

  // 5. Already-expired request on mount.
  Object.assign(shell.params, { id: "req-expired", chatId: "chat-alpha", host: undefined });
  setRequests([expiredReq, siblingReq]);
  screen = await mountTracked(t, el(shell.RequestSheet));
  assert.equal(screen.root.root.findAllByType("Modal" as never).length, 0);
  assert.equal(screen.root.root.findByType("EmptyState" as never).props.title, "This request is no longer available");
  assert.equal(shell.calls.routerBack, 0);
  await screen.unmount();

  // 6. Live request that expires mid-edit: host rejects stale send cleanly, and next sync closes without substituting sibling.
  Object.assign(shell.params, { id: "req-live", chatId: "chat-alpha", host: "host-a" });
  setRequests([liveReq, siblingReq]);
  screen = await mountTracked(t, el(shell.RequestSheet));
  let tree = screen.root.root;
  assert.equal(tree.findAllByType("Modal" as never).length, 1);

  const radio = tree.findAllByType("Pressable" as never).find((n) => n.props.accessibilityLabel === "Blue")!;
  await act(async () => radio.props.onPress());
  t.mock.timers.tick(6000);

  const sendBtn = () => tree.findAllByType("Button" as never).find((b) => /^Send/.test(b.props.title))!;
  await act(async () => sendBtn().props.onPress());
  assert.equal(shell.calls.toasts.at(-1)?.text, "This request has expired.");
  assert.equal(allText(tree).includes("Sent"), false);
  assert.equal(sendBtn().props.loading, false);

  await act(async () => setRequests([liveReq, siblingReq]));
  assert.equal(tree.findAllByType("Modal" as never).length, 0);
  assert.equal(tree.findByType("EmptyState" as never).props.title, "This request is no longer available");
  assert.equal(shell.calls.routerBack, 1);
  await screen.unmount();

  // 7. Unified secondary host: cross-host chat mismatch blocked; offline waits without closing; online answers exact scoped ID.
  const remoteId = scopeId("host-b", "req-remote");
  const remoteChatId = scopeId("host-b", "chat-remote");
  const remoteReq: AgentRequest = {
    id: remoteId,
    chatId: remoteChatId,
    botId: scopeId("host-b", "bot-b"),
    kind: "question",
    title: "Remote host question",
    choices: ["Run on Laptop"],
    hostName: "Laptop",
    time: now + 6000,
  };
  const unifiedHosts = (bState: "online" | "offline") => [
    { id: "host-a", name: "Studio", primary: true, included: true, state: "online", bots: 1 },
    { id: "host-b", name: "Laptop", primary: false, included: true, state: bState, bots: 1 },
  ];

  // Cross-host chat mismatch (remote request id paired with primary chatId).
  Object.assign(shell.params, { id: remoteId, chatId: "chat-alpha", host: "host-b" });
  setRequests([remoteReq, siblingReq], {}, { unified: true, unifiedHosts: unifiedHosts("online") });
  screen = await mountTracked(t, el(shell.RequestSheet));
  assert.equal(screen.root.root.findAllByType("Modal" as never).length, 0);
  assert.equal(screen.root.root.findByType("EmptyState" as never).props.title, "This request is no longer available");
  await screen.unmount();

  // Valid unified secondary host request: offline -> Waiting, online -> answer exact scoped ID -> removed closes without primary substitution.
  shell.calls.routerBack = 0;
  Object.assign(shell.params, { id: remoteId, chatId: remoteChatId, host: "host-b" });
  setRequests([remoteReq, siblingReq], {}, { unified: true, unifiedHosts: unifiedHosts("online") });
  screen = await mountTracked(t, el(shell.RequestSheet));
  tree = screen.root.root;
  assert.equal(tree.findAllByType("Modal" as never).length, 1);
  assert.ok(allText(tree).some((line) => line.includes("Laptop")));

  await act(async () => setRequests([remoteReq, siblingReq], {}, { unified: true, unifiedHosts: unifiedHosts("offline") }));
  assert.equal(tree.findAllByType("Modal" as never).length, 0);
  assert.equal(tree.findByType("EmptyState" as never).props.title, "Waiting for your computer");
  assert.equal(shell.calls.routerBack, 0);

  await act(async () => setRequests([remoteReq, siblingReq], {}, { unified: true, unifiedHosts: unifiedHosts("online") }));
  assert.equal(tree.findAllByType("Modal" as never).length, 1);
  await act(async () => tree.findAllByType("Pressable" as never).find((n) => n.props.accessibilityLabel === "Run on Laptop")!.props.onPress());
  await act(async () => tree.findAllByType("Button" as never).find((b) => /^Send/.test(b.props.title))!.props.onPress());
  assert.deepEqual(shell.calls.respond.at(-1), { id: remoteId, answer: { action: "answer", value: "Run on Laptop" } });

  await act(async () => setRequests([siblingReq], {}, { unified: true, unifiedHosts: unifiedHosts("online") }));
  assert.equal(tree.findAllByType("Modal" as never).length, 0);
  assert.equal(shell.calls.routerBack, 1);
  assert.deepEqual(shell.calls.respond.map((c) => c.id), ["req-live", remoteId]);
});

test("RequestSheet mounts GroupCard with draftGroup busy locking, freeform override, rerender survival, and idempotent/rotated submissionId", async (t) => {
  const previous = useApp.getState();
  const fixture = makeHostFixture();
  t.after(async () => {
    fixture.host.cancel();
    await act(async () => useApp.setState(previous));
  });

  const groupPromise = fixture.host.stage(fixture.chatAlpha, fixture.taskAlpha, [
    { kind: "permission", request: { kind: "write", title: "Write config" } },
    { kind: "question", request: { question: "Target env?", choices: ["Staging", "Prod"], allowFreeform: true } },
  ]);
  const otherBeta = fixture.host.question(fixture.chatBeta, fixture.taskBeta, {
    question: "Beta unrelated",
    choices: ["Keep"],
    allowFreeform: false,
  });

  const [groupReq] = fixture.host.snapshot().filter((r) => r.group);
  assert.ok(groupReq?.group);
  fixture.syncStore();

  const shell = createShellHarness({
    params: { id: groupReq.id, chatId: "chat-alpha" },
    respondImpl: async (id, answer) => {
      const result = fixture.host.respond(id, answer);
      fixture.syncStore();
      return result;
    },
  });

  const screen = await mountTracked(t, el(shell.RequestSheet));
  const tree = screen.root.root;
  const radios = () => tree.findAllByType("Pressable" as never).filter((n) => n.props.accessibilityRole === "radio");
  const sendBtn = () => tree.findAllByType("Button" as never).find((b) => b.props.title === "Send")!;
  const answerInput = () => tree.findByType("TextInput" as never);

  assert.ok(allText(tree).includes("0 of 2 answered"));
  assert.equal(sendBtn().props.disabled, true);

  // Hold first draftGroup sync: verify busy disables controls until host increments revision.
  const holdDraft = shell.holdNextRespond();
  await act(async () => radios().find((r) => r.props.accessibilityLabel === "Allow once")!.props.onPress());
  await holdDraft.started;
  assert.equal((shell.calls.respond[0].answer as any).action, "draftGroup");
  assert.equal((shell.calls.respond[0].answer as any).revision, 1);
  assert.equal(sendBtn().props.disabled, true);
  assert.equal(sendBtn().props.loading, true);
  assert.ok(radios().every((r) => r.props.disabled === true));
  assert.equal(answerInput().props.editable, false);

  await act(async () => {
    holdDraft.release();
    await Promise.resolve();
  });
  assert.ok(allText(tree).includes("1 of 2 answered"));
  assert.equal(sendBtn().props.loading, false);
  assert.equal(sendBtn().props.disabled, true);

  // Pick Staging (draftGroup rev 2 -> 3), then override with custom freeform text (draftGroup clears indices rev 3 -> 4).
  await act(async () => radios().find((r) => r.props.accessibilityLabel === "Staging")!.props.onPress());
  assert.ok(allText(tree).includes("2 of 2 answered"));
  await act(async () => answerInput().props.onChangeText("Preview cluster"));
  assert.equal((shell.calls.respond.at(-1)!.answer as any).action, "draftGroup");
  assert.deepEqual((shell.calls.respond.at(-1)!.answer as any).indices, []);
  assert.ok(allText(tree).includes("2 of 2 answered"));
  assert.ok(allText(tree).includes("Preview cluster"));

  // Rerender with unrelated stream update: local typed freeform and shared selection survive.
  await act(async () => {
    fixture.syncStore({ live: { active: ["chat-beta"], streams: { "chat-beta": true } } });
    screen.root.update(el(shell.RequestSheet));
  });
  assert.ok(allText(tree).includes("2 of 2 answered"));
  assert.ok(allText(tree).includes("Preview cluster"));
  assert.equal(sendBtn().props.disabled, false);

  // First submitGroup fails: retrying without editing reuses exact submissionId; editing stays local (no extra draftGroup) and rotates submissionId.
  const fail1 = shell.holdNextRespond();
  await act(async () => sendBtn().props.onPress());
  const firstSubmit = await fail1.started;
  const subId1 = (firstSubmit.answer as any).submissionId as string;
  assert.equal((firstSubmit.answer as any).action, "submitGroup");
  await act(async () => { fail1.fail(new Error("Offline")); await Promise.resolve(); });

  const fail2 = shell.holdNextRespond();
  await act(async () => sendBtn().props.onPress());
  const retrySubmit = await fail2.started;
  assert.equal((retrySubmit.answer as any).submissionId, subId1, "retry without edit must preserve submissionId");
  await act(async () => { fail2.fail(new Error("Still offline")); await Promise.resolve(); });

  const countBeforeLocalEdit = shell.calls.respond.length;
  await act(async () => answerInput().props.onChangeText("Canary cluster"));
  assert.equal(shell.calls.respond.length, countBeforeLocalEdit, "pure freeform edit must stay local until Send");

  await act(async () => sendBtn().props.onPress());
  const finalSubmit = shell.calls.respond.at(-1)!.answer as any;
  assert.equal(finalSubmit.action, "submitGroup");
  assert.notEqual(finalSubmit.submissionId, subId1, "editing draft must rotate submissionId");

  assert.deepEqual(await groupPromise, [
    { allow: true, interactive: true },
    { answer: "Canary cluster", wasFreeform: true },
  ]);
  assert.equal(fixture.chatAlpha.messages.filter((m: any) => m.receipt).length, 1);
  assert.equal(fixture.chatBeta.messages.filter((m: any) => m.receipt).length, 0);
  assert.equal(shell.calls.routerBack, 1);
  assert.ok(shell.calls.respond.every((c) => c.id === groupReq.id));

  fixture.host.cancel();
  await Promise.allSettled([otherBeta]);
});

test("RequestSheet executes review-gated Permission, editable Form, and SecureInput outcomes with error recovery", async (t) => {
  const previous = useApp.getState();
  const fixture = makeHostFixture();
  t.after(async () => {
    fixture.host.cancel();
    await act(async () => useApp.setState(previous));
  });

  // 1. Review-gated Permission with remember checkbox.
  const permReq: AgentRequest = {
    id: "perm-script",
    chatId: "chat-alpha",
    botId: "bot-pip",
    kind: "permission",
    title: "Run deploy script",
    review: true,
    remember: "deploy script",
    detail: "echo step\n".repeat(40),
  };
  fixture.syncStore({ live: { requests: [permReq] } });
  const shell = createShellHarness({ params: { id: "perm-script", chatId: "chat-alpha" } });
  let screen = await mountTracked(t, el(shell.RequestSheet));
  let tree = screen.root.root;
  const titles = () => tree.findAllByType("Button" as never).map((b) => b.props.title);
  assert.deepEqual(titles(), ["Deny"], "affirmative approval stays locked before reading to the bottom");

  const scroll = tree.findAllByType("ScrollView" as never).find((node) => node.props.onContentSizeChange)!;
  await act(async () => {
    scroll.props.onLayout({ nativeEvent: { layout: { height: 220 } } });
    scroll.props.onContentSizeChange(320, 900);
    scroll.props.onScroll({ nativeEvent: { contentOffset: { y: 680 } } });
  });
  assert.ok(titles().includes("Approve"));
  await act(async () => tree.findByType("Switch" as never).props.onValueChange(true));
  assert.ok(titles().includes("Always allow"));
  await act(async () => tree.findAllByType("Button" as never).find((b) => b.props.title === "Always allow")!.props.onPress());
  // Post-success pre-sync re-taps (same or opposite action) must not emit duplicate host requests.
  await act(async () => {
    tree.findAllByType("Button" as never).find((b) => b.props.title === "Always allow")!.props.onPress();
    tree.findAllByType("Button" as never).find((b) => b.props.title === "Deny")!.props.onPress();
  });
  assert.deepEqual(shell.calls.respond, [{ id: "perm-script", answer: { action: "remember", reviewed: true } }]);
  await screen.unmount();

  // 2. Editable Form with required text, enum choice, and boolean switch across rerender.
  shell.calls.respond.length = 0;
  const formReq: AgentRequest = {
    id: "form-deploy",
    chatId: "chat-alpha",
    botId: "bot-pip",
    kind: "form",
    title: "Deploy settings",
    schema: {
      required: ["host"],
      properties: {
        host: { type: "string", title: "Target host" },
        region: { type: "string", title: "Region", enum: ["us", "eu"], enumNames: ["US East", "EU West"] },
        dryRun: { type: "boolean", title: "Dry run" },
      },
    },
  };
  Object.assign(shell.params, { id: "form-deploy", chatId: "chat-alpha" });
  fixture.syncStore({ live: { requests: [formReq] } });
  screen = await mountTracked(t, el(shell.RequestSheet));
  tree = screen.root.root;
  const sendForm = () => tree.findAllByType("Button" as never).find((b) => b.props.title === "Send answer")!;
  const hostField = () => tree.findAllByType("Field" as never).find((f) => f.props.label === "Target host")!;
  assert.equal(sendForm().props.disabled, true);
  await act(async () => hostField().props.onChangeText("eu.internal"));
  await act(async () => tree.findAllByType("Pressable" as never).find((p) => p.props.accessibilityLabel === "EU West")!.props.onPress());
  await act(async () => tree.findByType("Switch" as never).props.onValueChange(true));
  await act(async () => {
    fixture.syncStore({ live: { requests: [structuredClone(formReq)], streams: { "chat-beta": true } } });
    screen.root.update(el(shell.RequestSheet));
  });
  assert.equal(hostField().props.value, "eu.internal");
  assert.equal(sendForm().props.disabled, false);
  await act(async () => sendForm().props.onPress());
  assert.deepEqual(shell.calls.respond, [{
    id: "form-deploy",
    answer: { action: "accept", content: { host: "eu.internal", region: "eu", dryRun: true } },
  }]);
  await screen.unmount();

  // 3. SecureInput: failed send preserves ref values for retry; success sends cleaned content and clears refs without leaking to store.
  shell.calls.respond.length = 0;
  shell.calls.toasts.length = 0;
  const secureReq: AgentRequest = {
    id: "sec-login",
    chatId: "chat-alpha",
    botId: "bot-pip",
    kind: "secure",
    title: "Sign in to build server",
    fields: [
      { key: "password", label: "Password", kind: "password" },
      { key: "otp", label: "One-time code", kind: "code", optional: true },
    ],
  };
  Object.assign(shell.params, { id: "sec-login", chatId: "chat-alpha" });
  fixture.syncStore({ live: { requests: [secureReq] } });
  screen = await mountTracked(t, el(shell.RequestSheet));
  tree = screen.root.root;
  const sendSecure = () => tree.findAllByType("Button" as never).find((b) => b.props.title === "Send securely")!;
  assert.equal(sendSecure().props.disabled, true);
  const [passInput, otpInput] = tree.findAllByType("TextInput" as never);
  await act(async () => {
    passInput.props.onChangeText(" p@ss ");
    otpInput.props.onChangeText(" 123 456 ");
  });
  assert.equal(sendSecure().props.disabled, false);
  assert.equal(JSON.stringify(useApp.getState()).includes("p@ss"), false);

  const failSec = shell.holdNextRespond();
  await act(async () => sendSecure().props.onPress());
  await failSec.started;
  await act(async () => { failSec.fail(new Error("Link busy")); await Promise.resolve(); });
  assert.equal(shell.calls.toasts.at(-1)?.text, "That didn't send. Try again.");
  assert.equal(sendSecure().props.disabled, false);

  await act(async () => passInput.props.onChangeText(" p@ss2 "));
  await act(async () => sendSecure().props.onPress());
  assert.deepEqual(shell.calls.respond.at(-1), {
    id: "sec-login",
    answer: { action: "accept", content: { password: " p@ss2 ", otp: "123456" } },
  });
  assert.ok(allText(tree).includes("Sent securely"));
});

test("phone Inbox has no queue, Respond or stray wake for a notice beside a settled approval", async t => {
  const previous = useApp.getState();
  const fixture = makeHostFixture();
  t.after(async () => { await act(async () => useApp.setState(previous)); });
  const shell = createShellHarness({});
  const bots = new Map(fixture.bots.map(bot => [bot.id, bot]));
  const notice = { surfaceId: "notice", createdAt: Date.now(), dataModel: {}, components: [
    { id: "root", component: "ActionRow", title: "Report ready", actions: [
      { id: "open", label: "Open report", action: { functionCall: { "@call": "openUrl", args: { url: "https://example.org" } } } },
      { id: "ack", label: "Got it", action: { event: { name: "ack" } } },
    ] },
  ] };
  const approval = { ...notice, surfaceId: "review", components: [
    { id: "root", component: "ApprovalCard", title: "Publish?", approveAction: { event: { name: "publish" } } },
  ] };
  const deliver = (...a2uiSurfaces: object[]) => fixture.syncStore({
    chats: withInboxActions([fixture.chatAlpha], [{ id: "working", status: "Working", chatId: fixture.chatAlpha.id, a2uiSurfaces }]),
  });
  function Queue() {
    const access = shell.useWorkAccess();
    const needs = shell.useNeeds(useApp(s => s.parts.tasks), bots, access, () => assert.fail("unexpected chat jump"));
    return el(shell.InboxNeedsYou, { needs });
  }
  deliver(notice);
  const screen = await mountTracked(t, el(Queue));
  const tree = screen.root.root;
  const respond = () => tree.findAllByType("Button" as never).filter(b => b.props.title === "Respond");
  assert.equal(respond().length, 0);
  await act(async () => deliver(notice, approval));
  assert.ok(allText(tree).includes("Needs you · 1"));
  assert.equal(respond().length, 1);
  await act(async () => respond()[0].props.onPress());
  assert.equal(respond().length, 0);
  assert.equal(tree.findAllByType("Button" as never).filter(b => b.props.title === "Open request").length, 1);
  await act(async () => deliver(notice, { ...approval, acted: { "review:root:approve:publish:0": {} } }));
  assert.equal(respond().length, 0);
  assert.equal(tree.findAllByType("Row" as never).length, 0);
  assert.deepEqual(shell.calls.respond, []);
});

test("InboxUpdates.NeedsYou embeds production RequestPanel, preserves drafts across arrivals, skips/closes/expires cleanly, and routes non-embedded items accurately", async (t) => {
  const now = new Date(2026, 2, 15, 12, 0, 0).getTime();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const previous = useApp.getState();
  const fixture = makeHostFixture();
  t.after(async () => {
    fixture.host.cancel();
    await act(async () => useApp.setState(previous));
  });

  const q1Done = fixture.host.question(fixture.chatAlpha, fixture.taskAlpha, {
    question: "First alpha question",
    choices: ["A", "B"],
    allowFreeform: true,
  });
  const q2Done = fixture.host.question(fixture.chatBeta, fixture.taskBeta, {
    question: "Second beta question",
    choices: ["C", "D"],
    allowFreeform: true,
  });
  const [q1, q2] = fixture.host.snapshot();
  // Distinct descending times ensure deterministic pass order: q1 -> q2 -> qExp -> sec.
  q1.time = now + 40;
  q2.time = now + 30;
  const qExp: AgentRequest = {
    id: "q-expiring",
    chatId: "chat-alpha",
    botId: "bot-pip",
    kind: "question",
    title: "Expiring soon",
    choices: ["Fast"],
    time: now + 20,
    expiresAt: now + 3000,
  };
  const secReq: AgentRequest = {
    id: "q-secure",
    chatId: "chat-beta",
    botId: "bot-muse",
    kind: "secure",
    title: "Top Secret Key",
    time: now + 10,
  };
  const permReq: AgentRequest = {
    id: "p-inline",
    chatId: "chat-alpha",
    botId: "bot-pip",
    kind: "permission",
    title: "Approve build",
    time: now + 50,
  };
  const nodeReq: AgentRequest = {
    id: "p-node",
    chatId: "node-job-77",
    botId: "bot-pip",
    kind: "permission",
    title: "Node job",
    nodeJob: true,
    sourceBotName: "Gordie",
    sourceHostName: "Mac Studio",
    time: now + 5,
  };
  const cardChat: ChatSummary = {
    id: "chat-card",
    botId: "bot-pip",
    title: "Card thread",
    time: now + 15,
    count: 2,
    inboxActions: [{ key: "card-form", kind: "form", at: 5, time: now + 15 }],
  } as ChatSummary;
  const reviewTask: BotTask = {
    id: "task-review",
    title: "Check release notes",
    botId: "bot-pip",
    status: "review",
    reviewers: [{ kind: "person", id: "owner" }],
    updatedAt: now + 12,
  } as BotTask;

  const extraReqs = () => [qExp, secReq, permReq, nodeReq];
  const syncQueue = () => {
    fixture.syncStore({
      chats: [...fixture.chats, cardChat],
      tasks: [reviewTask],
      live: { requests: [...fixture.host.snapshot().map((r) => structuredClone(r)), ...extraReqs()] },
    });
  };
  syncQueue();

  const openedThreads: Array<{ id: string; params?: unknown }> = [];
  const shell = createShellHarness({
    respondImpl: async (id, answer) => {
      const result = fixture.host.respond(id, answer);
      syncQueue();
      return result;
    },
  });

  function QueueShell() {
    const access = shell.useWorkAccess();
    const bots = new Map(fixture.bots.map((b) => [b.id, b]));
    const needs = shell.useNeeds(useApp((s) => s.parts.tasks), bots, access, (id: string, p?: unknown) => openedThreads.push({ id, params: p }));
    return el(shell.InboxNeedsYou, { needs });
  }

  const screen = await mountTracked(t, el(QueueShell));
  const tree = screen.root.root;
  const row = (title: string) => tree.findAllByType("Row" as never).find((r) => r.props.title === title);
  const button = (pattern: RegExp) => tree.findAllByType("Button" as never).find((b) => pattern.test(b.props.title))!;

  assert.ok(allText(tree).includes("Needs you · 8"));
  assert.equal(row("Questions")?.props.value, "4");
  assert.equal(row("Approvals")?.props.value, "2");
  assert.equal(row("Tasks")?.props.value, "1");
  assert.equal(row("Chat cards")?.props.value, "1");

  // Open Questions pass -> close via DecisionModal Close review exits cleanly with zero host calls.
  await act(async () => row("Questions")!.props.onPress());
  assert.equal(tree.findAllByType("Modal" as never).length, 1);
  await act(async () => tree.findByProps({ accessibilityRole: "button", accessibilityLabel: "Close review" }).props.onPress());
  assert.equal(tree.findAllByType("Modal" as never).length, 0);
  assert.equal(shell.calls.respond.length, 0);
  assert.equal(row("Questions")?.props.value, "4");

  // Hiding an embedded permission must never answer it, write a receipt, or wake its chat.
  await act(async () => row("Approvals")!.props.onPress());
  assert.ok(allText(tree).includes("Approve build"));
  await act(async () => button(/^Dismiss from Inbox$/).props.onPress());
  const prompt = shell.calls.alerts.at(-1) as [string, string, { text: string; onPress?: () => void }[]];
  assert.match(prompt[1], /stay open/);
  await act(async () => prompt[2].find(item => item.text === "Dismiss item")!.onPress!());
  assert.equal(row("Approvals")?.props.value, "1");
  assert.equal(shell.calls.respond.length, 0);
  assert.equal(shell.calls.a2uiPatch.length, 0);
  assert.equal(openedThreads.length, 0);
  await act(async () => button(/^Undo$/).props.onPress());
  assert.equal(row("Approvals")?.props.value, "2");

  // Reopen Questions pass -> q1 mounts real RequestPanel inside DecisionModal.
  await act(async () => row("Questions")!.props.onPress());
  assert.ok(allText(tree).includes("First alpha question"));
  assert.equal(tree.findAllByType("Modal" as never).length, 1);

  const input = () => tree.findByType("TextInput" as never);
  await act(async () => input().props.onChangeText("Draft alpha"));

  // A brand-new higher-priority question arrives while editing q1: pass stays pinned on q1 and preserves draft.
  const qNewDone = fixture.host.question(fixture.chatBeta, fixture.taskBeta, {
    question: "Fresh arrival",
    choices: ["Now"],
    allowFreeform: false,
  });
  const qNew = fixture.host.snapshot().find((r) => r.title === "Fresh arrival")!;
  qNew.time = now + 500;
  await act(async () => syncQueue());
  assert.ok(allText(tree).includes("First alpha question"));
  assert.ok(allText(tree).includes("Draft alpha"));
  assert.equal(allText(tree).includes("Fresh arrival"), false);

  // Busy double-tap + failure recovery + edit + final answer resolves ONLY q1 in chat-alpha.
  const holdQ1 = shell.holdNextRespond();
  await act(async () => {
    button(/^Send/).props.onPress();
    button(/^Send/).props.onPress();
  });
  await holdQ1.started;
  assert.equal(shell.calls.respond.length, 1);
  assert.equal(button(/^Send/).props.disabled, true);
  assert.equal(input().props.editable, false);
  await act(async () => { holdQ1.fail(new Error("Host busy")); await Promise.resolve(); });
  assert.equal(button(/^Send/).props.disabled, false);

  await act(async () => input().props.onChangeText("Final alpha"));
  await act(async () => button(/^Send/).props.onPress());
  assert.deepEqual(await q1Done, { answer: "Final alpha", wasFreeform: true });
  assert.equal(fixture.chatAlpha.messages.filter((m: any) => m.receipt).length, 1);
  assert.equal(fixture.chatBeta.messages.filter((m: any) => m.receipt).length, 0);

  // Automatically advanced to q2 with clean draft (no bleed from q1).
  assert.ok(allText(tree).includes("Second beta question"));
  assert.equal(allText(tree).includes("Final alpha"), false);

  // Skip q2 without sending any host request -> lands on qExp.
  const respondsBeforeSkip = shell.calls.respond.length;
  await act(async () => button(/^Skip for now$/).props.onPress());
  assert.equal(shell.calls.respond.length, respondsBeforeSkip);
  assert.ok(allText(tree).includes("Expiring soon"));

  // Expire qExp mid-pass and sync -> drops qExp cleanly with zero respond calls and advances to secReq (NOT embedded).
  t.mock.timers.tick(4000);
  await act(async () => syncQueue());
  assert.equal(shell.calls.respond.length, respondsBeforeSkip);
  assert.equal(tree.findAllByType("Modal" as never).length, 0, "secure request must not mount embedded RequestPanel");
  assert.ok(allText(tree).includes("Secure input"));
  assert.equal(allText(tree).includes("Top Secret Key"), false, "secure title must stay masked in status card");

  button(/^Respond$/).props.onPress();
  assert.deepEqual(shell.calls.routerPush.at(-1), { pathname: "/chat/request", params: { id: "q-secure", chatId: "chat-beta" } });
  await act(async () => tree.findByProps({ accessibilityLabel: "Done" }).props.onPress());

  // Skipped q2 and fresh qNew both remain pending in the queue summary.
  assert.equal(row("Questions")?.props.value, "3");

  // Verify Approvals group embeds permReq, skips cleanly, and routes nodeJob to /node-approval.
  await act(async () => row("Approvals")!.props.onPress());
  assert.ok(allText(tree).includes("Approve build"));
  await act(async () => button(/^Skip for now$/).props.onPress());
  assert.equal(tree.findAllByType("Modal" as never).length, 0, "nodeJob must not mount embedded RequestPanel");
  button(/^Respond$/).props.onPress();
  assert.deepEqual(shell.calls.routerPush.at(-1), { pathname: "/node-approval", params: { request: "p-node", chat: "node-job-77" } });
  await act(async () => tree.findByProps({ accessibilityLabel: "Done" }).props.onPress());

  // Verify Chat cards routes to exact chat + message index, and Tasks routes with Review label.
  await act(async () => row("Chat cards")!.props.onPress());
  button(/^Open request$/).props.onPress();
  assert.deepEqual(openedThreads, [{ id: "chat-card", params: { at: "5" } }]);
  await act(async () => tree.findByProps({ accessibilityLabel: "Done" }).props.onPress());

  await act(async () => row("Tasks")!.props.onPress());
  button(/^Review$/).props.onPress();
  assert.deepEqual(shell.calls.routerPush.at(-1), { pathname: "/task/[id]", params: { id: "task-review" } });

  // When the active pass's remaining item vanishes and a brand-new item replaces it in the same update,
  // the pass exits to summary without substituting the new item into the active pass.
  const replacedReq: AgentRequest = {
    id: "q-replaced",
    chatId: "chat-alpha",
    botId: "bot-pip",
    kind: "question",
    title: "Replacement item",
    choices: ["Okay", "Change"],
    time: now + 900,
  };
  await act(async () => {
    fixture.syncStore({
      chats: fixture.chats,
      tasks: [],
      live: { requests: [replacedReq] },
    });
  });
  assert.equal(tree.findAllByType("Modal" as never).length, 0);
  assert.ok(allText(tree).includes("Needs you · 1"));
  assert.equal(row("Questions")?.props.value, "1");

  // Only q1 was ever answered; zero wrong requests or A2UI actions.
  assert.ok(shell.calls.respond.every((c) => c.id === q1.id));
  assert.deepEqual(shell.calls.a2uiAction, []);

  fixture.host.cancel();
  await Promise.allSettled([q2Done, qNewDone]);
});

test("InboxUpdates routes optional cards, tasks, and unread chats accurately, filters busy/expired items across rerenders, and clears/resets without host calls", async (t) => {
  const now = new Date(2026, 2, 15, 12, 0, 0).getTime();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const previous = useApp.getState();
  const fixture = makeHostFixture();
  t.after(async () => {
    fixture.host.cancel();
    await act(async () => useApp.setState(previous));
  });

  const chats: ChatSummary[] = [
    {
      id: "chat-opt",
      botId: "bot-pip",
      title: "Optional card thread",
      unread: true,
      time: now - 10,
      last: { role: "assistant", text: "Should not duplicate under away", time: now - 10 },
      inboxActions: [{ key: "opt-q", kind: "question", optional: true, at: 4, time: now - 10 }],
    } as ChatSummary,
    {
      id: "chat-required",
      botId: "bot-pip",
      title: "Required cards thread",
      time: now - 20,
      inboxActions: [
        { key: "req-approval", kind: "approval", optional: true, at: 1, time: now - 20 },
        { key: "req-form", kind: "form", at: 2, time: now - 20 },
        { key: "req-shared", kind: "question", optional: true, members: "chat", at: 3, time: now - 20 },
      ],
    } as ChatSummary,
    {
      id: "chat-unread",
      botId: "bot-muse",
      title: "Idle unread thread",
      unread: true,
      time: now - 30,
      last: { role: "assistant", text: "Summary ready", time: now - 30 },
    } as ChatSummary,
    {
      id: "chat-busy",
      botId: "bot-pip",
      title: "Busy thread",
      unread: true,
      time: now - 40,
      last: { role: "assistant", text: "Working reply", time: now - 40 },
    } as ChatSummary,
    {
      id: "chat-waiting",
      botId: "bot-pip",
      title: "Waiting thread",
      unread: true,
      time: now - 50,
      last: { role: "assistant", text: "Needs answer first", time: now - 50 },
    } as ChatSummary,
    {
      id: "chat-expired-wait",
      botId: "bot-muse",
      title: "Expired wait thread",
      unread: true,
      time: now - 60,
      last: { role: "assistant", text: "Expired request must not hide this", time: now - 60 },
    } as ChatSummary,
    {
      id: "chat-task-done",
      botId: "bot-pip",
      title: "Completed task thread",
      unread: true,
      time: now - 25,
      completedAt: now - 25,
      last: { role: "assistant", text: "Task chat reply", time: now - 25 },
    } as ChatSummary,
  ];

  const doneTask: BotTask = {
    id: "task-done",
    title: "Finished migration",
    botId: "bot-pip",
    status: "done",
    chatId: "chat-task-done",
    result: "Migrated 12 tables cleanly",
    history: [{ from: "working", to: "done", at: now - 25 }],
    updatedAt: now - 25,
  } as BotTask;

  const waitReq: AgentRequest = {
    id: "req-wait",
    chatId: "chat-waiting",
    botId: "bot-pip",
    kind: "question",
    title: "Still waiting",
    time: now - 50,
    expiresAt: now + 5000,
  };
  const expiredWaitReq: AgentRequest = {
    id: "req-wait-old",
    chatId: "chat-expired-wait",
    botId: "bot-muse",
    kind: "question",
    title: "Old wait",
    time: now - 60,
    expiresAt: now - 1,
  };
  const feedLive = { id: "feed-live", botId: "bot-pip", kind: "feed", title: "Live feed update", body: "Fresh", status: "open", createdAt: now - 5, expiresAt: now + 5000 };
  const feedExpired = { id: "feed-expired", botId: "bot-pip", kind: "feed", title: "Expired feed", body: "Gone", status: "open", createdAt: now - 5, expiresAt: now - 1 };
  const feedSnoozed = { id: "feed-snoozed", botId: "bot-pip", kind: "feed", title: "Snoozed feed", body: "Later", status: "open", createdAt: now - 5, snoozedUntil: now + 60_000 };

  fixture.syncStore({
    chats,
    tasks: [doneTask],
    board: [feedLive, feedExpired, feedSnoozed],
    live: { active: ["chat-busy"], requests: [waitReq, expiredWaitReq] },
  });

  const openedThreads: Array<{ id: string; params?: unknown }> = [];
  const shell = createShellHarness();

  function UpdatesShell({ useCustomOpen = true }: { useCustomOpen?: boolean }) {
    const access = shell.useWorkAccess();
    const bots = new Map(fixture.bots.map((b) => [b.id, b]));
    return el(shell.InboxUpdates, {
      chats: useApp((s) => s.parts.chats) ?? [],
      tasks: useApp((s) => s.parts.tasks),
      access,
      bots,
      openThread: useCustomOpen ? (id: string, p?: unknown) => openedThreads.push({ id, params: p }) : undefined,
    });
  }

  const screen = await mountTracked(t, el(UpdatesShell));
  const tree = screen.root.root;
  const row = (title: string) => tree.findAllByType("Row" as never).find((r) => r.props.title === title);
  const taps = () => tree.findAllByType("Tap" as never);

  assert.equal(row("Chat cards")?.props.value, "1", "only personal optional cards appear");
  assert.equal(row("While you were away")?.props.value, "4", "includes idle chat, expired-wait chat, done task, and live feed; excludes busy/waiting/expired/snoozed/duplicates");

  // Drill into Chat cards and open exact chat + message offset.
  await act(async () => row("Chat cards")!.props.onPress());
  taps().find((n) => n.props.accessibilityLabel?.includes("Optional card thread"))!.props.onPress();
  assert.deepEqual(openedThreads, [{ id: "chat-opt", params: { at: "4" } }]);

  // Back -> drill into While you were away, open unread chat, task result, and live feed.
  await act(async () => tree.findByProps({ accessibilityLabel: "Back" }).props.onPress());
  await act(async () => row("While you were away")!.props.onPress());
  const visibleLabels = () => taps().map((n) => String(n.props.accessibilityLabel ?? ""));
  assert.ok(visibleLabels().some((l) => l.includes("Idle unread thread")));
  assert.ok(visibleLabels().some((l) => l.includes("Expired wait thread")));
  assert.ok(visibleLabels().some((l) => l.includes("Finished migration")));
  assert.ok(visibleLabels().some((l) => l.includes("Live feed update")));
  assert.equal(visibleLabels().some((l) => l.includes("Completed task thread")), false, "done task owns its unread chat row");
  assert.equal(visibleLabels().some((l) => l.includes("Busy thread")), false);
  assert.equal(visibleLabels().some((l) => l.includes("Waiting thread")), false);
  assert.equal(visibleLabels().some((l) => l.includes("Required cards thread")), false);
  assert.equal(visibleLabels().some((l) => l.includes("Expired feed")), false);
  assert.equal(visibleLabels().some((l) => l.includes("Snoozed feed")), false);

  taps().find((n) => n.props.accessibilityLabel?.includes("Idle unread thread"))!.props.onPress();
  taps().find((n) => n.props.accessibilityLabel?.includes("Finished migration"))!.props.onPress();
  taps().find((n) => n.props.accessibilityLabel?.includes("Live feed update"))!.props.onPress();
  assert.deepEqual(openedThreads.at(-1), { id: "chat-unread", params: undefined });
  assert.deepEqual(shell.calls.routerPush, [
    { pathname: "/task/[id]", params: { id: "task-done" } },
    { pathname: "/inbox-update", params: { id: "feed-live" } },
  ]);

  // Verify default Work-tab openChat behavior when openThread prop is omitted.
  await act(async () => screen.root.update(el(UpdatesShell, { useCustomOpen: false })));
  taps().find((n) => n.props.accessibilityLabel?.includes("Idle unread thread"))!.props.onPress();
  assert.deepEqual(shell.calls.openChat, [{ id: "chat-unread", params: undefined }]);
  assert.equal(shell.calls.respond.length, 0, "opening the thread does not answer a request");

  // Rerender busy + expiry flips while staying drilled into While you were away.
  t.mock.timers.tick(6000);
  await act(async () => {
    fixture.syncStore({
      chats,
      tasks: [doneTask],
      board: [feedLive, feedExpired, feedSnoozed],
      live: { active: ["chat-unread"], requests: [waitReq, expiredWaitReq] },
    });
  });
  assert.ok(allText(tree).includes("While you were away"), "open group survives rerender");
  assert.equal(visibleLabels().some((l) => l.includes("Idle unread thread")), false, "newly busy chat drops out");
  assert.ok(visibleLabels().some((l) => l.includes("Busy thread")), "newly idle chat appears");
  assert.ok(visibleLabels().some((l) => l.includes("Waiting thread")), "chat whose request expired appears");
  assert.equal(visibleLabels().some((l) => l.includes("Live feed update")), false, "newly expired feed drops out");

  // Canceled swipe does not clear; committed swipe clears; Undo restores; host switch resets local group + undo.
  await act(async () => tree.findByProps({ accessibilityLabel: "Back" }).props.onPress());
  await act(async () => row("Chat cards")!.props.onPress());
  taps().find((n) => n.props.accessibilityLabel?.includes("Optional card thread"))!.props.onPress();
  assert.deepEqual(shell.calls.openChat.at(-1), { id: "chat-opt", params: { at: "4" } });
  const gesture = tree.findByType("GestureDetector" as never).props.gesture;
  await act(async () => gesture.onDeactivate({ translationX: -100, velocityX: 0, canceled: true }));
  assert.equal(shell.usePrefs.getState().inboxCleared.length, 0);
  await act(async () => gesture.onDeactivate({ translationX: -100, velocityX: 0, canceled: false }));
  assert.equal(row("Chat cards"), undefined);
  assert.ok(allText(tree).includes("Item cleared"));
  await act(async () => tree.findByProps({ title: "Undo" }).props.onPress());
  assert.equal(row("Chat cards")?.props.value, "1");

  await act(async () => row("Chat cards")!.props.onPress());
  await act(async () => tree.findByProps({ label: "Clear card: Optional card thread" }).props.onPress());
  await act(async () => {
    useApp.setState({ pairing: { serverId: "host-b" } as never });
  });
  assert.equal(allText(tree).includes("Item cleared"), false, "switching primary computer resets undo banner");

  assert.deepEqual(shell.calls.respond, []);
  assert.deepEqual(shell.calls.a2uiAction, []);
  assert.deepEqual(shell.calls.a2uiFunction, []);
  assert.deepEqual(shell.calls.a2uiPatch, []);
});

test("NeedsYou card shell renders production A2uiSurface with sanitized/masked titles, unified rerender, exact routes, and zero host requests", async (t) => {
  const previous = useApp.getState();
  t.after(async () => { await act(async () => useApp.setState(previous)); });
  const bot: Bot = { id: "bot-pip", name: "Pip", hostName: "Studio" } as Bot;
  useApp.setState({ unified: false, parts: { bots: [bot] } });

  const shell = createShellHarness();
  const bidiReq: AgentRequest = {
    id: "req-bidi",
    chatId: "chat-alpha",
    botId: "bot-pip",
    kind: "permission",
    title: "Run\u202e script",
  };
  const secureReq: AgentRequest = {
    id: "req-sec",
    chatId: "chat-beta",
    botId: "bot-pip",
    kind: "secure",
    title: "Production API token",
  };
  const fallbackNodeReq: AgentRequest = {
    id: "req-node-legacy",
    chatId: scopeId("host-b", "node-job-42"),
    botId: "bot-pip",
    kind: "permission",
    title: "Run remote command",
    sourceBotName: "Gordie",
    sourceHostName: "Mac Studio",
  };

  const screen = await mountTracked(t, el(shell.NeedsYouCard, { request: bidiReq, bot, todo: "Verify staging build" }));
  const tree = screen.root.root;
  const respondBtn = () => tree.findByProps({ title: "Respond" });

  // Production A2uiSurface renders BotAvatar, bidi-sanitized title, subtitle, and todo summary.
  assert.equal(tree.findByType("BotAvatar" as never).props.bot.name, "Pip");
  assert.ok(allText(tree).includes("Run\\u{202e} script"));
  assert.equal(allText(tree).some((s) => s.includes("\u202e")), false);
  assert.ok(allText(tree).includes("Pip needs you"));
  assert.ok(allText(tree).includes("Verify staging build"));
  respondBtn().props.onPress();
  assert.deepEqual(shell.calls.routerPush.at(-1), { pathname: "/chat/request", params: { id: "req-bidi", chatId: "chat-alpha" } });

  // Rerender in unified mode shows host name in caption.
  await act(async () => useApp.setState({ unified: true }));
  assert.ok(allText(tree).includes("Pip · Studio needs you"));

  // Rerender with secure request masks raw secret title in both A2uiSurface and Respond accessibilityLabel.
  await act(async () => screen.root.update(el(shell.NeedsYouCard, { request: secureReq, bot })));
  assert.ok(allText(tree).includes("Secure input"));
  assert.equal(allText(tree).includes("Production API token"), false);
  assert.equal(respondBtn().props.accessibilityLabel, "Respond: Secure input");
  respondBtn().props.onPress();
  assert.deepEqual(shell.calls.routerPush.at(-1), { pathname: "/chat/request", params: { id: "req-sec", chatId: "chat-beta" } });

  // Rerender with fallback scoped node-job-* chatId (even without nodeJob: true) routes to /node-approval.
  await act(async () => screen.root.update(el(shell.NeedsYouCard, { request: fallbackNodeReq, bot })));
  assert.ok(allText(tree).includes("Gordie on Mac Studio needs approval"));
  respondBtn().props.onPress();
  assert.deepEqual(shell.calls.routerPush.at(-1), {
    pathname: "/node-approval",
    params: { request: "req-node-legacy", chat: scopeId("host-b", "node-job-42") },
  });

  assert.deepEqual(shell.calls.respond, []);
  assert.deepEqual(shell.calls.a2uiAction, []);
  assert.deepEqual(shell.calls.a2uiFunction, []);
  assert.deepEqual(shell.calls.a2uiPatch, []);
  assert.deepEqual(shell.calls.openChat, []);
});
