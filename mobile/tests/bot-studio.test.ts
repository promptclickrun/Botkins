// Bot Studio's model and page: what a tap picks, one undo step per drag, the way back after
// leaving, and what an older computer is offered. The real Studio and panel, compiled for the phone.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test, type TestContext } from "node:test";
import { act, createElement as el } from "react";
import { zlibSync } from "fflate";
import { maskAlpha, pngAlpha, type Mask } from "../src/data/pngAlpha";
import { editDraft, partAt, recentColors, settleDrag, startDraft, swatchesFor, undoDraft } from "../../desktop/src/shared/botStudio";
import { mount, phoneModule } from "./render-phone";
import { native } from "./studio-stubs";

const load = createRequire(__filename);
(load.extensions as Record<string, (module: { exports: unknown }, file: string) => void>)[".webp"] = (module, file) => {
  module.exports = file;
};
const looks = load("../src/data/botLook") as typeof import("../src/data/botLook");

const eyes = { left: 100, right: 145, y: 117, tx: 0, ty: 0, scale: 1 };
/** A square of a part's layer, solid, in the 256-unit drawing. */
const squares = (...boxes: [number, number, number, number][]) => (part: number, x: number, y: number) => {
  const [left, top, right, bottom] = boxes[part];
  return x >= left && x <= right && y >= top && y <= bottom ? 255 : 0;
};

test("a tap picks the eyes first, then the layer on top, and nothing on bare page", () => {
  const layers = squares([50, 50, 200, 200], [20, 150, 240, 180], [70, 90, 180, 150]);
  assert.equal(partAt(100, 117, eyes, layers), 3, "the left eye");
  assert.equal(partAt(145, 130, eyes, layers), 3, "the right eye");
  assert.equal(partAt(122, 100, eyes, layers), 2, "the faceplate lies on the body");
  assert.equal(partAt(120, 165, eyes, layers), 1, "so does the accent");
  assert.equal(partAt(55, 60, eyes, layers), 0);
  assert.equal(partAt(14, 165, eyes, layers), 1, "a finger just beside a part still finds it");
  assert.equal(partAt(10, 10, eyes, layers), -1);
  assert.equal(partAt(140, 147, { ...eyes, tx: 40, ty: 30 }, layers), 3, "eyes follow the head's placement");
});

test("swatches put the last used first, and a drag is one undo step", () => {
  assert.deepEqual(recentColors(["#1", "#2", "#3"], "#2"), ["#2", "#1", "#3"]);
  assert.equal(recentColors(["#1", "#2", "#3"], "#4").length, 3);
  const swatches = swatchesFor(2, ["#ffe5b7"]);
  assert.equal(swatches[0], "#ffe5b7");
  assert.equal(new Set(swatches).size, swatches.length);
  const same = (a: string, b: string) => a === b;
  let draft = editDraft(startDraft("a"), "a", same);
  assert.equal(draft.past.length, 0);
  draft = settleDrag({ ...draft, look: "c" }, "a", same);
  assert.deepEqual(draft, { look: "c", past: ["a"] });
  assert.deepEqual(undoDraft(draft), { look: "a", past: [] });
  assert.equal(settleDrag(draft, "c", same), draft);
});

