// Settings › Bubble color: the field, the picker's square, its dot and the swatches show one color.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { create as store } from "zustand";
import type { Appearance } from "../src/link/types";
import { themeById } from "../src/ui/themes";
import { mount, phoneModule } from "./render-phone";

test("a theme's color, the default and a theme change show the same in the field and the picker", async t => {
  const settings = store<{ appearance: Partial<Appearance> }>(() => ({ appearance: {} }));
  const phone = { dark: false };
  const useTheme = () => ({ dark: phone.dark, colors: {}, control: {} });
  const gesture = () => ({});
  const { ColorPicker } = phoneModule("../src/ui/ColorPicker", {
    "react-native": { View: "View", StyleSheet: {} },
    "expo-linear-gradient": { LinearGradient: "LinearGradient" },
    "lucide-react-native": { Check: "Check" },
    "react-native-gesture-handler": { GestureDetector: "GestureDetector", usePanGesture: gesture },
    "react-native-reanimated": {
      __esModule: true,
      default: { View: "AnimatedView" },
      useSharedValue: (value: unknown) => require("react").useState(() => ({ value }))[0],
      useAnimatedStyle: (style: () => object) => style(),
    },
    "react-native-worklets": { scheduleOnRN() {} },
    "./Field": { Field: "Field" },
    "./Tap": { Tap: "Tap" },
    "./theme": { radius: {}, space: {}, useTheme },
  });
  const Screen = phoneModule("../src/features/settings/BubbleColor", {
    "expo-router": { router: {}, useLocalSearchParams: () => ({}) },
    "react-native": { View: "View" },
    "@/state/hooks": { useSettings: () => settings() },
    "@/state/link": { api: {}, attempt: async () => {} },
    "@/ui": { ColorPicker, Loading: "Loading", Sheet: "Sheet", space: {}, THEMES: [themeById("botkins"), themeById("honey")], useTheme },
  }).default;
  const set = (appearance: Partial<Appearance>) => act(async () => settings.setState({ appearance }));

  await set({ theme: "light", colorTheme: "botkins", bubble: themeById("botkins").light.bubble });
  const screen = await mount(el(Screen));
  t.after(screen.unmount);
  const tree = screen.root.root;
  /** The hex in the field, after checking that the dot beside it is the same color. */
  const shown = () => {
    const field = tree.find(node => String(node.type) === "Field").props.value as string;
    const dot = tree.find(node => String(node.type) === "AnimatedView" && node.props.accessibilityElementsHidden);
    assert.equal(dot.props.style.at(-1).backgroundColor, field.toLowerCase());
    return field;
  };

  assert.equal(shown(), "#F5DDBD");
  assert.equal(tree.findAll(node => String(node.type) === "Tap").length, 4, "both themes' light and dark bubbles");
  await set({ theme: "light", colorTheme: "honey", bubble: "theme" });
  assert.equal(shown(), themeById("honey").light.bubble.toUpperCase());
  await set({ theme: "dark", colorTheme: "honey", bubble: "theme" });
  assert.equal(shown(), themeById("honey").dark.bubble.toUpperCase());
  await set({ theme: "dark", colorTheme: "honey", darkColorTheme: "botkins", bubble: "theme" });
  assert.equal(shown(), themeById("botkins").dark.bubble.toUpperCase());
});
