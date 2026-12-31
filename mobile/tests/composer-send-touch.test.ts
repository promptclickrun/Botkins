// Verifies the mobile Composer Send/Stop/Voice touch target:
// 1. Uses RNGH Touchable (native UIControl / Android button) so keyboard/layout moves never drop
//    the first press against a stale RN Pressability responder region.
// 2. Uses a stationary >=44x44 outer hit box with inner-only visual press scaling and unclipped
//    Glass background + ancestor hitSlop for off-center edge taps.
// 3. Has no model control of its own: the chat's header has it.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { LinkClient } from "../src/link/client";
import { b64u, newKeyPair } from "../src/link/crypto";
import { test, type TestContext } from "node:test";
import { act, createContext, createElement as el, createRef, Profiler, useState, useSyncExternalStore } from "react";
import { PendingSends } from "../link-host/pending-sends";
import * as compose from "../src/features/chat/compose";
import { composerOutsideTap } from "../src/features/chat/composerOutsideTap";
import * as rail from "../src/features/chat/rail";
import { mount, phoneModule } from "./render-phone";

const touch = (timestamp: number, pageY = 80, fingers = 1) => ({
  nativeEvent: { timestamp, pageX: 40, pageY, touches: Array.from({ length: fingers }) },
});

test("the first outside tap blurs only the composer focused at touch down", () => {
  let blurs = 0;
  const input = { current: { isFocused: () => true, blur: () => { blurs++; } } };
  const { chat } = composerOutsideTap(input);
  chat.onTouchStartCapture(touch(0));
  chat.onTouchEndCapture(touch(90, 83, 0));
  assert.equal(blurs, 1);
  chat.onTouchStartCapture(touch(100));
  input.current = { ...input.current };
  chat.onTouchEndCapture(touch(160, 80, 0));
  assert.equal(blurs, 1);
});

test("composer controls, cancelled touches, drags, holds and multi-touch leave focus alone", () => {
  const { chat, cancel } = composerOutsideTap({ current: { isFocused: () => true, blur: () => assert.fail("unexpected blur") } });
  for (const interrupt of [cancel, chat.onTouchCancelCapture, () => chat.onTouchMoveCapture(touch(30, 120)), () => chat.onTouchStartCapture(touch(30, 80, 2))]) {
    chat.onTouchStartCapture(touch(0));
    interrupt();
    chat.onTouchEndCapture(touch(90, 80, 0));
  }
  chat.onTouchStartCapture(touch(0));
  chat.onTouchEndCapture(touch(500, 80, 0));
});

type RenderedProps = Record<string, unknown>;
const iconProxy = new Proxy({}, { get: (_, key) => String(key) });
// Reanimated's chainable layout animation builder, as a stand-in.
const fadeIn: Record<string, unknown> = new Proxy({}, { get: () => () => fadeIn });

function loadComposer(overrides: {
  deny?: string[];
  enterSends?: boolean;
  canVoice?: boolean;
  talking?: boolean;
  useDictation?: typeof import("../src/features/voice/dictation").useDictation;
  onHapticTap?: () => void;
  onCompact?: () => void;
  platform?: "ios" | "android";
  wide?: boolean;
  body?: { ink: string; fontSize: number };
  drafts?: Map<string, unknown>;
  kept?: Record<string, unknown>;
  suggestions?: Record<string, unknown>;
  picker?: object;
  uploads?: object;
  upload?: (uri: string, name: string) => Promise<{ path: string }>;
} = {}) {
  const hapticCalls = { tap: 0, select: 0 };

  const split = phoneModule("../src/features/chat/split", { "@/state/link": {}, "./navigate": {}, ...(overrides.kept && { "@/state/keptChats": overrides.kept }) });
  for (const [id, draft] of overrides.drafts ?? []) split.drafts.set(id, draft);
  const imports = {
    "./GifMedia": { LocalGif: "LocalGif", MediaInView: createContext(true) },
    "./SketchSheet": { SketchSheet: "SketchSheet" },
    "@react-native-menu/menu": { MenuView: (p: { children?: unknown }) => el("MenuView", p, p.children as never) },
    "expo-router": { router: { push() {} } },
    "lucide-react-native": iconProxy,
    "react-native": {
      Alert: { alert() {} },
      AppState: { currentState: "active" },
      Image: "Image",
      Linking: { openURL() {} },
      Platform: { OS: overrides.platform ?? "ios", isPad: false },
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
      FadeIn: fadeIn,
      ReduceMotion: { System: "system" },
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
      useCan: (scope: string, action: string) => !overrides.deny?.includes(scope + "." + action),
      useChat: (id: string) => ({ id }),
      usePart: (name: string) => name === "meta" ? { capabilities: ["uploads-v1"] } : undefined,
      useSettings: () => ({ teamwork: false }),
    },
    "@/features/models/ModelPickerHost": { usePickerHost: () => ({ live: true, access: { member: false, manage: true } }) },
    "./people": { chatMentionPeople: () => [], myPlace: () => "manages", myself: () => ({ kind: "owner" }) },
    "./split": split,
    "./continuity": phoneModule("../src/features/chat/continuity", { "@/state/store": { onComputerChange() {} }, "./split": split }),
    ...(overrides.onCompact && { "./compactionStore": { useCompactionPill: () => undefined, triggerCompaction: overrides.onCompact } }),
    "@/state/link": { api: { "link.chat.typing": async () => {} }, attempt: async () => {} },
    "@/state/store": { showToast: () => {} },
    "@/link/pr-reference": { draftPulls: () => [] },
    "@/ui/LinkHold": { MessageLink: { _currentValue: () => {}, Provider: "Provider", Consumer: "Consumer", $$typeof: Symbol.for("react.context") } },
    "@/ui/theme": { useSendColors: () => ({ send: "#7a1f45", onSend: "#ffffff" }) },
    "@/ui": {
      brand: { cream: "#FFF8EA" },
      Chip: "Chip",
      Glass: "Glass",
      HoldMenu: (p: Record<string, unknown>) => el("HoldMenu", p, p.children as never),
      tint: (hex: string) => hex,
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
      useShape: () => ({ pose: "flat", wide: overrides.wide }),
      useTheme: () => ({
        colors: {
          ink: overrides.body?.ink ?? "#111",
          canvas: "#fafafa",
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
        type: { body: { fontSize: overrides.body?.fontSize ?? 16, lineHeight: 24 } },
      }),
    },
    "../voice/api": {
      useDictation: overrides.useDictation ?? (() => ({})),
      useLiveVoiceReady: () => !!overrides.canVoice,
      useTalk: () => !!overrides.talking,
      useTalkReady: () => !!overrides.canVoice,
    },
    "./compose": compose,
    "./rail": rail,
    "./native": { documentPickerModule: () => null, imagePickerModule: () => overrides.picker ?? null, NEEDS_UPDATE: "" },
    // The paste package (expo-paste-input) and the clipboard need native code: stand-ins that pass the field through.
    "./pasteInput": { PasteWrap: (p: { children?: unknown }) => p.children },
    "./Suggestions": {
      botOptions: () => [],
      findTrigger: compose.findTrigger,
      MAX_MENTIONS: 6,
      mentionKey: (m: { kind: string; id?: string }) => m.kind + ":" + (m.id ?? ""),
      personOptions: () => [],
      pullOptions: () => [],
      recordOptions: () => [],
      slashOptions: () => [],
      SuggestionList: "SuggestionList",
      useCatalog: () => ({ commands: [], skills: [], tools: [], loading: false }),
      useMentionables: () => ({ files: [], pages: [], projects: [], loading: false }),
      usePullRequests: () => ({ pulls: [], loading: false }),
      ...overrides.suggestions,
    },
    "./uploads": overrides.uploads ?? { MAX_BYTES: 1024, MAX_FILES: 4, sizeOf: () => 100, upload: overrides.upload ?? (async (_: string, name: string) => ({ path: `/uploads/${name}` })) },
  };
  const editor = phoneModule("../src/features/chat/MessageEditor", {
    ...imports, expo: { requireOptionalNativeModule: () => true, requireNativeView: () => "MarkdownSurface" },
  }, overrides.platform);
  const ComposerMod = phoneModule("../src/features/chat/Composer", { ...imports, "./MessageEditor": editor }, overrides.platform);

  return { ComposerMod, hapticCalls, drafts: split.drafts, split };
}

test("the attach menu holds only Camera, Photos, Files and Draw, with visible icons and Camera on top", async t => {
  for (const platform of ["ios", "android"]) {
    const { ComposerMod } = loadComposer({ platform });
    const tree = await mount(el(ComposerMod.Composer, { chatId: "attach", botId: "pip", dictationHost: "mac", bots: new Map(), model: { name: "Model" },
      value: "draft", onChange() {}, inputRef: createRef(), onSend: t.mock.fn(), keyboardProgress: { value: 0 } }));
    t.after(tree.unmount);
    const { actions } = tree.root.root.findByType("MenuView" as never).props;
    assert.ok(actions.every((a: { imageColor?: string }) => a.imageColor), "an unset color draws a clear icon");
    const rows = actions.map((a: { title: string; image: string }) => [a.title, a.image]);
    // iOS lists a menu that opens upward from the bottom.
    assert.deepEqual(platform === "ios" ? rows.reverse() : rows,
      [["Camera", "camera"], ["Photos", "photo"], ["Files", "paperclip"], ["Draw", "pencil.tip"]]);
  }
});

test("Photo library sends a photo, video and animated GIF together and restores the files if send fails", async t => {
  const assets = [
    { uri: "file:///IMG_031.HEIC", type: "image", mimeType: "image/heic" },
    { uri: "content://media/2", fileName: "Clip", type: "video", mimeType: "video/quicktime", fileSize: 4 * 1024 ** 3 },
    { uri: "file:///cache/3.gif?original=1", fileName: "Wave.jpg", type: "image", mimeType: "image/gif" },
  ];
  const picker = {
    UIImagePickerPreferredAssetRepresentationMode: { Current: "current" }, VideoExportPreset: { Passthrough: 0 },
    launchImageLibraryAsync: t.mock.fn(async (_options: object) => ({ canceled: false, assets })),
  };
  const upload = t.mock.fn(async (_uri: string, name: string) => ({ path: `/uploads/${name}` }));
  const { ComposerMod, drafts } = loadComposer({ picker, upload });
  const sends: unknown[] = [];
  const props = { chatId: "gif", bots: new Map(), model: { name: "Model" }, value: "", onChange() {}, inputRef: createRef(),
    onSend: async (options: unknown) => { sends.push(options); return false; }, keyboardProgress: { value: 0 } };
  const screen = await mount(el(ComposerMod.Composer, props));
  t.after(screen.unmount);
  const menu = () => screen.root.root.findByType("MenuView" as never).props;
  const open = (event: string) => act(async () => menu().onPressAction({ nativeEvent: { event } }));
  await open("library");
  assert.deepEqual(picker.launchImageLibraryAsync.mock.calls[0].arguments[0], {
    mediaTypes: ["images", "videos"], allowsMultipleSelection: true, selectionLimit: 4,
    quality: 1, allowsEditing: false, preferredAssetRepresentationMode: "current", videoExportPreset: 0,
  });
  const names = ["IMG_031.HEIC", "Clip.mov", "Wave.gif"];
  assert.deepEqual(upload.mock.calls.map(call => call.arguments.slice(0, 2)), assets.map((asset, index) => [asset.uri, names[index]]));
  assert.deepEqual(drafts.get("gif").files.map((file: {kind: string}) => file.kind), ["image", "video", "image"]);
  await act(async () => screen.root.update(el(ComposerMod.Composer, { ...props, key: "restored" })));
  assert.equal(screen.root.root.findByType("LocalGif" as never).props.uri, assets[2].uri);
  assert.deepEqual(sends, []);
  await act(async () => screen.root.root.find(n => typeof n.type === "string" && n.props.testID === "composer-send").props.onPress());
  assert.deepEqual(sends, [{ attachments: names.map(name => ({ name, path: `/uploads/${name}` })) }]);
  assert.equal(drafts.get("gif").files.length, 3);
  await open("sketch");
  await act(async () => screen.root.root.findByType("SketchSheet" as never).props.onAdd("file:///Sketch.png"));
  const actions = menu().actions as { id: string; attributes?: { disabled: boolean } }[];
  assert.ok(actions.every(action => action.attributes?.disabled));
  assert.equal(drafts.get("gif").files.length, 4);
});

test("a draft kept on the phone that arrives late adds its files to the box on screen", async (t) => {
  const file = (key: string) => ({ key, name: key + ".gif", uri: `file:///${key}.gif`, status: "done", kind: "image", path: "/uploads/" + key });
  let known = false, arrive = () => {};
  const { ComposerMod, drafts, split } = loadComposer({ drafts: new Map([["late", { files: [file("new")] }]]), kept: {
    readKept: () => known ? { draft: { files: [file("saved")] } } : "unknown", saveKept() {}, resetKept() {}, whenPersonKnown: (_: string, run: () => void) => { arrive = run; },
  } });
  split.loadKept("late");
  const screen = await mount(el(ComposerMod.Composer, { chatId: "late", bots: new Map(), model: { name: "Model" }, value: "", onChange() {}, inputRef: createRef(), onSend: async () => true, keyboardProgress: { value: 0 } }));
  t.after(screen.unmount);
  const shown = () => screen.root.root.findAllByType("LocalGif" as never).map((node) => node.props.uri);
  assert.deepEqual(shown(), ["file:///new.gif"]);
  await act(async () => { known = true; arrive(); });
  assert.deepEqual(shown(), ["file:///saved.gif", "file:///new.gif"]);
  assert.deepEqual(drafts.get("late").files.map((one: { key: string }) => one.key), ["saved", "new"]);
});

test("text-only group chats cannot open the photo library or sketch picker", async t => {
  const { ComposerMod } = loadComposer();
  const screen = await mount(el(ComposerMod.Composer, { group: true, chatId: "team", bots: new Map(), model: { name: "Model" }, value: "", inputRef: createRef(), keyboardProgress: { value: 0 } }));
  t.after(screen.unmount);
  assert.equal(screen.root.root.findAllByType("MenuView" as never).length, 0);
});

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {};
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flattenStyle));
  return typeof style === "object" ? (style as Record<string, unknown>) : {};
}