/** A PNG of these alphas, one row filtered each way. */
function png(size: number, alpha: (x: number, y: number) => number, depth: 8 | 16 = 8) {
  const channel = depth / 8;
  const stride = size * 4 * channel;
  const rows = Array.from({ length: size }, (_, y) => Uint8Array.from({ length: stride }, (_, i) => {
    const x = Math.floor(i / (4 * channel));
    return Math.floor(i / channel) % 4 === 3 ? alpha(x, y) : (i * 7 + y) % 251;
  }));
  const raw = new Uint8Array(size * (stride + 1));
  rows.forEach((row, y) => {
    const filter = y % 5;
    raw[y * (stride + 1)] = filter;
    row.forEach((value, x) => {
      const left = x >= 4 * channel ? row[x - 4 * channel] : 0;
      const up = y ? rows[y - 1][x] : 0;
      const corner = y && x >= 4 * channel ? rows[y - 1][x - 4 * channel] : 0;
      const p = left + up - corner;
      const [a, b, c] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - corner)];
      const guess = [0, left, up, (left + up) >> 1, a <= b && a <= c ? left : b <= c ? up : corner][filter];
      raw[y * (stride + 1) + 1 + x] = value - guess;
    });
  });
  const chunk = (name: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    new DataView(out.buffer).setUint32(0, data.length);
    out.set([...name].map((char) => char.charCodeAt(0)), 4);
    out.set(data, 8);
    return out;
  };
  const header = new Uint8Array(13);
  new DataView(header.buffer).setUint32(0, size);
  new DataView(header.buffer).setUint32(4, size);
  header.set([depth, 6], 8);
  return Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, ...chunk("IHDR", header), ...chunk("IDAT", zlibSync(raw)), ...chunk("IEND", new Uint8Array())]);
}

test("the alpha of a layer is read back from a PNG, 8 or 16 bits", () => {
  const alpha = (x: number, y: number) => (x * 31 + y * 17) % 256;
  for (const depth of [8, 16] as const) {
    const mask = pngAlpha(png(12, alpha, depth));
    assert.deepEqual([...mask.alpha], Array.from({ length: 144 }, (_, i) => alpha(i % 12, Math.floor(i / 12))), depth + " bits");
  }
  const read = maskAlpha([{ size: 2, alpha: Uint8Array.from([1, 2, 3, 4]) }, null]);
  assert.deepEqual([read(0, 0, 0), read(0, 200, 10), read(0, 10, 200), read(0, 255, 255), read(1, 0, 0)], [1, 2, 3, 4, 0]);
});

/** Solid in a box of the 256-unit drawing, at the phone's mask size. */
const mask = (left: number, top: number, right: number, bottom: number): Mask => ({
  size: 64,
  alpha: Uint8Array.from({ length: 64 * 64 }, (_, i) => {
    const [x, y] = [(i % 64) * 4, Math.floor(i / 64) * 4];
    return x >= left && x <= right && y >= top && y <= bottom ? 255 : 0;
  }),
});

function studio(t: TestContext, { advanced = true, head = "orbit" } = {}) {
  const toasts: unknown[][] = [];
  const saves: unknown[] = [];
  let closed = 0;
  const surroundings = {
    ...native(toasts),
    "@/data/botLook": looks,
    "@/data/downloadedFaces": { useFaces: () => new Map() },
    "@/state/avatarGenerator": { useAvatarGenerator: () => ({ hostId: "mac", available: true, canRefine: true, yours: [] }) },
  };
  const panel = phoneModule("../src/features/bots/StudioPanel", { ...surroundings, "./ColorSliders": { ColorSliders: "ColorSliders" } });
  const { Studio } = phoneModule("../src/features/bots/BotStudio", {
    ...surroundings,
    "./GenerateAvatar": phoneModule("../src/features/bots/GenerateAvatar", surroundings),
    "./StudioPanel": panel,
    "./partMasks": { partMasks: async () => [mask(40, 40, 220, 220), mask(10, 180, 250, 210), mask(70, 90, 190, 160)] },
  });
  const saved = { head, palette: "original" };
  const props = { saved, options: { advanced, capabilities: advanced ? ["looks-v2"] : [] }, save: (look: unknown) => saves.push(look), close: () => closed++, discard: (draft: unknown) => toasts.push(["discard", draft]) };
  return { toasts, saves, saved, closed: () => closed, mountIt: async (more: object = {}) => {
    const screen = await mount(el(Studio, { ...props, ...more }));
    let gone = false;
    t.after(() => (gone ? undefined : screen.unmount()));
    const root = screen.root.root;
    return {
      root,
      leave: () => ((gone = true), screen.unmount()),
      /** The look on the big bot. */
      look: () => root.findAll((node) => node.type === ("BotAvatar" as never) && !!node.props.animated)[0].props.look,
      press: (props: object) => act(async () => root.findByProps(props).props.onPress()),
      tap: (x: number, y: number) => act(async () => {
        const preview = root.findAll((node) => node.type === ("Pressable" as never) && /, preview$/.test(node.props.accessibilityLabel))[0];
        const size = preview.props.style.width;
        preview.props.onPress({ nativeEvent: { locationX: (x / 256) * size, locationY: (y / 256) * size } });
      }),
      open: () => root.findAll((node) => node.type === ("Tap" as never) && node.props.accessibilityRole === "radio" && node.props.accessibilityState.selected && / color, /.test(node.props.accessibilityLabel)).map((node) => node.props.accessibilityLabel.split(" ")[0]),
    };
  } };
}

