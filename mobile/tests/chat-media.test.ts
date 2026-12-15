import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, type Ref, useImperativeHandle } from "react";
import { inlineOriginal } from "../src/features/artifacts/logic";
import { mount, phoneModule } from "./render-phone";

test("GIF originals bypass the still thumbnail thresholds but not large download consent", () => {
  const mb = 1024 * 1024;
  assert.equal(inlineOriginal(25 * mb, true, true), true);
  assert.equal(inlineOriginal(25 * mb + 1, false, true), false);
  assert.equal(inlineOriginal(4 * mb, true, false), false);
  assert.equal(inlineOriginal(8 * mb, false, false), true);
});

test("GIF autoplay honors Animations, Reduce Motion and visibility but still allows a tap", async t => {
  let reduced = false;
  let animations = true;
  const { GifControl, MediaInView, useGifMotion } = phoneModule("../src/features/chat/GifMedia", {
    "lucide-react-native": { Play: "Play", Pause: "Pause" },
    "expo-image": { Image: "Image" }, "react-native": { View: "View", Pressable: "Pressable" },
    "@/state/useAppActive": { useAppActive: (active: boolean) => active },
    "@/state/prefs": { usePrefs: (select: Function) => select({ avatarAnimations: animations }) },
    "@/ui": { useOnShow: () => true },
    "@/ui/liquid-glass/useReducedMotion": { useReducedMotion: () => reduced },
  });
  function Preview() { return el(GifControl, useGifMotion()); }
  const row = (value: boolean) => el(MediaInView.Provider, { value }, el(Preview));
  const screen = await mount(row(false));
  t.after(screen.unmount);
  const playing = () => screen.root.root.findByType(GifControl).props.play;
  assert.equal(playing(), false);
  await act(async () => screen.root.update(row(true)));
  assert.equal(playing(), true);
  animations = false;
  await act(async () => screen.root.update(row(true)));
  assert.equal(playing(), false, "the in-app switch stops autoplay even with Reduce Motion off");
  await act(async () => screen.root.root.findByProps({ accessibilityLabel: "Play GIF" }).props.onPress());
  assert.equal(playing(), true);
  await act(async () => screen.root.update(row(false)));
  assert.equal(playing(), false);
  animations = true;
  reduced = true;
  await act(async () => screen.root.update(row(true)));
  assert.equal(playing(), false);
  await act(async () => screen.root.root.findByProps({ accessibilityLabel: "Play GIF" }).props.onPress());
  assert.equal(playing(), true);
  await act(async () => screen.root.root.findByProps({ accessibilityLabel: "Pause GIF" }).props.onPress());
  assert.equal(playing(), false);
});

test("the sketch waits for ink, confirms destructive actions and adds only the exported PNG", async t => {
  const added: string[] = [];
  const prompts: string[] = [];
  let cleared = 0, closed = 0;
  const canvas = { save: async () => "file:///sketch.png", clear: async () => { cleared++; } };
  function Sketch({ ref, ...props }: { ref: Ref<typeof canvas> }) {
    useImperativeHandle(ref, () => canvas, []);
    return el("Canvas", props);
  }
  const { SketchSheet } = phoneModule("../src/features/chat/SketchSheet", {
    expo: { requireNativeView: () => Sketch, requireOptionalNativeModule: () => ({}) },
    "react-native": { Platform: { OS: "ios" }, View: "View", Pressable: "Pressable", Modal: "Modal", Alert: { alert: (title: string) => prompts.push(title) } },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({}) }, "./native": {},
    "@/ui": { T: "T", space: {}, radius: {}, useTheme: () => ({ colors: {} }) },
  });
  const screen = await mount(el(SketchSheet, { close: () => closed++, onAdd: (uri: string) => added.push(uri) }));
  t.after(screen.unmount);
  const button = (label: string) => screen.root.root.findByProps({ children: label }).parent!.props;
  assert.equal(button("Add").disabled, true);
  await act(async () => screen.root.root.findByType("Canvas" as never).props.onDrawingChange({ nativeEvent: { hasInk: true } }));
  await act(async () => { button("Clear").onPress(); button("Cancel").onPress(); });
  assert.deepEqual(prompts, ["Clear this sketch?", "Discard this sketch?"]);
  assert.equal(cleared + closed, 0);
  assert.deepEqual(added, []);
  await act(async () => button("Add").onPress());
  assert.deepEqual(added, ["file:///sketch.png"]);
});