function mockFrames(t: TestContext) {
  const frames = new Map<number, () => void>();
  const original = { requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame };
  t.after(() => { Object.assign(globalThis, original); });
  let id = 0;
  Object.assign(globalThis, {
    requestAnimationFrame(fn: () => void) { frames.set(++id, fn); return id; },
    cancelAnimationFrame(key: number) { frames.delete(key); },
  });
  return () => {
    for (const [key, fn] of [...frames]) if (frames.delete(key)) fn();
  };
}

test("picking an external agent inserts a leading Inbox address, never a record attachment", async t => {
  const { botOptions } = phoneModule("../src/features/chat/Suggestions", {
    "lucide-react-native": iconProxy, "react-native": { StyleSheet: {} }, "react-native-gesture-handler": {},
    "./compose": compose, "@/state/link": { api: {} }, "@/ui": {},
  });
  const { ComposerMod } = loadComposer({ suggestions: {
    botOptions, useMentionables: () => ({ data: { externalNames: ["Gus", "Pat"] } }),
  } });
  const inputRef = createRef();
  let current = "";
  function Draft() {
    const [value, onChange] = useState("");
    current = value;
    return el(ComposerMod.Composer, { chatId: "test", botId: "pip", bots: new Map(), model: { name: "Model", provider: "copilot" }, value, onChange, inputRef, onSend: async () => true, keyboardProgress: { value: 1 } });
  }
  const screen = await mount(el(Draft));
  t.after(screen.unmount);
  const input = () => screen.root.root.findByProps({ testID: "composer-input" });
  await act(async () => input().props.onFocus());
  await act(async () => input().props.onChangeText("@gu"));
  const menu = screen.root.root.findByType("SuggestionList" as never).props;
  assert.equal(menu.options.length, 1);
  await act(async () => menu.onPick(menu.options[0]));
  assert.equal(current, "@Gus ");
});

test("typed /goal opens the sheet, including before destructive actions, without consuming objectives", () => {
  for (const text of ["/goal", " /GOAL  Stop ", "/goal clear"]) assert.equal(compose.goalIntent(text), "manage");
  assert.equal(compose.goalIntent("/goal pause"), "pause");
  assert.equal(compose.goalIntent("/goal resume"), "resume");
  assert.equal(compose.goalIntent("/goal stop the layout jump\nLeave the buttons visible."), "start");
  assert.equal(compose.goalIntent("/goals"), null);
});

test("picking /goal opens the sheet once and preserves an inline objective for Send", async t => {
  const goal = { name: "/goal", command: "goal", kind: "Command", source: "Botkins" };
  const { slashOptions } = phoneModule("../src/features/chat/Suggestions", {
    "lucide-react-native": iconProxy, "react-native": { StyleSheet: {} }, "react-native-gesture-handler": {},
    "./compose": compose, "@/state/link": { api: {} }, "@/ui": {},
  });
  const { ComposerMod } = loadComposer({ suggestions: { useCatalog: () => ({ items: [goal] }), slashOptions } });
  const { createStore } = await import("zustand");
  const draft = createStore<string>(() => "");
  const onGoal = t.mock.fn();
  const onSend = t.mock.fn(async (_text: string) => true);
  const screen = await mount(el(ComposerMod.ComposerWithDraft, {
    draft, chatId: "goal", botId: "test", bots: new Map(), inputRef: createRef(),
    model: { name: "Model" }, keyboardProgress: { value: 1 }, onGoal, onSend,
  }));
  t.after(screen.unmount);
  const input = () => screen.root.root.findByProps({ testID: "composer-input" });
  await act(async () => input().props.onFocus());
  await act(async () => input().props.onChangeText("/go"));
  const menu = screen.root.root.findByType("SuggestionList" as never).props;
  await act(async () => menu.onPick(menu.options.find((item: { slashCommand?: string }) => item.slashCommand === "goal")));
  assert.equal(draft.getState(), "");
  assert.equal(onGoal.mock.callCount(), 1);
  assert.equal(onSend.mock.callCount(), 0);
  await act(async () => input().props.onChangeText("/goal Keep my place in chat"));
  await act(async () => screen.root.root.findByProps({ testID: "composer-send" }).props.onPress());
  assert.equal(onGoal.mock.callCount(), 1);
  assert.equal(onSend.mock.calls[0].arguments[0], "/goal Keep my place in chat");
});