test("tapping a part of the bot opens that part's color", async (t) => {
  const s = studio(t);
  const page = await s.mountIt();
  assert.deepEqual(page.open(), [], "it opens on the ready-made sets");
  await page.tap(50, 60);
  assert.deepEqual(page.open(), ["Body"]);
  await page.tap(100, 117);
  assert.deepEqual(page.open(), ["Eyes"]);
  await page.tap(130, 195);
  assert.deepEqual(page.open(), ["Accent"]);
  await page.tap(5, 5);
  assert.deepEqual(page.open(), ["Accent"], "bare page changes nothing");
});

test("beside the bot on an unfolded Duo, Generate avatar has room for its whole label", async (t) => {
  const { root } = await studio(t).mountIt();
  // The stage as it is there: 376 points wide, and too short to put the name under the bot.
  const stage = root.findAll((node) => node.type === ("View" as never) && !!node.props.onLayout && node.props.style?.overflow === "hidden")[0];
  await act(async () => stage.props.onLayout({ nativeEvent: { layout: { width: 376, height: 230 } } }));
  const button = root.findByProps({ title: "Generate avatar" });
  let beside = button.parent!;
  while (beside.props.style?.maxWidth === undefined) beside = beside.parent!;
  // 40 of padding, an icon and its gap, and about 130 for the words at the usual text size, in 16 of margins.
  assert.ok(beside.props.style.maxWidth >= 16 + 40 + 27 + 130, String(beside.props.style.maxWidth));
  assert.ok(beside.props.style.maxWidth + 116 + 12 <= 376, "and the bot keeps its smallest size");
});

test("a character without a layer doesn't offer that part", async (t) => {
  // A downloaded face with no accent layer.
  const id = "face-" + "a".repeat(64);
  const faces = load("../src/data/downloadedFaces") as typeof import("../src/data/downloadedFaces");
  faces.setFaces([{ head: { id, name: "Plain", left: 100, right: 145, y: 117, tx: 0, ty: 0, scale: 1, ink: "#000000", shell: "#808080", own: ["#808080", "#808080", "#ffffff", "#000000"] }, image: { uri: "a" }, layers: { shell: { uri: "s" }, accent: null, paper: { uri: "p" }, shade: null, rest: null } }]);
  t.after(() => faces.setFaces([]));
  const page = await studio(t, { head: id }).mountIt();
  await page.tap(50, 60);
  const parts = page.root.findAll((node) => node.type === ("Tap" as never) && / color, /.test(node.props.accessibilityLabel)).map((node) => node.props.accessibilityLabel.split(" ")[0]);
  assert.deepEqual(parts, ["Body", "Face", "Eyes"]);
});

test("a tap on a face this phone hasn't downloaded reads the face drawn in its place", async (t) => {
  const page = await studio(t, { head: "face-" + "b".repeat(64) }).mountIt();
  await page.tap(50, 60);
  assert.deepEqual(page.open(), ["Body"]);
});

