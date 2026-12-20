// Verifies the mobile Composer Send/Stop/Voice touch target:
// 1. Uses RNGH Touchable (native UIControl / Android button) so keyboard/layout moves never drop
//    the first press against a stale RN Pressability responder region.
// 2. Uses a stationary >=44x44 outer hit box with inner-only visual press scaling and unclipped
//    Glass background + ancestor hitSlop for off-center edge taps.
// 3. Keeps composer-model's right hitSlop at 0 so it never overlaps into Send.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, createRef } from "react";
import { mount, phoneModule } from "./render-phone";

type RenderedProps = Record<string, unknown>;

function loadComposer(overrides: { enterSends?: boolean; canVoice?: boolean; onHapticTap?: () => void } = {}) {
  const iconProxy = new Proxy({}, { get: (_, key) => String(key) });
  const hapticCalls = { tap: 0, select: 0 };

  const imports = {
    "@react-native-menu/menu": { MenuView: (p: { children?: unknown }) => el("MenuView", p, p.children as never) },
    "expo-router": { router: { push() {} } },
    "lucide-react-native": iconProxy,
    "react-native": {
      Alert: { alert() {} },
      Linking: { openURL() {} },
      ScrollView: "ScrollView",
      StyleSheet: { absoluteFill: { position: "absolute", left: 0, right: 0, top: 0, bottom: 0 } },
      Text: "Text",
      TextInput: "TextInput",
      View: "View",
    },
    "react-native-gesture-handler": {
      Touchable: (p: RenderedProps) => el("RNGHTouchable", p, p.children as never),
    },
    "react-native-reanimated": {
      __esModule: true,
      default: { View: "AnimatedView" },
      useAnimatedStyle: (fn: () => unknown) => fn(),
      useDerivedValue: (fn: () => unknown) => ({ value: fn() }),
      useReducedMotion: () => false,
      useSharedValue: (v: unknown) => ({ value: v }),
      withSpring: (v: unknown) => v,
      withTiming: (v: unknown) => v,
    },
    "react-native-svg": { __esModule: true, default: "Svg", Circle: "Circle" },
    "@/state/chatPrefs": {
      useChatPrefs: (sel: (p: { enterSends: boolean; composerStyle: string }) => unknown) =>
        sel({ enterSends: overrides.enterSends ?? false, composerStyle: "compressed" }),
    },
    "@/state/hooks": {
      useCan: () => true,
      useChat: () => undefined,
      usePart: () => undefined,
      useSettings: () => ({ teamwork: false }),
    },
    "./people": { chatMentionPeople: () => [], myPlace: () => "manages", myself: () => ({ kind: "owner" }) },
    "./split": { drafts: new Map(), keepDraft: () => {} },
    "@/state/link": { api: { "link.chat.typing": async () => {} }, attempt: async () => {} },
    "@/state/store": { showToast: () => {} },
    "@/link/pr-reference": { draftPulls: () => [] },
    "@/ui/LinkHold": { MessageLink: { _currentValue: () => {}, Provider: "Provider", Consumer: "Consumer", $$typeof: Symbol.for("react.context") } },
    "@/ui": {
      Chip: "Chip",
      Glass: "Glass",
      ProviderIcon: "ProviderIcon",
      T: "T",
      Tap: (p: RenderedProps) => el("Tap", p, p.children as never),
      haptic: {
        tap: () => {
          hapticCalls.tap++;
          overrides.onHapticTap?.();
        },
        select: () => {
          hapticCalls.select++;
        },
      },
      radius: { sm: 10, md: 14, lg: 20, xl: 28, pill: 999 },
      space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24, huge: 32 },
      useShape: () => ({pose: "flat"}),
      useTheme: () => ({
        colors: {
          ink: "#111",
          ink2: "#333",
          muted: "#666",
          faint: "#999",
          accent: "#a54",
          accentSoft: "#fee",
          accentText: "#a54",
          primary: "#111",
          onPrimary: "#fff",
          surface: "#fff",
          sunken: "#eee",
          line: "#ddd",
          lineStrong: "#ccc",
          danger: "#c00",
          dangerSoft: "#fee",
        },
        dark: false,
        type: { body: { fontSize: 16, lineHeight: 24 } },
      }),
    },
    "../voice/api": {
      endTalk: () => {},
      startChatVoice: () => {},
      useLiveVoiceReady: () => !!overrides.canVoice,
      useTalk: () => false,
      useTalkReady: () => !!overrides.canVoice,
    },
    "./compose": { boardKindLabel: () => "Feed", stripTrigger: (s: string) => s, teammates: () => [], toInput: (m: unknown) => m },
    "./native": { documentPickerModule: () => null, imagePickerModule: () => null, NEEDS_UPDATE: "" },
    "./Suggestions": {
      botOptions: () => [],
      findTrigger: () => null,
      MAX_MENTIONS: 6,
      mentionKey: (m: { kind: string; id?: string }) => m.kind + ":" + (m.id ?? ""),
      personOptions: () => [],
      pullOptions: () => [],
      recordOptions: () => [],
      slashOptions: () => [],
      SuggestionList: "SuggestionList",
      tokenOf: () => "",
      useCatalog: () => ({ commands: [], skills: [], tools: [], loading: false }),
      useMentionables: () => ({ files: [], pages: [], projects: [], loading: false }),
      usePullRequests: () => ({ pulls: [], loading: false }),
    },
    "./uploads": { MAX_BYTES: 1024, MAX_FILES: 4, sizeOf: () => "0 B", upload: async () => ({}) },
  };
  const editor = phoneModule("../src/features/chat/MessageEditor", {
    ...imports, expo: { requireOptionalNativeModule: () => true, requireNativeView: () => "MarkdownSurface" },
  });
  const ComposerMod = phoneModule("../src/features/chat/Composer", { ...imports, "./MessageEditor": editor });
  return { ComposerMod, hapticCalls };
}

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {};
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flattenStyle));
  return typeof style === "object" ? (style as Record<string, unknown>) : {};
}