test("typed and picked skills share one native run, offer options and delete in one edit", async t => {
  const alarm = { name: "alarm", command: "alarm", kind: "Skill", options: [{ name: "at", hint: "<time>", description: "Schedule" }] };
  const { ComposerMod } = loadComposer({ suggestions: {
    useCatalog: () => ({ items: [alarm] }),
    slashOptions: () => [{ capability: alarm, slashCommand: alarm.command }],
    optionRows: (parent: string, options: typeof alarm.options) => options.map(option => ({ option, slashCommand: parent + " " + option.name })),
  } });
  const inputRef = createRef();
  let current = "";
  function Draft() {
    const [value, onChange] = useState("");
    current = value;
    return el(ComposerMod.Composer, { chatId: "test", botId: "pip", bots: new Map(), model: { name: "Model", provider: "copilot" }, value, onChange, inputRef, onSend: async () => true, keyboardProgress: { value: 1 } });
  }
  const screen = await mount(el(Draft));
  t.after(screen.unmount);
  const input = () => screen.root.root.findByProps({ testID: "composer-input" });
  const menu = () => screen.root.root.findByType("SuggestionList" as never).props;
  const type = (text: string) => act(async () => input().props.onChangeText(text));
  const choose = () => act(async () => menu().onPick(menu().options[0]));
  await act(async () => input().props.onFocus());
  for (const pick of [false, true]) {
    await type(pick ? "/al" : "/alarm");
    if (pick) await choose();
    assert.equal(menu().options[0].option.hint, "<time>");
    assert.equal(input().children[0].children[0].children[0], "/");
    assert.equal(input().children[0].children[1], "alarm");
    await choose();
    assert.equal(current, "/alarm at ");
    assert.equal(menu().argument, "<time>");
    assert.deepEqual(menu().options, []);
    await type("/alarm at");
    assert.equal(current, "");
    assert.equal(input().children.length, 0);
  }
});

test("clearing a skill or script resets the iOS typing color before the next plain edit", async t => {
  const frame = mockFrames(t);
  const skill = { name: "review", command: "/review", kind: "Skill", source: "Botkins" };
  const script = { name: "report", command: "/report", kind: "Command", source: "Script" };
  const { ComposerMod } = loadComposer({ suggestions: {
    useCatalog: () => ({ items: [skill, script] }),
    slashOptions: () => [{ capability: skill, slashCommand: skill.name }],
    optionRows: () => [],
  } });
  const { createStore } = await import("zustand");
  const draft = createStore<string>(() => "");
  const sent: { text: string; tags?: string[] }[] = [];
  const screen = await mount(el(ComposerMod.ComposerWithDraft, {
    draft, chatId: "tint", botId: "test", bots: new Map(), inputRef: createRef(),
    model: { name: "Model" }, keyboardProgress: { value: 1 },
    onSend: async (text: string, options: { promptTags?: string[] }) => {
      sent.push({ text, tags: options.promptTags });
      draft.setState("");
      return true;
    },
  }), { createNodeMock: node => node.type === "TextInput" ? { clear() {}, focus() {}, setSelection() {} } : null });
  t.after(screen.unmount);
  const field = () => screen.root.root.findByProps({ testID: "composer-input" });
  const input = field();
  const ink = () => flattenStyle(field().props.style).color;
  const body = "#111"; // The theme's normal text color in loadComposer.
  assert.equal(ink(), body);
  const type = (text: string) => act(async () => field().props.onChangeText(text));
  const send = () => act(async () => screen.root.root.findByProps({ testID: "composer-send" }).props.onPress());
  await act(async () => field().props.onFocus());
  for (const command of [skill, script]) {
    if (command === skill) {
      await type("/re");
      const menu = screen.root.root.findByType("SuggestionList" as never).props;
      await act(async () => menu.onPick(menu.options[0]));
    } else {
      await type(command.command);
    }
    const tag = field().children[0];
    assert.equal(flattenStyle(tag.props.style).color, "#a54");
    // iOS keeps the last run's typing attributes on clear. RCTUITextView only
    // installs the defaults again when the field's own attributes change.
    const beforeClear = ink();
    await send();
    assert.deepEqual(sent.at(-1)?.tags, [command.command]);
    assert.equal(field(), input, "do not remount the keyboard");
    assert.equal(field().children.length, 0);
    assert.equal(ink(), beforeClear, "remove the attributed text before changing the default");
    await act(async () => frame());
    assert.notEqual(ink(), beforeClear, "reset the native default even though the field is empty");
    assert.equal(ink(), body);
    await type("H");
    assert.deepEqual(field().children, ["H"], "also cover an edit already in flight when the frame ran");
    await type("Hello again");
    assert.equal(field().props.value, undefined);
    assert.deepEqual(field().children, ["Hello again"], "a rejected first commit cannot leave a stale prefix");
    await send();
    assert.deepEqual(sent.at(-1), { text: "Hello again", tags: undefined });
  }
  await type("/report this week");
  const [command, words] = field().children;
  assert.equal(flattenStyle(command.props.style).color, "#a54");
  assert.equal(flattenStyle(words.props.style).color, body, "arguments stay plain in a tagged draft");
  await type("");
  await act(async () => frame());
  assert.equal(ink(), body, "deleting the draft also resets the color");
});

test("iOS starts the next draft in body ink after a slash command leaves the field", async t => {
  const frame = mockFrames(t);
  const { slashOptions, optionRows } = phoneModule("../src/features/chat/Suggestions", {
    "lucide-react-native": iconProxy, "react-native": { StyleSheet: {} }, "react-native-gesture-handler": {},
    "./compose": compose, "@/state/link": { api: {} }, "@/ui": {},
  });
  // The host lists /clear as an alias of /new. The local picker handles model and compact itself.
  const items = ["new", "compact", "model", "reload-tools", "goal", "help"].map(command => ({
    name: command, command, aliases: command === "new" ? ["clear"] : [], kind: "Command", source: "Botkins",
  }));
  const onCompact = t.mock.fn();
  const body = { ink: "#111", fontSize: 16 };
  const { ComposerMod } = loadComposer({ onCompact, body, suggestions: { useCatalog: () => ({ items }), slashOptions, optionRows } });
  const { createStore } = await import("zustand");
  for (const [command, exit] of [
    ["/help", "send"], ["/clear", "deferred reset"], ["/new", "deferred reset"], ["/reload-tools", "send"],
    ["/compact", "send"], ["/compact", "pick"], ["/model", "pick"], ["/goal", "pick"], ["/model", "keep suffix"],
    ["/clear", "cancel by backspace"], ["/model", "cancel by selection"],
    ["/clear", "failed reset"], ["/clear", "edit during reset"],
  ] as const) await t.test(`${command}: ${exit}`, async t => {
    body.ink = "#111";
    body.fontSize = 16;
    const draft = createStore<string>(() => "");
    const ref = createRef<{ clear(): void; focus(): void; setSelection(): void }>();
    const reset = Promise.withResolvers<string | undefined>();
    const sent: { text: string; tags?: string[] }[] = [];
    const onModel = t.mock.fn(), onGoal = t.mock.fn();
    onCompact.mock.resetCalls();
    const clearDraft = () => { ref.current?.clear(); draft.setState(""); };
    const props = {
      draft, chatId: "tint", botId: "bot", bots: new Map(), inputRef: ref, onModel, onGoal,
      model: { name: "Model" }, keyboardProgress: { value: 1 },
      onSend: async (text: string, options: { promptTags?: string[] }) => {
        sent.push({ text, tags: options.promptTags });
        if (text === command && exit.endsWith("reset")) return reset.promise.then(compose.finishDraftCommand(draft, text, clearDraft));
        clearDraft();
        return true;
      },
    };
    const clear = t.mock.fn(), setSelection = t.mock.fn();
    const screen = await mount(el(ComposerMod.ComposerWithDraft, props), {
      createNodeMock: node => node.type === "TextInput" ? { clear, focus() {}, setSelection } : null,
    });
    t.after(screen.unmount);
    const field = () => screen.root.root.findByProps({ testID: "composer-input" });
    const input = field();
    const type = (text: string) => act(async () => field().props.onChangeText(text));
    const send = () => act(async () => screen.root.root.findByProps({ testID: "composer-send" }).props.onPress());
    await act(async () => input.props.onFocus());
    await type(exit === "keep suffix" ? command + " keep this" : command);
    assert.equal(flattenStyle(field().children[0].props.style).color, "#a54");
    if (exit === "pick" || exit === "keep suffix") {
      if (exit === "keep suffix") await act(async () => field().props.onSelectionChange({ nativeEvent: { selection: { start: command.length, end: command.length } } }));
      const menu = screen.root.root.findByType("SuggestionList" as never).props;
      await act(async () => menu.onPick(menu.options[0]));
      assert.equal(onModel.mock.callCount(), Number(command === "/model"));
      assert.equal(onCompact.mock.callCount(), Number(command === "/compact"));
      assert.equal(onGoal.mock.callCount(), Number(command === "/goal"));
      if (exit === "keep suffix") {
        await act(async () => frame());
        assert.deepEqual(field().children, ["keep this"]);
        assert.equal(flattenStyle(field().props.style).color, body.ink);
        assert.deepEqual(setSelection.mock.calls.at(-1)?.arguments, [0, 0]);
        assert.deepEqual(sent, []);
        return;
      }
    } else if (exit === "cancel by backspace" || exit === "cancel by selection") {
      if (exit === "cancel by selection") await act(async () => field().props.onSelectionChange({ nativeEvent: { selection: { start: 0, end: command.length } } }));
      const deleted = exit === "cancel by backspace" ? command.slice(0, -1) : "";
      await type(deleted);
      assert.equal(draft.getState(), "");
      await type(command);
      assert.equal(draft.getState(), command, "a keyboard undo is not a blur echo");
      await type(deleted);
    } else {
      await send();
      assert.deepEqual(sent, [{ text: command, tags: [command] }]);
      if (exit.endsWith("reset")) {
        assert.equal(draft.getState(), command, "the main chat waits for the host reset");
        if (exit === "edit during reset") await type("New draft");
        await act(async () => reset.resolve(exit === "failed reset" ? undefined : "new-fork"));
        if (exit !== "deferred reset") {
          assert.equal(clear.mock.callCount(), 0);
          assert.equal(draft.getState(), exit === "failed reset" ? command : "New draft");
          assert.equal(flattenStyle(field().props.style).color, exit === "failed reset" ? "#a54" : body.ink);
          return;
        }
      }
    }
    if (exit === "pick" || exit.startsWith("cancel")) assert.deepEqual(sent, []);
    if (exit === "deferred reset" || exit === "pick") {
      await type(command); // A blur echoes the old text before the native clear commits.
      assert.equal(draft.getState(), "", "the echo must not reinstate the command");
      const before = clear.mock.callCount();
      await act(async () => frame());
      assert.equal(clear.mock.callCount(), before + 1);
    }
    assert.equal(draft.getState(), "");
    assert.equal(field(), input);
    assert.equal(field().children.length, 0);
    await act(async () => frame());
    assert.equal(flattenStyle(field().props.style).color, "#111");
    await type("Di");
    assert.deepEqual(field().children, ["Di"], "the first input event could have been queued before the reset frame");
    assert.equal(flattenStyle(field().props.style).color, "#111");
    await type("Did it work?");
    assert.deepEqual(field().children, ["Did it work?"], "never freeze an earlier prefix");
    assert.equal(field().props.value, undefined);
    let expected = "Did it work?";
    if (command === "/reload-tools") {
      body.ink = "#fff";
      await act(async () => screen.root.update(el(ComposerMod.ComposerWithDraft, { ...props, placeholder: "Dark" })));
      assert.deepEqual(field().children, [expected], "a theme change must not replay the seed over native edits");
      assert.equal(flattenStyle(field().props.style).color, "#fff");
      expected += " Yes";
      await type(expected);
      body.fontSize = 18;
      await act(async () => screen.root.update(el(ComposerMod.ComposerWithDraft, { ...props, placeholder: "Large" })));
      assert.deepEqual(field().children, [expected], "keep the current text through a font size change");
    }
    await send();
    assert.deepEqual(sent.at(-1), { text: expected, tags: undefined });
    frame();
    await type("Ordinary next draft");
    assert.deepEqual(field().children, [], "an ordinary draft stays entirely native");
  });
});