test("a color drag is one undo step, and Undo takes back every step", async (t) => {
  const s = studio(t);
  const page = await s.mountIt();
  const undo = () => page.root.findByProps({ label: "Undo" });
  assert.equal(undo().props.disabled, true);
  await page.tap(50, 60);
  const sliders = () => page.root.findByType("ColorSliders" as never).props;
  await act(async () => sliders().onStart());
  for (const hex of ["#110000", "#220000", "#330000"]) await act(async () => sliders().onChange(hex));
  await act(async () => sliders().onEnd("#330000"));
  assert.equal(page.look().palette, "custom");
  assert.equal(page.look().colors[0], "#330000");
  await page.press({ accessibilityLabel: "Body color D9463E" });
  assert.equal(page.look().colors[0], "#d9463e");
  await page.press({ label: "Undo" });
  assert.equal(page.look().colors[0], "#330000");
  await page.press({ label: "Undo" });
  assert.deepEqual(page.look(), s.saved);
  assert.equal(undo().props.disabled, true);
  assert.equal(page.root.findByProps({ title: "Save" }).props.disabled, true, "back where it began");
});

test("leaving with an unsaved look offers it back; saving or leaving it unchanged doesn't", async (t) => {
  const untouched = studio(t);
  const first = await untouched.mountIt();
  await first.press({ title: "Cancel" });
  assert.equal(untouched.closed(), 1);
  await first.leave();
  assert.deepEqual(untouched.toasts, []);

  const changed = studio(t);
  const second = await changed.mountIt();
  await second.press({ title: "Shuffle" });
  const shuffled = second.look();
  await second.leave();
  assert.deepEqual(changed.toasts, [["discard", { look: shuffled, past: [changed.saved] }]]);

  const restored = studio(t);
  const third = await restored.mountIt({ restored: { look: shuffled, past: [restored.saved] } });
  assert.deepEqual(third.look(), shuffled, "it comes back as it was left");
  await third.press({ title: "Save" });
  await third.leave();
  assert.deepEqual(restored.saves, [shuffled]);
  assert.deepEqual(restored.toasts, []);
});

test("a look that didn't save is still offered back", async (t) => {
  const s = studio(t);
  const page = await s.mountIt({ save: async () => false });
  await page.press({ title: "Shuffle" });
  await page.press({ title: "Save" });
  await page.leave();
  assert.equal(s.toasts.length, 1);
});

test("an older computer is offered characters and ready-made colors only", async (t) => {
  const s = studio(t, { advanced: false });
  const page = await s.mountIt();
  const tabs = page.root.findByType("Segmented" as never).props.options.map((option: { label: string }) => option.label);
  assert.deepEqual(tabs, ["Character", "Colors"]);
  await page.tap(50, 60);
  assert.deepEqual(page.open(), []);
  assert.equal(page.root.findAll((node) => /^Body color/.test(node.props.accessibilityLabel)).length, 0);
  assert.ok(page.root.findAll((node) => node.props.children === "Update Botkins on your computer for eyes and your own colors").length);
  assert.equal(page.root.findAllByProps({ accessibilityLabel: "Midnight" }).length, 0, "templates need looks-v2");
});

/** The Bot Studio screen around a stand-in Studio: what it does with a Save. */
async function screen(t: TestContext) {
  let finish!: (ok: boolean) => void;
  let focused = true;
  let backs = 0;
  const surroundings = {
    ...native(),
    "expo-router": { router: { back: () => backs++ }, useLocalSearchParams: () => ({ id: "bot-1" }), useNavigation: () => ({ isFocused: () => focused }) },
    "@/data/botLook": looks,
    "@/state/hooks": { useBot: () => ({ id: "bot-1", name: "Mira" }), usePart: () => undefined },
    "@/state/link": { api: { "link.setLook": () => new Promise<void>((resolve, reject) => (finish = (ok) => (ok ? resolve() : reject(Error("offline"))))) }, attempt: async (work: Promise<unknown>) => work.catch(() => undefined) },
  };
  const module = phoneModule("../src/features/bots/BotStudio", {
    ...surroundings,
    "./GenerateAvatar": { useGenerateAvatar: () => ({ shown: false }), generatedArt: () => null },
    "@/state/avatarGenerator": { useAvatarGenerator: () => ({ yours: [] }) },
    "./StudioPanel": { StudioPanel: "StudioPanel", TARGET: 44 },
    "./partMasks": {},
  });
  const page = await mount(el(module.default));
  t.after(() => page.unmount());
  const root = page.root.root;
  const button = (title: string) => root.findByProps({ title });
  return {
    button,
    press: (title: string) => act(async () => button(title).props.onPress()),
    answer: (ok: boolean) => act(async () => finish(ok)),
    blur: () => (focused = false),
    backs: () => backs,
  };
}

