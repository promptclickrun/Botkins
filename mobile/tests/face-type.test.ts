// Face's type: the spacing follows the size in use, and only large type is set tight.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { createElement as el } from "react";
import { FACE_TYPE, faceTracking } from "../../desktop/src/shared/faceTokens";
import { mount, phoneModule } from "./render-phone";

test("no text under 30 points is set tighter than -0.02 em, at any size a style is drawn", async (t) => {
  const { useFaceType } = phoneModule("../src/features/face/tokens", {
    "expo-font": { useFonts: () => [true] },
    "react-native": { AccessibilityInfo: {}, Platform: { OS: "ios" } },
    "@/ui": {},
    ...Object.fromEntries(["ExtraBold", "Bold", "Medium", "SemiBold"].map((weight) => ["../../../assets/fonts/Gabarito-" + weight + ".ttf", weight])),
  });
  let type: Record<string, { fontSize: number; letterSpacing: number; fontFamily: string; fontWeight?: string; at(size: number, line: number): Record<string, unknown> }> = {};
  const screen = await mount(el(() => { type = useFaceType(); return null; }));
  t.after(screen.unmount);
  for (const [name, style] of Object.entries(type)) {
    const { tracking } = FACE_TYPE[name as keyof typeof FACE_TYPE];
    assert.equal(style.letterSpacing, faceTracking(style.fontSize, tracking), name);
    for (let size = 12; size <= 84; size++) {
      const at = style.at(size, size) as { fontSize: number; letterSpacing: number };
      assert.equal(at.fontSize, size);
      if (size < 30) assert.ok(at.letterSpacing / size >= -0.02 - 1e-9, name + " at " + size);
      // Large type keeps the kit's spacing.
      else assert.equal(at.letterSpacing, size * tracking, name + " at " + size);
    }
    assert.ok(!Object.keys({ ...style }).includes("at"), "a spread style holds only style");
  }
  // The menu: Gabarito's own 600 file, no weight laid over it, about 22 points and nearly unspaced.
  assert.deepEqual([type.menu!.fontFamily, type.menu!.fontWeight, type.menu!.fontSize], ["Gabarito-SemiBold", undefined, 22]);
  assert.ok(type.menu!.letterSpacing <= 0 && type.menu!.letterSpacing >= -0.22);
});

test("a fitted name is spaced for the smallest it shrinks to, since iOS keeps the spacing", async (t) => {
  const { T } = phoneModule("../src/ui/Text", {
    "react-native": { Text: "Text", StyleSheet: { flatten: (styles: unknown[]) => Object.assign({}, ...styles.flat(3).filter(Boolean)) } },
    "./fonts": { NO_MEDIUM: new Set() },
    "./theme": { BODY_FONT: "body", DISPLAY_FONT: "display", useTheme: () => ({ colors: {}, type: { body: {} } }) },
  });
  const spacing = async (props: object) => {
    const screen = await mount(el(T, props, "Gordiehausen"));
    t.after(screen.unmount);
    return Object.assign({}, ...screen.root.root.findByType("Text" as never).props.style.flat(3).filter(Boolean)).letterSpacing as number;
  };
  const title = { fontSize: 32, letterSpacing: faceTracking(32, FACE_TYPE.title.tracking) };
  assert.equal(await spacing({ style: title }), 32 * -0.035, "text that doesn't shrink keeps the kit's");
  const fitted = await spacing({ style: title, fit: true });
  assert.ok(fitted / (32 * 0.6) >= -0.02 - 1e-9 && fitted < 0, String(fitted));
});

test("the bundled Gabarito files are all there, and the computer's Face CSS keeps the same rule", () => {
  for (const weight of ["Medium", "SemiBold", "Bold", "ExtraBold"]) assert.ok(readFileSync(resolve(__dirname, "../assets/fonts/Gabarito-" + weight + ".ttf")).length > 10_000, weight);
  const folder = resolve(__dirname, "../../desktop/src/face");
  const tight: string[] = [];
  for (const file of readdirSync(folder).filter((name) => name.endsWith(".css"))) {
    for (const [, selector, body] of readFileSync(resolve(folder, file), "utf8").matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const em = Number(/letter-spacing:\s*(-[\d.]+)em/.exec(body!)?.[1] ?? 0);
      const size = Number(/font(?:-size)?:[^;]*?(\d+)px/.exec(body!)?.[1] ?? Infinity);
      if (size < 30 && em < -0.02) tight.push(file + " " + selector!.trim().split("\n").at(-1) + " " + size + "px " + em + "em");
    }
  }
  assert.deepEqual(tight, []);
});