test("losing a tag without a text event preserves the entire draft in body ink", async t => {
  let projects = ["Sam"];
  const { ComposerMod } = loadComposer({ suggestions: {
    useMentionables: () => ({ data: { projects: projects.map(name => ({ name })) } }),
  } });
  const { createStore } = await import("zustand");
  const draft = createStore<string>(() => "");
  const props = { draft, chatId: "tint", botId: "bot", bots: new Map(), inputRef: createRef(),
    model: { name: "Model" }, keyboardProgress: { value: 1 }, onSend: async () => true };
  const screen = await mount(el(ComposerMod.ComposerWithDraft, props));
  t.after(screen.unmount);
  const field = () => screen.root.root.findByProps({ testID: "composer-input" });
  const input = field();
  const text = "Status for #Sam this week";
  await act(async () => input.props.onChangeText(text));
  assert.equal(flattenStyle(field().children[1].props.style).color, "#a54");
  projects = [];
  await act(async () => screen.root.update(el(ComposerMod.ComposerWithDraft, { ...props, working: true })));
  assert.equal(field(), input);
  assert.deepEqual(field().children, [text]);
  assert.equal(flattenStyle(field().props.style).color, "#111");
  assert.equal(draft.getState(), text);
});

test("iOS never leaves an obsolete prefix in Fabric after rapid edits or a restored draft", async t => {
  const frame = mockFrames(t);
  const { ComposerMod } = loadComposer({ suggestions: {
    useCatalog: () => ({ items: [{ name: "clear", command: "clear", kind: "Command" }] }),
  } });
  const { createStore } = await import("zustand");
  const draft = createStore<string>(() => "/clear");
  const props = { draft, chatId: "tint", botId: "bot", bots: new Map(), inputRef: createRef(),
    model: { name: "Model" }, keyboardProgress: { value: 1 }, onSend: async () => true };
  const screen = await mount(el(ComposerMod.ComposerWithDraft, props), {
    createNodeMock: node => node.type === "TextInput" ? { clear() {} } : null,
  });
  t.after(screen.unmount);
  const input = screen.root.root.findByProps({ testID: "composer-input" });
  await act(async () => draft.setState(""));
  // A newer native event may overtake the first commit. A native layout pass
  // may also run before the new fontScale prop. Neither can use a stale child.
  for (const text of ["D", "Di", "Did", "Did it work?", "Did it work? 🚀"]) {
    await act(async () => input.props.onChangeText(text));
    if (text === "Di") await act(async () => frame());
    assert.equal(input.props.value, undefined);
    assert.deepEqual(input.children, [text]);
    assert.equal(flattenStyle(input.props.style).color, "#111");
    assert.equal(draft.getState(), text);
  }
  await act(async () => draft.setState("Restored"));
  assert.deepEqual(input.children, ["Restored"]);
  await act(async () => input.props.onChangeText("Restored with changes"));
  assert.deepEqual(input.children, ["Restored with changes"]);
});

test("Android keeps ordinary edits native after a command and a manual delete can be undone immediately", async t => {
  const frame = mockFrames(t);
  const items = [{ name: "help", command: "help", kind: "Command" }];
  const { ComposerMod } = loadComposer({ platform: "android", suggestions: { useCatalog: () => ({ items }) } });
  const { createStore } = await import("zustand");
  const draft = createStore<string>(() => "/help");
  const screen = await mount(el(ComposerMod.ComposerWithDraft, {
    draft, chatId: "android", botId: "bot", bots: new Map(), inputRef: createRef(),
    model: { name: "Model" }, keyboardProgress: { value: 1 }, onSend: async () => { draft.setState(""); return true; },
  }), { createNodeMock: node => node.type === "TextInput" ? { clear() {} } : null });
  t.after(screen.unmount);
  const field = () => screen.root.root.findByProps({ testID: "composer-input" });
  const type = (text: string) => act(async () => field().props.onChangeText(text));
  assert.equal(flattenStyle(field().props.style).color, "#111");
  await act(async () => screen.root.root.findByProps({ testID: "composer-send" }).props.onPress());
  frame();
  await type("A");
  assert.deepEqual(field().children, []);
  await type("");
  await type("A");
  frame();
  assert.equal(draft.getState(), "A");
});

test("Send button uses an unclipped >=44x44 native Touchable with no model button beside it", async (t) => {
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
  // T3 Code's geometry (2026-12-09): the button's net flex footprint is its 44pt slot, with the
  // 30pt circle centred in it; the hit box overhangs the slot without changing the row's size.
  assert.equal(ComposerMod.SEND_SLOT, 44);
  assert.equal(ComposerMod.SEND_VISUAL_SIZE, 30);
  assert.equal(
    Number(hitStyle.width) + Number(hitStyle.marginLeft ?? 0) + Number(hitStyle.marginRight ?? 0),
    ComposerMod.SEND_SLOT,
    "outer hit box overhangs without changing the slot's width",
  );
  assert.equal(
    Number(hitStyle.height) + 2 * Number(hitStyle.marginVertical ?? 0),
    ComposerMod.SEND_SLOT,
    "outer hit box overhangs without changing the slot's height",
  );

  // Inner visual circle handles the animated scale and ignores pointer events.
  const innerCircle = sendNode.find((n) => n.type === ("AnimatedView" as never));
  assert.equal(innerCircle.props.pointerEvents, "none");
  const circleStyle = flattenStyle(innerCircle.props.style);
  assert.equal(circleStyle.width, ComposerMod.SEND_VISUAL_SIZE);
  assert.equal(circleStyle.height, ComposerMod.SEND_VISUAL_SIZE);

  assert.equal(screen.root.root.findAll((n) => n.props.testID === "composer-model").length, 0, "the model is in the chat's header, not here too");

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
  });
  assert.deepEqual(sent, ["Hello Alfie"]);
  assert.equal(hapticCalls.tap, 1);
});

