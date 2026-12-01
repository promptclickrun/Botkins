// Mobile A2uiSurface renderer tests (React Compiler enabled via render-phone harness).
// Covers Basic Catalog rendering, data-model binding + user edits, action dispatch with sendDataModel,
// rich-cards-off plain-text + action-buttons fallback, unsafe URL blocking, and dispatched/dismissed states.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import type { A2uiSurface as A2uiSurfaceData } from "../src/link/types";
import { mount, phoneModule } from "./render-phone";

type Calls = {
  actions: unknown[][];
  functions: unknown[][];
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

let windowSize = { width: 390, height: 844 };

function loadSurface(
  calls: Calls,
  mockSpaces: Array<{ id: string; name?: string; builtin?: string; mine?: boolean; can?: string | null }> = [
    { id: "s_mf5nguxqz5", name: "Today", builtin: "today", mine: true, can: "own" },
    { id: "s_team", name: "Launch Ops", mine: false, can: "view" },
    { id: "s_secret", name: "Private Vault", mine: false, can: null },
  ],
) {
  const iconStubs = new Proxy(
    {},
    {
      get: (_t, prop) => String(prop),
    },
  );
  return phoneModule("../src/features/chat/A2uiSurface", {
    "lucide-react-native": iconStubs,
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
      WebView: "WebView",
    },
    "@/features/voice/native": {
      audioModule: () => ({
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
      Image: "Image",
      Modal: "Modal",
      ScrollView: "ScrollView",
      StyleSheet: { hairlineWidth: 1 },
      Switch: "Switch",
      TextInput: "TextInput",
      View: "View",
      useWindowDimensions: () => windowSize,
    },
    "@/state/hooks": {
      useBots: () => [
        { id: "bot-alfie", name: "Alfie", role: "Chief of Staff" },
        { id: "bot-gordie", name: "Gordie", role: "Household" },
      ],
      usePart: (key: string) => (key === "spaces" ? mockSpaces : undefined),
    },
    "@/state/link": {
      chatA2uiAction: (...args: unknown[]) => {
        calls.actions.push(args);
        return Promise.resolve({ ok: true, idempotent: false, actionId: "a1", route: "bot", surface: {} });
      },
      chatA2uiFunction: (...args: unknown[]) => {
        calls.functions.push(args);
        return Promise.resolve({ ok: true, idempotent: false, kind: "callAgentFunction", functionCallId: "f1" });
      },
    },
    "@/ui/LinkHold": {
      openLink: (url: string) => calls.openedLinks.push(url),
    },
    "@/ui": {
      Badge: "Badge",
      BotAvatar: "BotAvatar",
      Button: "Button",
      haptic: {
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
    },
    "./navigate": {
      openChat: (id: string) => calls.openedChats.push(id),
      openSpace: (spaceId: string, panelKey?: string) => calls.openedSpaces.push({ spaceId, panelKey }),
    },
  }) as {
    A2uiSurface: (props: {
      chatId: string;
      surface: A2uiSurfaceData;
      rich: boolean;
      spaces?: Array<{ id: string; name?: string; builtin?: string; mine?: boolean; can?: string | null }>;
      onOpenChat?: (chatId: string) => void;
      onOpenSpace?: (spaceId: string, panelKey?: string) => void;
    }) => ReturnType<typeof el>;
  };
}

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

  // Toggle CheckBox bound to /smoke
  const switches = tree.findAllByType("Switch" as never);
  assert.equal(switches.length, 1);
  assert.equal(switches[0].props.value, true);
  await act(async () => {
    switches[0].props.onValueChange(false);
  });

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

test("Mobile A2uiSurface rich-cards-off mode renders text summary plus interactive action buttons", async (t) => {
  const calls = makeCalls();
  const { A2uiSurface } = loadSurface(calls);

  const screen = await mount(el(A2uiSurface, { chatId: "chat-1", surface: makeSurface(), rich: false }));
  t.after(screen.unmount);

  const tree = screen.root.root;
  // No TextInput / Switch in plain fallback
  assert.equal(tree.findAllByType("TextInput" as never).length, 0);
  assert.equal(tree.findAllByType("Switch" as never).length, 0);
  // Action buttons remain clickable
  const buttons = tree.findAllByType("Button" as never);
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].props.title, "Deploy now");
  await act(async () => {
    await buttons[0].props.onPress();
  });
  assert.equal(calls.actions.length, 1);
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

  const badges = s2.root.root.findAllByType("Badge" as never);
  assert.equal(badges.length, 1);
  assert.equal(badges[0].props.label, "Dismissed");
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

  // Close button dismisses Modal
  const closeBtn = modals[0].findAllByType("Button" as never).find((b) => b.props.title === "Close");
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

