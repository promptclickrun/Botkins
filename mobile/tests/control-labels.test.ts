// The words on a button, chip or tab are never cut (DESIGN.md, Type): they get room, then another line.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";
import { layoutBoxes } from "./yoga-layout";

const native = { View: "View", ActivityIndicator: "Spinner", StyleSheet: { hairlineWidth: 0.5, absoluteFill: {} } };
const colors = new Proxy({}, { get: (_, key) => String(key) });
const theme = {
  useTheme: () => ({ colors, dark: false, control: { button: { lg: 54, md: 46, sm: 36 }, chip: 36, segmented: 40 } }),
  radius: { sm: 10, md: 14, pill: 999 }, slopFor: () => 0, space: {}, tint: (color: string) => color,
};
const parts = (glass: boolean) => ({
  "react-native": native, "expo-linear-gradient": { LinearGradient: "View" },
  "@/state/prefs": { usePrefs: (pick: (prefs: object) => unknown) => pick({ backdrop: "clean" }) },
  "./Glass": { Glass: "View", hasGlass: () => glass }, "./Tap": { Tap: "Tap" }, "./theme": theme,
  "./Text": { T: "T", FullTextScale: createContext(false) },
});

test("a button too narrow for its label takes a second line, whole, on glass and off", async (t) => {
  for (const glass of [true, false]) for (const variant of ["primary", "secondary"]) {
    const { Button } = phoneModule("../src/ui/Button", parts(glass));
    const screen = await mount(el("View", { style: { width: 150 } }, el(Button, { title: "Generate avatar", icon: "Icon", variant })));
    t.after(screen.unmount);
    const label = screen.root.root.findByType("T" as never);
    assert.equal(label.props.numberOfLines, undefined);
    const boxes = await layoutBoxes(screen.root.toJSON() as never, 150, 300);
    const words = boxes.find((box) => box.label.includes("Generate avatar"))!;
    const button = boxes.find((box) => box.label.endsWith(":Tap"))!;
    assert.equal(words.height, 44, "two lines");
    assert.ok(button.width <= 150 && button.height >= words.height + 12, "and the button grows around them");
  }
});

test("a chip's label is never cut", async (t) => {
  const { Chip } = phoneModule("../src/ui/Bits", {
    ...parts(false), "react-native-reanimated": { __esModule: true, default: { View: "View" } }, "./Button": {}, "./List": { PlainRows: createContext(false) },
  });
  const screen = await mount(el("View", { style: { width: 120 } }, el(Chip, { label: "Waiting for an answer" })));
  t.after(screen.unmount);
  assert.equal(screen.root.root.findByType("T" as never).props.numberOfLines, undefined);
  const boxes = await layoutBoxes(screen.root.toJSON() as never, 120, 300);
  assert.ok(boxes.every((box) => box.x + box.width <= 120));
});