test("#1326: Stop targets the submission before host acknowledgement and preserves new drafts", async t => {
  mockFrames(t);
  const { ComposerMod } = loadComposer({ canVoice: true });
  const pending = new PendingSends<{ text: string; clientMessageId: string }>();
  const ack = Promise.withResolvers<void>();
  const stops: string[] = [];
  const ref = createRef();
  const sends: string[] = [];
  function Chat({ working }: { working: boolean }) {
    const { store } = ComposerMod.useComposerDraft("delay");
    const rows = useSyncExternalStore(pending.subscribe, () => pending.rows("delay"));
    return el(ComposerMod.ComposerWithDraft, {
      draft: store, chatId: "delay", botId: "test", working, pendingStop: rows.at(-1)?.clientMessageId, bots: new Map(),
      onStop: (id?: string) => stops.push(id ?? "active"),
      model: { name: "Model", provider: "copilot" }, inputRef: ref, keyboardProgress: { value: 1 },
      onSend: async (text: string) => {
        sends.push(text);
        store.setState("");
        await pending.send("delay", { text, clientMessageId: text }, () => ack.promise);
        return true;
      },
    });
  }
  const screen = await mount(el(Chat, { working: false }));
  t.after(screen.unmount);
  const button = () => screen.root.root.find(n => typeof n.type === "string" && n.props.testID === "composer-send");
  const atRest = () => assert.deepEqual([button().props.accessibilityLabel, button().props.disabled], ["Send", true], "nothing written, nothing running");
  const type = (text: string) => act(async () => screen.root.root.findByProps({ testID: "composer-input" }).props.onChangeText(text));
  atRest();
  await type("first");
  const slot = button();
  await act(async () => slot.props.onPress());
  assert.equal(button().props.accessibilityLabel, "Stop");
  assert.equal(button(), slot);
  assert.equal(button().props.disabled, false);
  await act(async () => button().props.onPress());
  assert.deepEqual(stops, ["first"]);
  await type("next");
  assert.equal(button().props.accessibilityLabel, "Send");
  await act(async () => button().props.onPress());
  assert.deepEqual(sends, ["first", "next"], "a new draft can send before the previous RPC returns");
  await act(async () => ack.resolve());
  assert.equal(button().props.accessibilityLabel, "Stop");
  await act(async () => screen.root.update(el(Chat, { working: true })));
  assert.equal(button().props.accessibilityLabel, "Stop");
  assert.equal(button().props.disabled, false);
  await type("steer");
  assert.equal(button().props.accessibilityLabel, "Steer reply");
  await act(async () => button().props.onPress());
  assert.deepEqual(sends, ["first", "next", "steer"]);
  await act(async () => pending.observe("delay", 0, ["first", "steer"].map(text => ({ role: "user", text, clientMessageId: text })),
    [{ id: "q", text: "next", clientMessageId: "next" }]));
  await act(async () => screen.root.update(el(Chat, { working: false })));
  atRest();
});

test("Call takes the idle Main slot without displacing Send, Stop or a pinned card", async t => {
  const { ComposerMod } = loadComposer({ canVoice: true });
  let calls = 0;
  const props = {
    chatId: "main-call", botId: "bot-1", group: false, bots: new Map(), value: "",
    onCall: () => { calls++; }, onChange() {}, onSend: async () => true, onStop() {},
    model: { name: "GPT" }, inputRef: createRef(), keyboardProgress: { value: 0 },
  };
  const screen = await mount(el(ComposerMod.Composer, props));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const action = () => tree.find(n => n.type === "RNGHTouchable" && ["composer-send", "composer-call"].includes(n.props.testID));
  assert.equal(action().props.accessibilityLabel, "Start voice call");
  assert.equal(calls, 0);
  await act(async () => action().props.onPress());
  assert.equal(calls, 1);
  for (const [change, label] of [[{ value: "Hi" }, "Send"], [{ working: true }, "Stop"], [{ pinned: { id: "card", title: "Card", kind: "note", body: "Take a walk" } }, "Send"]] as const) {
    await act(async () => screen.root.update(el(ComposerMod.Composer, { ...props, ...change })));
    assert.equal(action().props.testID, "composer-send");
    assert.match(action().props.accessibilityLabel, new RegExp(label));
    assert.equal(calls, 1);
  }
});

test("SendButton disables on empty draft and handles Stop, with voice set up or not", async (t) => {
  const { ComposerMod } = loadComposer({ canVoice: true });
  let stopped = 0;

  // Without a Main call action the empty field still shows a disabled Send.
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

  const restNode = voiceScreen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "composer-send");
  assert.equal(restNode.type, "RNGHTouchable");
  assert.deepEqual([restNode.props.accessibilityLabel, restNode.props.disabled], ["Send", true]);

  // Working + empty -> Stop button fires onStop on first press. It never ends a call (the mock has no endTalk).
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
  // The theme's text color with its background on the icon: inverted in light and dark, never the danger color.
  const inside = stopNode.findByProps({ pointerEvents: "none" });
  assert.equal(Object.assign({}, ...[inside.props.style].flat(3).filter(Boolean)).backgroundColor, "#111");
  const icon = stopNode.find((n) => n.props.fill !== undefined);
  assert.ok(icon.props.color === icon.props.fill && icon.props.color !== "#111" && icon.props.color !== "#c00", String(icon.props.color));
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

// Issue #611: with five or more files attached on an iPhone, the chips' row ran past the message
// box's rounded corner and drew over its edge. The files are now a strip of thumbnails (T3 Code's),
// which must still sit inset from the glass and clip to a radius inside the glass's own corner.
test("attachment chips stay clipped inside the glass when many files are attached", async (t) => {
  const files = Array.from({ length: 8 }, (_, i) => ({
    key: "f" + i,
    name: "photo-" + (i + 1) + ".png",
    uri: "file:///photo-" + i,
    size: 100,
    kind: "image" as const,
    progress: 1,
    status: "done" as const,
    path: "/uploads/photo-" + i + ".png",
  }));
  const { ComposerMod } = loadComposer({ drafts: new Map([["chat-1", { mentions: [], files }]]) });

  const screen = await mount(
    el(ComposerMod.Composer, {
      chatId: "chat-1",
      botId: "bot-1",
      group: false,
      bots: new Map(),
      value: "",
      onChange: () => {},
      onSend: async () => true,
      onStop: () => {},
      working: false,
      placeholder: "Message Alfie",
      model: { provider: "openai", name: "GPT" },
      inputRef: createRef(),
      keyboardProgress: { value: 0 },
    }),
  );
  t.after(screen.unmount);

  // Unfocused, the files are small squares inside the one-row composer: the first and "+7".
  const unfocused = screen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "composer-surface");
  assert.equal(unfocused.findAll((n) => n.type === ("ScrollView" as never) && n.props.horizontal === true).length, 0, "no strip while the field isn't focused");
  const compact = unfocused.find((n) => n.props.accessibilityLabel === "8 files attached");
  assert.equal(compact.findAll((n) => n.type === ("Image" as never)).length, 1, "one compact thumbnail on a phone-width row");
  assert.ok(compact.findAll((n) => n.type === ("T" as never) && n.props.children === "+7").length === 1, "the rest are counted");

  // Focused, they are T3 Code's strip of removable thumbnails above the field.
  const input = screen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "composer-input");
  await act(async () => {
    (input.props.onFocus as () => void)();
  });
  const surface = screen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "composer-surface");
  const row = surface.find((n) => n.type === ("ScrollView" as never) && n.props.horizontal === true);
  const chips = row.findAll((n) => n.type === ("Tap" as never) && String(n.props.accessibilityLabel).startsWith("Remove photo-"));
  assert.equal(chips.length, files.length, "every attached file shows as a removable thumbnail in the one row");

  const glass = flattenStyle(surface.find((n) => n.type === ("Glass" as never)).props.style);
  const style = flattenStyle(row.props.style);
  assert.equal(style.overflow, "hidden", "the row clips its chips");
  assert.equal(style.flexGrow, 0, "the row never grows taller than its chips");
  const inset = Number(style.marginHorizontal);
  const corner = Number(glass.borderRadius);
  assert.ok(inset > 0, "the row is inset from the glass's left and right edges");
  // A rounded clip of radius r, inset by d from a box with corner radius R, stays inside the box's
  // corner when d + r <= R.
  assert.ok(Number(style.borderRadius) > 0 && Number(style.borderRadius) < corner, "the row's clip is rounded inside the glass's corner");
  assert.ok(inset + Number(style.borderRadius) <= corner, "the row's rounded clip stays within the glass's corner curve");
});