test("Send button uses an unclipped >=44x44 native Touchable with zero model-button overlap", async (t) => {
  const { ComposerMod, hapticCalls } = loadComposer();
  const sent: string[] = [];
  const keyboardProgress = { value: 0 };

  const baseProps = {
    chatId: "chat-1",
    botId: "bot-1",
    group: false,
    bots: new Map(),
    value: "Hello Alfie",
    onChange: () => {},
    onSend: async () => {
      sent.push("Hello Alfie");
      return true;
    },
    onStop: () => {},
    working: false,
    placeholder: "Message Alfie",
    model: { provider: "openai", name: "GPT" },
    inputRef: createRef(),
    keyboardProgress,
  };

  const screen = await mount(el(ComposerMod.Composer, baseProps));
  t.after(screen.unmount);

  const sendNode = screen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "composer-send");
  assert.equal(sendNode.type, "RNGHTouchable", "Send button must use RNGH Touchable instead of RN Pressable");
  assert.equal(sendNode.props.disabled, false);
  assert.equal(sendNode.props.accessibilityRole, "button");
  assert.equal(sendNode.props.accessibilityLabel, "Send");
  assert.equal(sendNode.props.activeUnderlayOpacity, 0, "enlarged hit box must not flash a rectangular underlay");

  const hitStyle = flattenStyle(sendNode.props.style);
  assert.ok(Number(hitStyle.width) >= 44, `Send hit width must be >= 44pt, got ${String(hitStyle.width)}`);
  assert.ok(Number(hitStyle.height) >= 44, `Send hit height must be >= 44pt, got ${String(hitStyle.height)}`);
  assert.equal(hitStyle.transform, undefined, "outer touch target must stay stationary and never shrink on press");
  // Net flex footprint remains 36x36 so pill dimensions stay visually unchanged.
  assert.equal(
    Number(hitStyle.width) + Number(hitStyle.marginLeft ?? 0) + Number(hitStyle.marginRight ?? 0),
    ComposerMod.SEND_VISUAL_SIZE,
    "outer hit box overhangs without changing visual pill width",
  );
  assert.equal(
    Number(hitStyle.height) + 2 * Number(hitStyle.marginVertical ?? 0),
    ComposerMod.SEND_VISUAL_SIZE,
    "outer hit box overhangs without changing visual pill height",
  );

  // Inner visual circle handles the animated scale and ignores pointer events.
  const innerCircle = sendNode.find((n) => n.type === ("AnimatedView" as never));
  assert.equal(innerCircle.props.pointerEvents, "none");
  const circleStyle = flattenStyle(innerCircle.props.style);
  assert.equal(circleStyle.width, ComposerMod.SEND_VISUAL_SIZE);
  assert.equal(circleStyle.height, ComposerMod.SEND_VISUAL_SIZE);

  // Model button beside Send must not extend its hitSlop right into Send.
  const modelNode = screen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "composer-model");
  assert.equal((modelNode.props.hitSlop as { right: number }).right, 0);

  // Glass must be a background layer inside a pointerEvents="none" wrapper so it never clips Send hits.
  const surface = screen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "composer-surface");
  assert.deepEqual(surface.props.hitSlop, ComposerMod.COMPOSER_EDGE_SLOP);
  const glass = surface.find((n) => n.type === ("Glass" as never));
  assert.equal(glass.children.length, 0, "Glass must not wrap interactive composer children");
  assert.equal(glass.parent?.props.pointerEvents, "none");

  // Simulate keyboard opening (progress 0 -> 1) and verify the very first press fires onSend + haptic.
  keyboardProgress.value = 1;
  await act(async () => {
    (sendNode.props.onPress as () => void)();
    (sendNode.props.onPress as () => void)();
  });
  assert.deepEqual(sent, ["Hello Alfie"]);
  assert.equal(hapticCalls.tap, 2);
});

