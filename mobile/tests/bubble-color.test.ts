// Settings › Bubble color: the field, the picker's square, its dot and the swatches show one color.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { create as store } from "zustand";
import type { Appearance } from "../src/link/types";
import { THEMES, themeById } from "../src/ui/themes";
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
    "@/ui": { ColorPicker, Loading: "Loading", Sheet: "Sheet", space: {}, THEMES, useTheme },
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
  await act(async () => tree.findByType(ColorPicker).props.onDragging(true));
  const sheet = tree.find(node => String(node.type) === "Sheet").props;
  assert.equal(sheet.scrollEnabled, false, "a color drag holds the sheet's scroll");
  assert.equal(sheet.scroll, undefined, "without rebuilding the sheet, which would end the drag");
  const bubbles = [...new Set(THEMES.flatMap(theme => [theme.light.bubble, theme.dark.bubble]).map(hex => hex.slice(1).toUpperCase()))];
  const offered = (root: typeof tree) => root.findAll(node => String(node.type) === "Tap").map(node => node.props.accessibilityLabel as string);
  assert.deepEqual(offered(tree), bubbles.map(hex => "Color " + hex), "every theme's light and dark bubble");
  // Elsewhere the picker stops at twelve: Bot Studio offers its recent colors before the suggested ones.
  const capped = await mount(el(ColorPicker, { value: "#000000", swatches: bubbles.map(hex => "#" + hex), onChange() {}, label: "Shell" }));
  t.after(capped.unmount);
  assert.equal(offered(capped.root.root).length, 12);
  await set({ theme: "light", colorTheme: "honey", bubble: "theme" });
  assert.equal(shown(), themeById("honey").light.bubble.toUpperCase());
  await set({ theme: "dark", colorTheme: "honey", bubble: "theme" });
  assert.equal(shown(), themeById("honey").dark.bubble.toUpperCase());
  await set({ theme: "dark", colorTheme: "honey", darkColorTheme: "botkins", bubble: "theme" });
  assert.equal(shown(), themeById("botkins").dark.bubble.toUpperCase());
});