test("nothing leaves during a Save, and a failed one keeps the look", async (t) => {
  const s = await screen(t);
  await s.press("Shuffle");
  await s.press("Save");
  assert.equal(s.button("Cancel").props.disabled, true);
  await s.press("Cancel");
  assert.equal(s.backs(), 0);
  await s.answer(false);
  assert.equal(s.button("Cancel").props.disabled, false);
  assert.equal(s.button("Save").props.disabled, false, "the look is still there to save");
  await s.press("Save");
  await s.answer(true);
  assert.equal(s.backs(), 1);
});

test("a Save that ends behind another page doesn't close that page", async (t) => {
  const s = await screen(t);
  await s.press("Shuffle");
  await s.press("Save");
  s.blur();
  await s.answer(true);
  assert.equal(s.backs(), 0);
});

test("only an edited color code counts, a new color drops it, and Save takes a valid one", async (t) => {
  const s = studio(t);
  const page = await s.mountIt();
  await page.tap(50, 60);
  const code = () => page.root.findByType("TextInput" as never).props;
  const type = (text: string) => act(async () => code().onChangeText(text));
  const save = () => page.root.findByProps({ title: "Save" });
  // Focus, pick a swatch, Done: the old color doesn't come back.
  await act(async () => code().onFocus?.());
  await page.press({ accessibilityLabel: "Body color D9463E" });
  await act(async () => code().onEndEditing());
  assert.equal(page.look().colors[0], "#d9463e");
  await type("#123456");
  await page.press({ accessibilityLabel: "Body color E8743B" });
  assert.equal(code().value, "#E8743B", "what was typed over the old color is gone");
  await act(async () => code().onEndEditing());
  assert.equal(page.look().colors[0], "#e8743b");
  await type("#12");
  await act(async () => save().props.onPress());
  assert.equal((s.saves.at(-1) as { colors: string[] }).colors[0], "#e8743b", "half a code changes nothing");
  await type("#ABCDEF");
  await act(async () => save().props.onPress());
  assert.equal((s.saves.at(-1) as { colors: string[] }).colors[0], "#abcdef");
  assert.equal(page.look().colors[0], "#abcdef");
});

// From the fix for a color drag closing the sheet: the bubble color keeps the picker in a sheet.
test("a color drag holds the bubble sheet still without rebuilding it, which would end the drag", async t => {
  const Bubble = phoneModule("../src/features/bots/BotBubbleColor", {
    "expo-router": { router: {}, useLocalSearchParams: () => ({ id: "quill" }) },
    "react-native": { View: "View", StyleSheet: {} },
    "lucide-react-native": { Check: "Check" },
    "@/state/hooks": { useBot: () => ({ id: "quill", name: "Quill" }) },
    "@/state/link": { api: {}, attempt: async () => {} },
    "@/state/prefs": { usePrefs: () => undefined },
    "@/state/store": { useApp: () => true },
    "@/ui": { BotAvatar: "BotAvatar", ColorPicker: "ColorPicker", EmptyState: "EmptyState", Group: "Group", Loading: "Loading", radius: {}, Row: "Row", Sheet: "Sheet", space: {}, T: "T", Tap: "Tap", useTheme: () => ({ colors: {} }) },
  }).default;
  const screen = await mount(el(Bubble));
  t.after(screen.unmount);
  const tree = screen.root.root;
  await act(async () => tree.findByType("ColorPicker").props.onDragging(true));
  const sheet = tree.findByType("Sheet").props;
  assert.equal(sheet.scrollEnabled, false);
  assert.equal(sheet.scroll, undefined);
});
