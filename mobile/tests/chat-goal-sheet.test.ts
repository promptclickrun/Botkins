import assert from "node:assert/strict";
import test from "node:test";
import { act, createContext, createElement as el, type ReactNode } from "react";
import { mount, phoneModule } from "./render-phone";
import { layoutBoxes } from "./yoga-layout";

const goal = {
  title: "Check reading position", description: "Keep the last message in view. ".repeat(72),
  links: Array.from({ length: 25 }, (_, i) => `https://github.com/org/project/issues/${i + 1}`),
  revision: "before", id: "g1", status: "active",
};

for (const platform of ["ios", "android"] as const) test(`${platform} keeps goal controls outside overflowing text and links, even above the keyboard`, async t => {
  let width = 320, height = 568, keyboard = 0;
  const listeners = new Map<string, (event: { height: number }) => void>();
  const emit = async (name: string, value: number) => {
    keyboard = value;
    await act(async () => listeners.get(name)?.({ height: value }));
  };
  let confirm: (() => void) | undefined;
  const calls: unknown[] = [];
  const { ChatGoalSheet } = phoneModule("../src/features/chat/ChatGoalSheet", {
    "react-native": {
      Alert: { alert: (_title: string, _text: string, actions: { style: string; onPress?: () => void }[]) => {
        confirm = actions.find(a => a.style === "destructive")?.onPress;
      } },
      Platform: { OS: platform }, Modal: "Modal", View: "View", ScrollView: "ScrollView", Keyboard: { dismiss() {} },
      KeyboardAvoidingView: ({ style, behavior, children }: { style: object; behavior?: string; children: ReactNode }) =>
        el("View", { style: behavior === "padding" ? { ...style, paddingBottom: keyboard } : style }, children),
      StyleSheet: { absoluteFill: { position: "absolute" }, hairlineWidth: 1 },
      useWindowDimensions: () => ({ height, width, fontScale: 1.7 }),
    },
    "react-native-keyboard-controller": {
      KeyboardController: { isVisible: () => false },
      KeyboardEvents: { addListener(name: string, handler: (event: { height: number }) => void) {
        listeners.set(name, handler);
        return { remove: () => listeners.delete(name) };
      } },
    },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 25, bottom: 34, left: width > height ? 44 : 0, right: 0 }) },
    "react-native-reanimated": { useReducedMotion: () => true },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "@/state/link": { api: { changeChatGoal: async (...args: unknown[]) => calls.push(args) }, attempt: async (p: Promise<unknown>) => p },
    "@/ui/LinkHold": {},
    "@/ui": {
      FullTextScale: createContext(false), Button: "Button", Field: "TextInput", IconButton: "IconButton", Tap: "Tap", FrostLayer: () => null,
      T: ({ style, ...props }: { style?: object }) => el("T", { ...props, style: { fontSize: 28, lineHeight: 36, ...style } }),
      useTheme: () => ({ colors: {} }), space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20 }, radius: {},
    },
  }, platform);
  const props = { id: "chat", online: true, goal, close() {} };
  const { root, unmount } = await mount(el(ChatGoalSheet, props));
  t.after(unmount);
  const check = async (expected: string[]) => {
    const tree = root.toJSON();
    assert.ok(tree && !Array.isArray(tree));
    const boxes = await layoutBoxes(tree, width, height);
    const body = boxes.find(b => b.contentHeight !== undefined)!;
    assert.ok(body.height > 0 && body.contentHeight! > body.height, JSON.stringify(body));
    for (const title of expected) {
      const button = boxes.find(b => b.label.includes(`:Button("${title}")`))!;
      assert.ok(button.height >= 44 && button.width >= 44 && button.y >= body.y + body.height - 1, JSON.stringify({ body, button }));
      const bottom = height - (keyboard || 34);
      assert.ok(button.y + button.height <= bottom + 1 && button.y + button.height >= bottom - 9, JSON.stringify({ bottom, button }));
    }
  };
  await check(["Pause", "Stop"]);
  await emit("keyboardWillShow", 368);
  await act(async () => root.update(el(ChatGoalSheet, { ...props, goal: { ...goal, revision: "done", status: "complete" } })));
  await check(["New goal", "Clear"]);
  await act(async () => root.root.findByProps({ title: "Clear" }).props.onPress());
  assert.deepEqual(calls, []);
  assert.ok(confirm);
  await act(async () => confirm?.());
  assert.deepEqual(calls.splice(0), [["chat", { action: "stop", expected: "done" }]]);
  await act(async () => root.update(el(ChatGoalSheet, props)));
  await act(async () => root.root.findByProps({ label: "Edit goal" }).props.onPress());
  await check(["Save changes"]);
  await emit("keyboardDidHide", 0);
  width = 568; height = 320;
  await emit("keyboardDidShow", 213);
  await check(["Save changes"]);
  if (platform === "ios") assert.ok(root.root.findByType("Modal").props.supportedOrientations.includes("landscape"));
  if (platform === "android") assert.ok(root.root.findAllByType("TextInput").every(input => input.props.disableFullscreenUI));
  const save = () => root.root.findByProps({ title: "Save changes" }).props;
  await act(async () => root.root.findByProps({ label: "Links" }).props.onChangeText("https://example.org/notes"));
  await act(async () => save().onPress());
  assert.deepEqual(calls, [["chat", { action: "edit", expected: goal.revision, title: goal.title, description: goal.description.trim(), links: [...goal.links, "https://example.org/notes"] }]]);
  await act(async () => root.update(el(ChatGoalSheet, { ...props, goal: { ...goal, revision: "after", status: "paused" } })));
  assert.equal(save().disabled, true);
  confirm = undefined;
  await act(async () => root.root.findByProps({ label: "Back to goal" }).props.onPress());
  assert.equal(root.root.findByProps({ label: "Links" }).props.value, "https://example.org/notes");
  assert.ok(confirm);
  await act(async () => confirm?.());
  await emit("keyboardDidHide", 0);
  await check(["Resume", "Stop"]);
  assert.equal(calls.length, 1);
});