test("SuggestionList rows use RNGH ScrollView and Touchable so first tap attaches /, @, and # items immediately", async (t) => {
  let haptics = 0;
  const SuggestionsMod = phoneModule("../src/features/chat/Suggestions", {
    "lucide-react-native": iconProxy,
    "react-native": {
      ActivityIndicator: "ActivityIndicator",
      StyleSheet: { hairlineWidth: 0.5 },
      View: "View",
    },
    "react-native-gesture-handler": {
      ScrollView: (p: RenderedProps) => el("RNGHScrollView", p, p.children as never),
      Touchable: (p: RenderedProps) => el("RNGHTouchable", p, p.children as never),
    },
    "./compose": { matchCommandOptions: () => [], findTrigger: () => null, MAX_MENTIONS: 12, mentionKey: () => "" },
    "@/state/link": { api: {} },
    "@/ui": {
      BotAvatar: "BotAvatar",
      Glass: (p: RenderedProps) => el("Glass", p, p.children as never),
      tint: (hex: string) => hex,
      haptic: { select: () => { haptics++; }, tap: () => {} },
      radius: { sm: 10, md: 14, lg: 20, xl: 28, pill: 999 },
      space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24, huge: 32 },
      T: "T",
      useTheme: () => ({
        colors: { surface: "#fff", line: "#ddd", lineStrong: "#ccc", sunken: "#eee", muted: "#666" },
      }),
    },
  });

  const picked: string[] = [];
  const options = [
    { key: "project:p1", group: "Projects", title: "Botkins", subtitle: "This chat's project", leading: "Icon", mention: { kind: "project", id: "p1", label: "Botkins" } },
    { key: "bot:b1", group: "Bots", title: "Glory", subtitle: "Coding partner", leading: "Icon", ref: { kind: "bot", id: "b1", name: "Glory" } },
    { key: "pr:42", group: "Pull requests", title: "#42 Fix picker", subtitle: "open", leading: "Icon", ref: { kind: "pr", number: 42, title: "Fix picker", url: "https://example.com/42" } },
  ];

  const screen = await mount(
    el(SuggestionsMod.SuggestionList, {
      options,
      onPick: (opt: { key: string }) => picked.push(opt.key),
      label: "Mention a project, page, file or pull request",
    }),
  );
  t.after(screen.unmount);

  const scroller = screen.root.root.find((n) => n.type === ("RNGHScrollView" as never));
  assert.equal(scroller.props.keyboardShouldPersistTaps, "always");
  assert.equal(scroller.props.keyboardDismissMode, "none");

  const rows = screen.root.root.findAll((n) => n.type === ("RNGHTouchable" as never));
  assert.equal(rows.length, 3, "every suggestion row uses native RNGH Touchable instead of RN Pressable");
  // A kind is written once over its rows. A row writes only where a command comes from, and says its kind to a screen reader.
  const words = () => screen.root.root.findAll((n) => n.type === ("T" as never) && n.props.variant === "footnote").map((n) => n.props.children);
  assert.deepEqual(words(), ["Projects", "This chat's project", "Bots", "Coding partner", "Pull requests", "open"]);
  assert.equal(rows[1].props.accessibilityLabel, "Glory, Bot, Coding partner");

  await act(async () => {
    (rows[0].props.onPress as () => void)();
  });
  assert.deepEqual(picked, ["project:p1"]);
  assert.equal(haptics, 1);

  const command = (name: string, source: string) => ({ key: name, group: "Commands", title: name, subtitle: "Does " + name, leading: "Icon", slashCommand: name, capability: { name, command: name, kind: "Command", source } });
  await act(async () => screen.root.update(el(SuggestionsMod.SuggestionList, { options: [command("review", "Copilot"), command("deploy", "Script"), command("lint", "plugin")], onPick() {}, label: "Commands" })));
  assert.deepEqual(words(), ["Commands", "Does review", "Does deploy", "Script", "Does lint", "Plugin"]);

  // slashOptions includes Tools alongside Skills, and mid-prompt (atStart=false) omits chat-control Commands
  const catalog = [
    { name: "review", command: "review", kind: "Command", source: "Copilot", description: "Review diff" },
    { name: "pdf", command: "pdf", kind: "Skill", source: "Botkins", description: "Read PDFs" },
    { name: "web_search", command: "tool:web_search", kind: "Tool", source: "Botkins", description: "Search web" },
  ];
  const atStartOpts = SuggestionsMod.slashOptions("", catalog, "#666", true) as { key: string; group: string; slashCommand?: string }[];
  assert.ok(atStartOpts.some((o) => o.group === "Commands" && o.key === "local:model"));
  assert.ok(atStartOpts.some((o) => o.group === "Skills" && o.slashCommand === "pdf"));
  assert.ok(atStartOpts.some((o) => o.group === "Tools" && o.slashCommand === "tool:web_search"));

  const midOpts = SuggestionsMod.slashOptions("", catalog, "#666", false) as { group: string; slashCommand?: string }[];
  assert.deepEqual(
    midOpts.map((o) => [o.group, o.slashCommand]),
    [
      ["Skills", "pdf"],
      ["Tools", "tool:web_search"],
    ],
  );
});

// T3 Code's follow-up menu: while a reply runs, a tap sends the way Settings › Chat says, and a
// hold on Send offers Steer, Queue and Interrupt & send (also as VoiceOver actions).
test("a held Send offers the ways to send while a reply runs, and a pick sends with it", async (t) => {
  const { ComposerMod } = loadComposer();
  const sent: unknown[] = [];
  const screen = await mount(
    el(ComposerMod.Composer, {
      chatId: "chat-1",
      botId: "bot-1",
      group: false,
      bots: new Map(),
      value: "Also check the tests",
      onChange: () => {},
      onSend: async (options: unknown) => {
        sent.push(options);
        return true;
      },
      onStop: () => {},
      working: true,
      placeholder: "Message Alfie",
      model: { provider: "openai", name: "GPT" },
      inputRef: createRef(),
      keyboardProgress: { value: 1 },
    }),
  );
  t.after(screen.unmount);

  const menu = screen.root.root.find((n) => n.type === ("HoldMenu" as never));
  const actions = menu.props.actions as { id: string; title: string; state: string }[];
  assert.deepEqual(actions.map((a) => [a.id, a.title, a.state]), [
    ["steer", "Steer", "on"],
    ["queue", "Queue", "off"],
    ["interrupt", "Interrupt & send", "off"],
  ]);
  const send = menu.find((n) => typeof n.type === "string" && n.props.testID === "composer-send");
  assert.equal(send.props.accessibilityLabel, "Steer reply");
  assert.equal(typeof send.props.onLongPress, "function", "a hold opens the menu and does not also send");
  assert.deepEqual((send.props.accessibilityActions as { name: string }[]).map((a) => a.name), ["steer", "queue", "interrupt"]);

  await act(async () => {
    (menu.props.onPressAction as (e: { nativeEvent: { event: string } }) => void)({ nativeEvent: { event: "queue" } });
  });
  assert.deepEqual(sent, [{ delivery: "queue" }]);
});

test("a member without chat controls can queue text but cannot interrupt, stop, upload or call", async t => {
  const { ComposerMod } = loadComposer({ canVoice: true, deny: ["chats.control", "chats.voice", "chats.upload"] });
  for (const [working, value] of [[true, "More context"], [true, ""], [false, ""]] as const) {
    const screen = await mount(el(ComposerMod.Composer, {
      chatId: "chat-1", botId: "bot-1", group: false, bots: new Map(), value, working,
      onChange() {}, onSend: async () => true, onStop() {}, placeholder: "Message Alfie",
      model: { name: "GPT" }, inputRef: createRef(), keyboardProgress: { value: 1 },
    }));
    t.after(screen.unmount);
    const button = screen.root.root.find(n => typeof n.type === "string" && n.props.testID === "composer-send");
    if (value) assert.deepEqual(button.props.accessibilityActions.map((a: { name: string }) => a.name), ["steer", "queue"]);
    else assert.equal(button.props.disabled, true);
    const attach = screen.root.root.find(n => n.props.accessibilityLabel === "Attach");
    assert.match(attach.props.accessibilityHint, /role/);
  }
});

test("the iOS field ignores width-only text measurements until they change its layout", async t => {
  const { ComposerMod } = loadComposer();
  let commits = 0;
  const screen = await mount(el(Profiler, { id: "composer", onRender: () => { commits++; } },
    el(ComposerMod.Composer, {
      chatId: "layout", botId: "bot", bots: new Map(), model: { name: "Model", provider: "copilot" },
      value: "hello", onChange() {}, inputRef: createRef(), keyboardProgress: { value: 1 }
    })));
  t.after(screen.unmount);
  const surface = screen.root.root.findByProps({ testID: "composer-surface" });
  const size = (width: number) => ({ nativeEvent: { layout: { width } } });
  const boxes = () => surface.findAll(n => n.type === ("View" as never) && !!n.props.onLayout);
  await act(async () => {
    boxes()[0].props.onLayout(size(360));
    boxes().at(-1)!.props.onLayout(size(108));
  });
  const measure = (width: number, count = 1) => act(async () => {
    const copy = surface.find(n => !!n.props.onTextLayout);
    copy.props.onTextLayout({ nativeEvent: { lines: Array.from({ length: count }, () => ({ width, height: 24 })) } });
  });
  const field = () => surface.findByProps({ testID: "composer-input" });
  await measure(20);
  commits = 0;
  for (const width of [40, 60, 80, 100]) await measure(width);
  assert.equal(commits, 0, "a wider line that still fits needs no second composer render");
  await measure(220);
  assert.equal(commits, 1, "crossing the compact width expands the field");
  await measure(250);
  assert.equal(commits, 1);
  await measure(250, 4);
  assert.equal(field().props.scrollEnabled, true);
  await measure(80);
  assert.equal(field().props.scrollEnabled, false);
});

test("an open decision stops the covered composer accepting keyboard focus without losing its draft", async t => {
  const { ComposerMod } = loadComposer();
  const ref = createRef();
  function Chat({ covered }: { covered: boolean }) {
    const { store } = ComposerMod.useComposerDraft("covered");
    return el(ComposerMod.ComposerWithDraft, {
      draft: store, chatId: "covered", botId: "test", working: true, bots: new Map(),
      model: { name: "Model", provider: "copilot" }, inputRef: ref, keyboardProgress: { value: 1 },
      coveredByDecision: covered, onSend: async () => true,
    });
  }
  const screen = await mount(el(Chat, {covered:false}));
  t.after(screen.unmount);
  const field = () => screen.root.root.findByProps({testID:"composer-input"});
  const original = field();
  await act(async () => original.props.onChangeText("Keep this draft"));
  for (const covered of [true, false]) {
    await act(async () => screen.root.update(el(Chat,{covered})));
    assert.equal(field(), original);
    assert.equal(field().props.editable, !covered);
    assert.equal(field().props.focusable, !covered);
    assert.equal(field().props.showSoftInputOnFocus, !covered);
  }
});