test("SendButton disables on empty draft and handles Stop and Voice states", async (t) => {
  const { ComposerMod } = loadComposer({ canVoice: true });
  let stopped = 0;

  // Empty + voice ready -> renders composer-voice on the same native Touchable.
  const voiceScreen = await mount(
    el(ComposerMod.Composer, {
      chatId: "chat-1",
      botId: "bot-1",
      group: false,
      bots: new Map(),
      value: "",
      onChange: () => {},
      onSend: async () => true,
      onStop: () => { stopped++; },
      working: false,
      placeholder: "Message Alfie",
      model: { name: "GPT" },
      inputRef: createRef(),
      keyboardProgress: { value: 1 },
    }),
  );
  t.after(voiceScreen.unmount);

  const voiceNode = voiceScreen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "composer-voice");
  assert.equal(voiceNode.type, "RNGHTouchable");
  assert.equal(voiceNode.props.disabled, false);

  // Working + empty -> Stop button fires onStop on first press.
  const stopScreen = await mount(
    el(ComposerMod.Composer, {
      chatId: "chat-1",
      botId: "bot-1",
      group: false,
      bots: new Map(),
      value: "",
      onChange: () => {},
      onSend: async () => true,
      onStop: () => { stopped++; },
      working: true,
      placeholder: "Message Alfie",
      model: { name: "GPT" },
      inputRef: createRef(),
      keyboardProgress: { value: 1 },
    }),
  );
  t.after(stopScreen.unmount);

  const stopNode = stopScreen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "composer-send");
  assert.equal(stopNode.props.accessibilityLabel, "Stop");
  assert.equal(stopNode.props.disabled, false);
  await act(async () => {
    (stopNode.props.onPress as () => void)();
  });
  assert.equal(stopped, 1);

  // Group chat (no voice) + empty -> disabled Send with accessible disabled state.
  const disabledScreen = await mount(
    el(ComposerMod.Composer, {
      chatId: "chat-2",
      group: true,
      bots: new Map(),
      value: "   ",
      onChange: () => {},
      onSend: async () => true,
      onStop: () => {},
      working: false,
      placeholder: "Message group",
      model: { name: "GPT" },
      inputRef: createRef(),
      keyboardProgress: { value: 1 },
    }),
  );
  t.after(disabledScreen.unmount);

  const disabledNode = disabledScreen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "composer-send");
  assert.equal(disabledNode.props.disabled, true);
  assert.deepEqual(disabledNode.props.accessibilityState, { disabled: true });
});

test("typing, native selection, source, undo and send all operate on the same draft", async (t) => {
  const { ComposerMod } = loadComposer({ enterSends: true });
  const sent: string[] = [];
  const props = {
    chatId: "markdown",
    botId: "bot",
    group: false,
    bots: new Map(),
    working: false,
    onSend: async (_: unknown, _mentions: unknown, source: string) => {
      sent.push(source);
      return true;
    },
    onStop: () => {},
    placeholder: "Message",
    model: { name: "Mock" },
    inputRef: createRef(),
    keyboardProgress: { value: 1 },
  };
  const { useState } = await import("react");
  function Editor() {
    const [value, onChange] = useState("");
    return el(ComposerMod.Composer, { ...props, value, onChange });
  }
  const screen = await mount(el(Editor));
  t.after(screen.unmount);
  const root = screen.root.root;
  const field = () => root.findByProps({ testID: "composer-input" }).props;
  const surface = () => root.findByType("MarkdownSurface" as never).props;
  const command = (action: string) => act(async () => surface().onFormat({ nativeEvent: { action, start: 2, end: 6 } }));
  const source = "**plan**";
  for (let i = 1; i <= source.length; i++) {
    await act(async () => field().onChangeText(source.slice(0, i)));
    assert.equal(field().value, undefined);
    assert.equal(surface().decoration.source, source.slice(0, i));
    assert.equal(surface().decoration.runs.length, i === source.length ? 3 : 0);
  }
  await command("source");
  assert.deepEqual(surface().decoration.runs, []);
  await command("source");
  await command("bold");
  assert.equal(surface().decoration.source, "plan");
  await command("undo");
  assert.equal(surface().decoration.source, source);
  await act(async () => field().onSubmitEditing({ nativeEvent: { text: source + " newer" } }));
  assert.deepEqual(sent, []);
  await act(async () => {
    field().onSubmitEditing({ nativeEvent: { text: source } });
    root.find((n) => typeof n.type === "string" && n.props.testID === "composer-send").props.onPress();
  });
  assert.deepEqual(sent, [source]);
});