test("ordinary typing stays inside the field and sends the freshest draft even during a reply", async t => {
  const { ComposerMod } = loadComposer();
  const typing: boolean[] = [];
  const sent: string[] = [];
  const ref = createRef();
  function Chat() {
    const { store, hasText } = ComposerMod.useComposerDraft("test");
    typing.push(hasText);
    return el(ComposerMod.ComposerWithDraft, {
      draft: store, chatId: "test", botId: "test", working: true, bots: new Map(),
      model: { name: "Model", provider: "copilot" }, inputRef: ref, keyboardProgress: { value: 1 },
      onSend: async (value: string) => {
        sent.push(value);
        store.setState("");
        return true;
      }
    });
  }
  const screen = await mount(el(Chat));
  t.after(screen.unmount);
  const field = () => screen.root.root.findByProps({ testID: "composer-input" });
  const input = field();
  for (const value of ["i", "it", "its", "it’s", "it’s ready"]) {
    await act(async () => field().props.onChangeText(value));
  }
  assert.deepEqual(typing, [false, true], "the chat only needs to know when typing starts");
  assert.equal(field(), input);
  assert.equal(field().props.value, undefined, "native editing stays uncontrolled");
  const send = screen.root.root.find(n => typeof n.type === "string" && n.props.testID === "composer-send");
  await act(async () => {
    field().props.onChangeText("it’s ready!");
    send.props.onPress();
  });
  assert.deepEqual(sent, ["it’s ready!"]);
  assert.deepEqual(typing, [false, true, false]);
});

test("a final keyboard echo cannot restore a sent draft or clear the next edit", async t => {
  const { ComposerMod } = loadComposer();
  const ref = createRef<{ clear(): void }>();
  let clears = 0;
  const frame = mockFrames(t);
  const { createStore } = await import("zustand");
  const draft = createStore<string>(() => "ready");
  const screen = await mount(el(ComposerMod.ComposerWithDraft, {
    draft, chatId: "test", botId: "test", bots: new Map(), inputRef: ref,
    model: { name: "Model" }, keyboardProgress: { value: 1 },
    onSend: async () => { draft.setState(""); return true; },
  }));
  t.after(screen.unmount);
  ref.current = { clear() { clears++; } };
  const type = (text: string) => screen.root.root.findByProps({ testID: "composer-input" }).props.onChangeText(text);
  await act(async () => {
    screen.root.root.find(n => typeof n.type === "string" && n.props.testID === "composer-send").props.onPress();
    type("ready");
  });
  assert.equal(draft.getState(), "");
  assert.ok(clears > 0);
  await act(async () => type("next"));
  const before = clears;
  frame();
  assert.equal(clears, before);
  assert.equal(draft.getState(), "next");
  await act(async () => {
    screen.root.root.find(n => typeof n.type === "string" && n.props.testID === "composer-send").props.onPress();
  });
  const afterSend = clears;
  await act(async () => type("next"));
  frame();
  assert.equal(clears, afterSend + 1, "retry the rejected native clear after the echo");
  assert.equal(draft.getState(), "");
  await act(async () => type("next"));
  assert.equal(draft.getState(), "next", "the same text is valid in the next message");
});

test("switching chats and restoring a failed send keep unsent edits with their own chat", async t => {
  const drafts = new Map([["a", { text: "First" }], ["b", { text: "Second" }]]);
  const { ComposerMod } = loadComposer({ drafts });
  function Chat({ id }: { id: string }) {
    const { store } = ComposerMod.useComposerDraft(id);
    return el(ComposerMod.ComposerWithDraft, {
      draft: store, chatId: id, botId: "test", bots: new Map(), key: id, inputRef: createRef(),
      model: { name: "Model", provider: "copilot" }, keyboardProgress: { value: 1 },
      onSend: async (value: string) => {
        store.setState("");
        await Promise.resolve();
        store.setState((current: string) => [value, current].filter(Boolean).join("\n"));
        return false;
      },
    });
  }
  const screen = await mount(el(Chat, { id: "a" }));
  t.after(screen.unmount);
  const field = () => screen.root.root.findByProps({ testID: "composer-input" });
  const switchTo = (id: string) => act(async () => screen.root.update(el(Chat, { id })));
  assert.deepEqual(field().children, ["First"]);
  await act(async () => field().props.onChangeText("First draft"));
  await switchTo("b");
  assert.deepEqual(field().children, ["Second"]);
  await switchTo("a");
  assert.deepEqual(field().children, ["First draft"]);
  await act(async () => {
    screen.root.root.find(n => typeof n.type === "string" && n.props.testID === "composer-send").props.onPress();
    field().props.onChangeText("new edit");
  });
  assert.deepEqual(field().children, ["First draft\nnew edit"]);
});

test("iOS chat keeps the native field and measures the literal draft through selection and re-focus", async t => {
  const { ComposerMod } = loadComposer({ platform: "ios", wide: true, enterSends: true });
  const sent: string[] = [];
  const ref = createRef();
  function Chat() {
    const { store } = ComposerMod.useComposerDraft("duo");
    return el(ComposerMod.ComposerWithDraft, {
      draft: store, chatId: "duo", botId: "test", bots: new Map(), model: { name: "Model" },
      inputRef: ref, keyboardProgress: { value: 1 }, onSend: async (text: string) => { sent.push(text); return true; },
    });
  }
  const screen = await mount(el(Chat));
  t.after(screen.unmount);
  const root = screen.root.root;
  const field = () => root.findByProps({ testID: "composer-input" });
  const input = field();
  const draft = "**plan**\nsecond\nthird\nfourth\nfifth";
  await act(async () => {
    input.props.onFocus();
    root.findByProps({ testID: "composer-surface" }).findAll(n => !!n.props.onLayout)[0].props.onLayout({ nativeEvent: { layout: { width: 330 } } });
    input.props.onChangeText(draft);
  });
  const copy = () => root.find(n => !!n.props.onTextLayout);
  assert.deepEqual(copy().children, [draft]);
  await act(async () => {
    copy().props.onTextLayout({ nativeEvent: { lines: Array.from({ length: 5 }, () => ({ height: 24, width: 100 })) } });
    input.props.onSelectionChange({ nativeEvent: { selection: { start: 2, end: 6 } } });
  });
  assert.equal(field().props.scrollEnabled, true);
  assert.equal(root.findAllByType("MarkdownSurface" as never).length, 0);
  assert.equal(root.findAll(n => n.props.accessibilityLabel === "Bold" || n.props.accessibilityLabel === "Format message").length, 0);
  await act(async () => { input.props.onBlur(); input.props.onFocus(); });
  assert.equal(field(), input);
  assert.equal(input.props.value, undefined);
  const next = draft.replace("plan", "edit");
  await act(async () => input.props.onChangeText(next));
  await act(async () => input.props.onSubmitEditing({ nativeEvent: { text: next } }));
  assert.deepEqual(sent, [next]);
});

test("Android typed Markdown, selection, undo and send use the same native draft", async t => {
  const { ComposerMod } = loadComposer({ platform: "android", enterSends: true });
  const sent: string[] = [];
  const ref = createRef();
  function Chat() {
    const { store } = ComposerMod.useComposerDraft("markdown");
    return el(ComposerMod.ComposerWithDraft, {
      draft: store, chatId: "markdown", botId: "test", working: false, bots: new Map(),
      model: { name: "Model", provider: "copilot" }, inputRef: ref, keyboardProgress: { value: 1 },
      onSend: async (value: string) => { sent.push(value); return true; },
    });
  }
  const screen = await mount(el(Chat));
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
    root.find(n => typeof n.type === "string" && n.props.testID === "composer-send").props.onPress();
  });
  assert.deepEqual(sent, [source]);
});

test("the microphone drafts speech, handles corrections and cancels cleanly on departure", async t => {
  const events = new Map<string, (event?: unknown) => void>();
  let appState: ((state: string) => void) | undefined;
  const recognizer = {
    requestPermissionsAsync: async () => ({ granted: true }),
    supportsOnDeviceRecognition: () => true,
    start: t.mock.fn(),
    stop: () => events.get("end")?.(),
    abort: t.mock.fn(),
    addListener: (name: string, cb: (event: unknown) => void) => {
      events.set(name, cb);
      return { remove: () => events.delete(name) };
    },
  };
  const { useDictation } = phoneModule("../src/features/voice/dictation", {
    "react-native": { Platform: { OS: "ios" }, AppState: { addEventListener(_event: string, fn: typeof appState) {
      appState = fn;
      return { remove: () => { appState = undefined; } };
    } } },
    "@/state/link": {}, "@/state/store": { showToast: t.mock.fn() },
    "./native": { recognitionModule: () => ({ ExpoSpeechRecognitionModule: recognizer }) },
    "./tts": { stopSpeech() {} }, "./phone/engine": {},
    "./state": {
      resolveVoiceHost: ({ hostId }: { hostId: string }) => hostId,
      isVoiceHostActive: (id: string) => id === "paired",
      sttProvider: () => "device",
      voiceSettings: ({ hostId }: { hostId: string }) => {
        assert.equal(hostId, "paired");
        return { stt: { language: "en" } };
      },
    },
  });
  const { ComposerMod } = loadComposer({ canVoice: true, useDictation });
  const onSend = t.mock.fn();
  const onChange = t.mock.fn();
  const props = { chatId: "speech", botId: "pip", dictationHost: "paired", bots: new Map(), model: { name: "Model" },
    value: "", onChange, inputRef: createRef(), onSend, keyboardProgress: { value: 0 } };
  const screen = await mount(el(ComposerMod.Composer, props));
  t.after(screen.unmount);
  const tapMic = () => act(async () => screen.root.root.findByProps({ testID: "composer-dictate" }).props.onPress());
  const hear = (transcript: string, isFinal = false) => events.get("result")!({ results: [{ transcript }], isFinal });
  await tapMic();
  await act(async () => { hear("Send"); hear("Plan tomorrow", true); hear("please"); });
  assert.equal(onChange.mock.callCount(), 0);
  await act(async () => screen.root.root.findByProps({ accessibilityLabel: "Finish dictation" }).props.onPress());
  assert.deepEqual(onChange.mock.calls.map(call => call.arguments[0]), ["Plan tomorrow please"]);
  assert.equal(events.size, 0);
  assert.equal(appState, undefined);
  await tapMic();
  await act(async () => { hear("Discard", true); appState!("background"); });
  assert.equal(events.size, 0);
  await tapMic();
  await act(async () => screen.root.update(el(ComposerMod.Composer, { ...props, dictationHost: undefined })));
  assert.equal(events.size, 0);
  assert.equal(screen.root.root.findAllByProps({ testID: "composer-dictate" }).length, 0);
  assert.equal(recognizer.abort.mock.callCount(), 2);
  assert.equal(onChange.mock.callCount(), 1);
  assert.equal(onSend.mock.callCount(), 0);

  const pending = Promise.withResolvers<{ granted: boolean }>();
  recognizer.requestPermissionsAsync = () => pending.promise;
  await act(async () => screen.root.update(el(ComposerMod.Composer, props)));
  await tapMic();
  await act(async () => screen.root.update(el(ComposerMod.Composer, { ...props, chatId: "other" })));
  await act(async () => pending.resolve({ granted: true }));
  assert.equal(recognizer.start.mock.callCount(), 3, "no microphone after leaving during the permission prompt");
});

test("a channel's @ button opens the mention picker without replacing the draft", async t => {
  const { ComposerMod } = loadComposer();
  const onChange = t.mock.fn();
  const onSend = t.mock.fn();
  const screen = await mount(el(ComposerMod.Composer, { chatId: "helpers", botId: "pip", topicChannel: true, bots: new Map(), model: { name: "Model" },
    value: "Please review", onChange, inputRef: createRef(), onSend, keyboardProgress: { value: 0 } }));
  t.after(screen.unmount);
  await act(async () => screen.root.root.find(n => n.props.accessibilityLabel === "Mention a bot" && !!n.props.onPress).props.onPress());
  assert.deepEqual(onChange.mock.calls.map(call => call.arguments[0]), ["Please review @"]);
  assert.equal(onSend.mock.callCount(), 0);
});

test("a channel with several agents offers @everyone", () => {
  const { botOptions } = phoneModule("../src/features/chat/Suggestions", {
    "lucide-react-native": iconProxy, "react-native": { StyleSheet: {} }, "react-native-gesture-handler": {},
    "./compose": compose, "@/state/link": { api: {} }, "@/ui": {},
  });
  const roster = [{ id: "pip", name: "Pip", role: "Lead" }, { id: "scout", name: "Scout", role: "Research" }];
  assert.deepEqual(botOptions("", roster as never, true, "#000", [], "pip").map(o => o.title), ["Pip", "Scout", "everyone"]);
});

test("a draft keeps Send during a talk, and Stop stops the reply only", async (t) => {
  const { ComposerMod } = loadComposer({ canVoice: true, talking: true });
  const stops: string[] = [];
  const build = (value: string) => el(ComposerMod.Composer, {
    chatId: "chat-1", botId: "bot-1", group: false, bots: new Map(), value, onChange: () => {}, onSend: async () => true,
    onStop: () => { stops.push("stop"); }, working: true, placeholder: "Message Alfie", model: { name: "GPT" }, inputRef: createRef(), keyboardProgress: { value: 1 },
  });
  const screen = await mount(build(""));
  t.after(screen.unmount);
  const button = () => screen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "composer-send");
  assert.equal(button().props.accessibilityLabel, "Stop");
  await act(async () => (button().props.onPress as () => void)());
  assert.deepEqual(stops, ["stop"]);
  await act(async () => screen.root.update(build("hold on")));
  assert.equal(button().props.accessibilityLabel, "Steer reply");
});

test("Photos through the disk reader and Link: two at once, lost part reply, ordered single send", async t => {
  const dir = mkdtempSync(join(tmpdir(), "composer-upload-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const assets = Array.from({ length: 10 }, (_, i) => {
    const name = i + ".png";
    const path = join(dir, name);
    const data = randomBytes(i === 0 ? 20 * 1024 ** 2 + 1 : i + 1);
    writeFileSync(path, data);
    return { fileName: name, mimeType: "image/png", uri: pathToFileURL(path).href, type: "image", fileSize: data.length };
  });
  const first = Promise.withResolvers<void>();
  const rest = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const closed: string[] = [];
  let holds = 0, peak = 0, duplicates = 0;
  const progress: number[] = [];
  const link = new LinkClient({ name: "test", hosts: [], serverId: "test", deviceId: "test",
    secretKey: b64u(newKeyPair().secretKey), serverKey: b64u(newKeyPair().publicKey) },
    { fetch: () => assert.fail("no network"), onState() {}, onParts() {} });
  // Substitute the wire boundary. Exercise the real Link retry policy, file reader,
  // adaptive chunks, base64 encoder, queue and mounted composer.
  const received = new Map<string, number>();
  Object.assign(link, {
    transport: "direct",
    openSession: async () => ({ uploadOffsets: true, directUploads: true }),
    request: async (method: string, [part]) => {
      assert.equal(method, "link.upload");
      const { name, data, last, offset = 0 } = part;
      if (name === "0.png" && !offset) await first.promise;
      const bytes = Buffer.from(data, "base64");
      const dest = join(dir, "got-" + name);
      const prior = received.get(name) ?? 0;
      if (prior === offset) {
        appendFileSync(dest, bytes);
        received.set(name, prior + bytes.length);
        if (offset && !last && !duplicates) throw Error("lost numbered reply");
      } else {
        assert.equal(prior, offset + bytes.length);
        assert.deepEqual(readFileSync(dest).subarray(offset), bytes);
        duplicates++;
      }
      return { name, id: name, size: received.get(name), acceptsOffset: true, ...(last && { path: dest }) };
    },
  });
  const real = phoneModule("../src/features/chat/uploads", {
    "expo-crypto": { randomUUID }, "expo-file-system": { FileMode: {}, File: class {
      constructor(readonly uri: string) {}
      open() {
        const url = new URL(this.uri);
        const fd = openSync(url, "r");
        return { size: statSync(url).size, async readBytes(n: number) {
          const bytes = new Uint8Array(n);
          return bytes.subarray(0, readSync(fd, bytes));
        }, close() {
          closeSync(fd);
          closed.push(url.href);
          if (closed.length === 9) rest.resolve();
          if (closed.length === 10) done.resolve();
        } };
      }
    } },
    "@/state/link": { attachmentLink: () => link, holdBackgroundLink: () => {
      peak = Math.max(peak, ++holds);
      return () => holds--;
    } },
  });
  const picker = { UIImagePickerPreferredAssetRepresentationMode: {}, VideoExportPreset: {},
    launchImageLibraryAsync: async () => ({ canceled: false, assets }) };
  const { ComposerMod } = loadComposer({ picker, uploads: { ...real, upload: (uri, name, options) =>
    real.upload(uri, name, { ...options, onProgress: fraction => {
      if (uri === assets[0].uri) progress.push(fraction);
      options.onProgress(fraction);
    } }) } });
  const sends = [];
  const screen = await mount(el(ComposerMod.Composer, { chatId: "ten", bots: new Map(), model: { name: "Model" },
    value: "draft", onChange() {}, inputRef: createRef(), keyboardProgress: { value: 0 },
    onSend: async options => { sends.push(options); return true; } }));
  t.after(screen.unmount);
  const send = () => screen.root.root.find(n => typeof n.type === "string" && n.props.testID === "composer-send").props;
  await act(async () => {
    screen.root.root.findByType("MenuView" as never).props.onPressAction({ nativeEvent: { event: "library" } });
    await rest.promise;
  });
  assert.equal(peak, 2);
  assert.equal(holds, 1);
  assert.equal(send().disabled, true);
  await act(async () => send().onPress());
  assert.equal(sends.length, 0);
  await act(async () => { first.resolve(); await done.promise; });
  assert.equal(duplicates, 1);
  assert.equal(holds, 0);
  assert.ok(progress.length > 2 && progress.every((p, i) => p > (progress[i - 1] ?? 0)));
  assert.equal(progress.at(-1), 1);
  assert.equal(send().disabled, false);
  await act(async () => { const press = send().onPress; await Promise.all([press(), press()]); });
  assert.deepEqual(sends, [{ attachments: assets.map(({ fileName: name }) => ({ name, path: join(dir, "got-" + name) })) }]);
  for (const { fileName: name } of assets) {
    assert.deepEqual(readFileSync(join(dir, "got-" + name)), readFileSync(join(dir, name)));
  }
});
