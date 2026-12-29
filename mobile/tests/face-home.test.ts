// Face Home on the phone (src/features/face/FaceHome.tsx): the roster keeps the person's order and
// each bot's band color, a tap opens that bot's Main chat, a hold opens its profile, and the menu
// button opens the five places. What moves is in face-roster.test.ts and face-flight.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, Fragment, useEffect, useImperativeHandle, useState } from "react";
import { contrast, FACE_BANDS, faceColors, FACE_MOTION, faceStatus } from "../../desktop/src/shared/face";
import { countAttention } from "../../desktop/src/shared/faceAttention";
import { create } from "zustand";
import { bottom, faceLayout } from "../src/features/face/layout/geometry";
import { firstShown, homePlan } from "../src/features/face/layout/homePlan";
import { type Insets, type NativeFoldState, type Rect, shapeOf } from "../src/ui/shape";
import type { WindowBox } from "../src/ui/duoLayout";
import { mount, phoneModule } from "./render-phone";

const bots = [
  { id: "a", name: "Glory", role: "Coding partner", look: { head: "mallow", palette: "original" } },
  { id: "b", name: "Orbit", look: { head: "orbit", palette: "original" } },
  { id: "c", name: "Clover", look: { head: "clover", palette: "original" } },
];

function windowOf(width: number, height: number, more: Partial<Insets> = {}, hinge?: Rect): WindowBox {
  const insets = { top: 0, right: 0, bottom: 0, left: 0, ...more };
  const native = { hinge: hinge ? "partial" : "open", fold: hinge ?? null, window: { width, height } } as NativeFoldState;
  return { width, height, insets, shape: shapeOf({ width, height, insets, native }) };
}

type Options = { bots?: { id: string; name: string; role?: string; look: { head: string; palette: string } }[]; font?: boolean; fontScale?: number; rtl?: boolean; more?: boolean; dark?: boolean; left?: string; motion?: boolean; window?: WindowBox;
  /** The real RosterWindow, with a screen reader on so that every band is mounted. */ roster?: boolean };
function load(options: Options = {}) {
  const calls: string[] = [];
  /** The bots so far, the ones scrolled out of the window, and whether a band is flying into its chat. */
  const now = create(() => ({ bots: options.bots ?? bots, gone: [] as string[], opening: false }));
  const reader = !!options.left;
  /** Every scroll the app asked for, and how tall what it scrolled is. */
  const scrolled: { y: number; height: number }[] = [];
  const useWindow = create(() => ({ box: options.window ?? windowOf(390, 844, { top: 47, bottom: 34 }) }));
  const useFaceWindow = () => useWindow((state) => state.box);
  const passthrough = (name: string) => (props: Record<string, unknown>) => el(name, props, props.children as never);
  const focus: unknown[] = [];
  const chain = { delay: () => chain, duration: () => chain, easing: () => chain };
  const animated = { __esModule: true, default: { View: passthrough("AnimatedView") }, FadeInDown: chain, Easing: { bezier: () => (t: number) => t },
    useAnimatedStyle: (style: () => object) => style(), useSharedValue: (value: number) => useState({ value })[0], withTiming: (value: number) => value };
  const native = {
    View: passthrough("View"), I18nManager: { isRTL: options.rtl ?? false },
    ScrollView: (props: Record<string, unknown>) => {
      useImperativeHandle(props.ref as never, () => ({ scrollTo: ({ y }: { y: number }) => scrolled.push({ y, height: (props.contentContainerStyle as { height: number }).height }) }));
      return el("ScrollView", props, props.children as never);
    },
    AccessibilityInfo: { sendAccessibilityEvent: (_: unknown, what: string) => focus.push(what), isScreenReaderEnabled: async () => true, addEventListener: () => ({ remove() {} }) },
    useWindowDimensions: () => ({ width: 390, height: 844, fontScale: options.fontScale ?? 1 }),
  };
  const reveals = new Set<(id: string) => boolean>();
  const real = options.roster && phoneModule("../src/features/face/RosterWindow", {
    "@/ui/EdgeFree": { EdgeFree: ({ children }: { children: unknown }) => children },
    "react-native": native, "react-native-reanimated": animated,
    "@/ui": { FaceViewport: ({ style, children }: { style: unknown; children: (handlers: object) => never }) => el("Viewport", { style }, children({ onScroll() {}, onContentSizeChange() {} })) },
    "./FaceFlight": { away: { value: 0 }, useFlight: () => null, useFlightReveal: (run: (id: string) => boolean) => useEffect(() => { reveals.add(run); return () => void reveals.delete(run); }, [run]) },
  });
  const { default: FaceHome, fitName, nameUnder } = phoneModule("../src/features/face/FaceHome", {
    "../../../assets/fonts/Gabarito-ExtraBold.ttf": 1,
    "expo-font": { useFonts: () => [options.font ?? true] },
    "expo-router": {
      Stack: { Screen: "Stack.Screen" },
      router: { push: (path: string | object) => calls.push("push " + (typeof path === "string" ? path : JSON.stringify(path))) },
      useFocusEffect: (run: () => (() => void) | void) => useEffect(run, [run]),
    },
    "lucide-react-native": { Menu: "MenuIcon" },
    "react-native": native, "react-native-reanimated": animated,
    "./layout/useFaceWindow": { useFaceWindow },
    "@/features/home/homeBot": { homeBots: (list: typeof bots) => list },
    "@/features/home/useWorkAccess": { useWorkAccess: () => ({}) },
    "@/state/hooks": { useBots: () => now((s) => s.bots), useChats: () => [], useBotActivity: (id: string) => (id === "c" ? "working" : "idle") },
    "@/state/prefs": { setPrefs: (patch: { homeBot: string }) => calls.push("home " + patch.homeBot) },
    "@/data/botLook": { lookOf: (bot: { look: unknown }) => bot.look, colorOf: () => "#888888" },
    "@/ui": {
      T: "T", useMotion: () => options.motion ?? false, useTheme: () => ({ colors: { canvas: "#fff" }, dark: options.dark ?? false }),
      IconButton: "IconButton", Tap: passthrough("Tap"), haptic: { tap: () => {} },
    },
    "./useFaceAttention": { useAttentionCount: (id: string) => countAttention(id === "b" ? [{ group: "answer" }, { group: "answer" }] : []) },
    "./FaceMenu": { FACE_FONT: "Gabarito-ExtraBold" },
    "./BandFace": { BandFace: "BandFace" },
    "./FaceFlight": {
      openingChat: () => now.getState().opening,
      flyToChat: ({ bot, go }: { bot: { id: string }; go: () => void }) => { calls.push("fly " + bot.id); go(); },
      revealBand: (id: string) => { calls.push("reveal " + id); for (const reveal of [...reveals]) reveal(id); }, takeLeft: () => { const id = options.left; options.left = undefined; return id; }, useFlightBand: () => {},
    },
    "./RosterWindow": real || {
      useScreenReader: () => !!options.left || reader,
      RosterWindow: ({ cells, render }: { cells: { id: string }[]; render: (cell: unknown, near: boolean) => never }) => {
        const gone = now((s) => s.gone);
        return el("Roster", { cells }, cells.filter((cell) => !gone.includes(cell.id)).map((cell) => el(Fragment, { key: cell.id }, render(cell, true))));
      },
    },
    "./tokens": { useMoreContrast: () => options.more ?? false },
  });
  return { now, FaceHome, calls, focus, fitName, nameUnder, scrolled, fold: (next: WindowBox) => act(async () => useWindow.setState({ box: next })) };
}

test("Face Home shows the team in order, in each bot's band, with one face and one state each", async (t) => {
  const { FaceHome } = load();
  const screen = await mount(el(FaceHome));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const taps = tree.findAllByType("Tap" as never);
  const working = faceStatus("working", 0, undefined, 0).label;
  assert.deepEqual(taps.map((tap) => tap.props.accessibilityLabel), ["Glory, Coding partner, Free", "Orbit, 2 new answers", "Clover, " + working]);
  assert.equal(taps[0].props.style.backgroundColor, faceColors({ head: "mallow", palette: "original" }, "#888888").fill);
  assert.notEqual(taps[0].props.style.backgroundColor, taps[1].props.style.backgroundColor);
  assert.deepEqual(tree.findAllByType("BandFace" as never).map((face) => face.props.state), ["idle", "idle", "working"]);
});

test("holding a band opens that bot's profile, and a screen reader opens it without the hold", async (t) => {
  const { FaceHome, calls } = load();
  const screen = await mount(el(FaceHome));
  t.after(screen.unmount);
  const taps = screen.root.root.findAllByType("Tap" as never);
  const profile = (id: string) => "push " + JSON.stringify({ pathname: "/face-profile", params: { bot: id, from: "home" } });
  await act(async () => taps[1].props.onLongPress());
  assert.deepEqual(calls, [profile("b")]);
  for (const tap of taps) {
    assert.equal(tap.props.delayLongPress, FACE_MOTION.hold);
    assert.match(tap.props.accessibilityHint, /Hold for the bot profile/);
    assert.deepEqual(tap.props.accessibilityActions, [{ name: "profile", label: "Open profile" }]);
  }
  await act(async () => taps[2].props.onAccessibilityAction({ nativeEvent: { actionName: "profile" } }));
  assert.deepEqual(calls, [profile("b"), profile("c")]);
});

test("a band already flying into its chat ignores a hold", async (t) => {
  const { FaceHome, calls, now } = load();
  const screen = await mount(el(FaceHome));
  t.after(screen.unmount);
  const tap = () => screen.root.root.findAllByType("Tap" as never)[1].props;
  now.setState({ opening: true });
  await act(async () => tap().onLongPress());
  await act(async () => tap().onAccessibilityAction({ nativeEvent: { actionName: "profile" } }));
  assert.deepEqual(calls, []);
  now.setState({ opening: false });
  await act(async () => tap().onLongPress());
  assert.equal(calls.length, 1);
});

test("the bands rise in once, when the first bots arrive, and never again when one is mounted later", async (t) => {
  const { FaceHome, now } = load({ motion: true, bots: [] });
  const screen = await mount(el(FaceHome));
  t.after(screen.unmount);
  const rising = () => screen.root.root.findAllByType("AnimatedView" as never).filter((view) => "entering" in view.props).map((view) => !!view.props.entering);
  assert.deepEqual(rising(), []);
  await act(async () => now.setState({ bots }));
  assert.deepEqual(rising(), [true, true, true], "the bots loaded after Home was drawn");
  await act(async () => now.setState({ gone: ["a"] }));
  assert.deepEqual(rising(), [true, true], "the end of the arrival cuts nothing short");
  await act(async () => now.setState({ gone: [] }));
  assert.deepEqual(rising(), [false, true, true], "scrolled back to, it is simply there");
  await act(async () => now.setState({ bots: [...bots, { ...bots[0]!, id: "d", name: "Dune" }] }));
  assert.deepEqual(rising(), [false, true, true, false]);

  const still = await mount(el(load({ motion: false }).FaceHome));
  t.after(still.unmount);
  assert.ok(still.root.root.findAllByType("AnimatedView" as never).every((view) => !view.props.entering), "Reduce Motion");
});

test("tapping a band flies into that bot's Main chat", async (t) => {
  const { FaceHome, calls } = load();
  const screen = await mount(el(FaceHome));
  t.after(screen.unmount);
  const taps = screen.root.root.findAllByType("Tap" as never);
  await act(async () => taps[1].props.onPress());
  assert.deepEqual(calls, ["fly b", "home b", "push /main"]);
});

test("text on a band is at full strength, and as strong as it can be with more contrast", async (t) => {
  for (const more of [false, true]) {
    const { FaceHome } = load({ more });
    const screen = await mount(el(FaceHome));
    t.after(screen.unmount);
    const { fill } = faceColors({ head: "mallow", palette: "original" }, "#888888");
    const words = screen.root.root.findAllByType("T" as never).slice(0, 2);
    for (const word of words) {
      assert.equal(word.props.style.opacity, undefined);
      assert.ok(contrast(word.props.style.color, fill) >= (more ? 7 : 4.5));
    }
  }
});

test("larger type makes the bands taller and the roster scroll, and a long name stays inside its room", () => {
  const { fitName } = load();
  const plan = (count: number, width: number, height: number, scale = 1, rtl = false) => {
    const box = windowOf(width, height);
    return homePlan(Array.from({ length: count }, (_, i) => "b" + i), faceLayout(box, undefined, rtl), { width, height }, scale, rtl).areas[0]!;
  };
  const large = plan(6, 390, 600, 2);
  assert.equal(Math.round(plan(6, 390, 844).height), 844);
  assert.ok(large.height > 600 && large.cells.every((cell) => cell.paint.height >= 160));
  assert.deepEqual(plan(6, 390, 600, 3), large, "bands and names stop growing at the same type size");
  assert.deepEqual(plan(100, 390, 844).cells.map((cell) => cell.id), Array.from({ length: 100 }, (_, i) => "b" + i));
  // A field of bands reads from the right in right-to-left text.
  const [first, second] = plan(6, 860, 400, 1, true).cells;
  assert.ok(first!.paint.x > second!.paint.x);
  assert.equal(fitName("Proof", 40, 300, 1), 40);
  assert.equal(fitName("Proof", 40, 300, 2), 80);
  assert.ok(fitName("Donaudampfschifffahrt", 40, 200, 2) < 20);
});

test("a band breaks a name between words only: one word keeps to one line and shrinks", async (t) => {
  const names = ["Al", "Gordiehausen", "Mary Jane", "Donaudampfschifffahrtsgesellschaft", "Donaudampfschifffahrtsgesellschaft Kapitän", "阿尔法机器人助手"];
  const { FaceHome } = load({ bots: names.map((name, i) => ({ ...bots[0]!, id: "n" + i, name })), window: windowOf(390, 1600) });
  const screen = await mount(el(FaceHome));
  t.after(screen.unmount);
  const drawn = screen.root.root.findAllByType("T" as never).filter((node) => names.includes(node.props.children));
  assert.deepEqual(drawn.map((node) => [node.props.children, node.props.numberOfLines]), names.map((name, i) => [name, i === 2 || i === 5 ? 2 : 1]));
  assert.ok(drawn.every((node) => node.props.adjustsFontSizeToFit && node.props.minimumFontScale === 0.6));
});

test("coming back from a chat shows its band and puts a screen reader on it", async (t) => {
  const { FaceHome, calls, focus } = load({ left: "b" });
  const screen = await mount(el(FaceHome), { createNodeMock: () => ({}) } as never);
  t.after(screen.unmount);
  assert.deepEqual(calls, ["reveal b"]);
  assert.deepEqual(focus, ["focus"]);
});

const team = Array.from({ length: 14 }, (_, i) => ({ id: "b" + i, name: "Bot " + i, look: { head: "mallow", palette: "original" } }));
const cover = windowOf(466, 678, { right: 84 }), openWide = windowOf(951, 669, { right: 84 });
const book = windowOf(951, 669, { right: 84 }, { x: 465, y: 0, width: 21, height: 669 });
const table = windowOf(669, 951, {}, { x: 0, y: 465, width: 669, height: 21 });

test("folding keeps every bot, its order and the reader's place, and opens nothing", async (t) => {
  const { FaceHome, calls, scrolled, fold } = load({ bots: team, window: cover, roster: true });
  const screen = await mount(el(FaceHome));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const names = () => tree.findAllByType("Tap" as never).map((tap) => tap.props.accessibilityLabel.split(",")[0]);
  const list = tree.findAllByType("ScrollView" as never).find((node) => node.props.scrollEnabled)!;
  await act(async () => list.props.onScroll({ nativeEvent: { contentOffset: { y: 420 } } }));
  for (const posture of [windowOf(678, 466, { right: 84 }), book, table, windowOf(669, 951), openWide, cover]) {
    await fold(posture);
    assert.deepEqual(names(), team.map((bot) => bot.name));
  }
  assert.ok(Math.abs(scrolled.at(-1)!.y - 420) < 160, "back on the cover it shows the same bot first, at " + scrolled.at(-1)!.y);
  assert.deepEqual(calls, [], "folding is not navigation");
});

test("with two parts, coming back scrolls the one holding that bot, and a fold keeps the first bot on show", async (t) => {
  const plan = (box: WindowBox) => homePlan(team.map((bot) => bot.id), faceLayout(box), { width: box.width, height: box.height }).areas;
  const { FaceHome, calls, scrolled, fold } = load({ bots: team, window: book, roster: true, left: "b9" });
  const screen = await mount(el(FaceHome));
  t.after(screen.unmount);
  const tree = screen.root.root;
  assert.deepEqual(tree.findAllByType("Viewport" as never).map((part) => [part.props.style.left, part.props.style.width]), plan(book).map((part) => [part.frame.x, part.frame.width]));
  assert.deepEqual(calls, ["reveal b9"]);
  const [hero, others] = plan(book);
  const nine = others!.cells.find((cell) => cell.id === "b9")!.paint;
  assert.equal(scrolled.length, 1, "the primary's page stays still");
  const [{ y, height }] = scrolled as [{ y: number; height: number }];
  assert.ok(Math.abs(height - others!.height) < 1 && Math.abs(height - hero!.height) > 1);
  assert.ok(nine.y >= y && bottom(nine) <= y + others!.frame.height, "b9 is all on show");

  const anchor = firstShown(others!, y)!;
  assert.notEqual(anchor, "b1");
  for (const posture of [table, cover, windowOf(669, 951), book, table, book]) {
    await fold(posture);
    const part = plan(posture).at(-1)!, at = scrolled.at(-1)!;
    assert.ok(Math.abs(at.height - part.height) < 1, "the scrolling part is the one that moved");
    const paint = part.cells.find((cell) => cell.id === anchor)!.paint;
    assert.ok(Math.abs(at.y - Math.min(paint.y, part.height - part.frame.height)) < 1, anchor + " is first again, as far as the list goes");
  }
  assert.deepEqual(calls, ["reveal b9"], "folding is not navigation");
});

test("beside a rail the icons are on the bands and take dark ink, also in dark mode and after a fold", async (t) => {
  const { FaceHome, fold } = load({ bots: team, window: windowOf(669, 951), dark: true });
  const screen = await mount(el(FaceHome));
  t.after(screen.unmount);
  const ink = () => screen.root.root.findAllByType("Stack.Screen" as never).map((node) => node.props.options.statusBarStyle);
  for (const posture of [openWide, cover, windowOf(466, 678, { left: 84 }), windowOf(669, 951)]) {
    await fold(posture);
    assert.deepEqual(ink(), ["dark"]);
  }
});

test("dark ink reads on every color a band can have, so no scroll position needs another", () => {
  const hex = (h: number, s: number) => {
    const f = (n: number) => { const k = (n + h / 30) % 12; return Math.round(255 * (0.4 - s * 0.4 * Math.max(-1, Math.min(k - 3, 9 - k, 1)))).toString(16).padStart(2, "0"); };
    return "#" + f(0) + f(8) + f(4);
  };
  const fills = Object.keys(FACE_BANDS).map((head) => faceColors({ head, palette: "original" }, "#000000").fill);
  for (let hue = 0; hue < 360; hue += 2) for (const s of [0, 0.2, 0.6, 1]) fills.push(faceColors({ head: "mallow", palette: "custom" }, hex(hue, s)).fill);
  for (const fill of fills) assert.ok(contrast(fill, "#000000") >= 4.5, fill);
});

test("beside a rail only the color goes under it: faces, names and Menu stay where they were", () => {
  const postures: [string, ReturnType<typeof windowOf>][] = [
    ["cover right", windowOf(466, 678, { right: 84 })], ["cover left", windowOf(466, 678, { left: 84 })],
    ["short", windowOf(678, 466, { right: 84 })], ["open right", windowOf(951, 669, { right: 84 })], ["open left", windowOf(951, 669, { left: 84 })],
    ["book", book], ["upright", windowOf(669, 951, { right: 84 })],
  ];
  for (const [name, box] of postures) for (const rtl of [false, true]) for (const count of [1, 2, 4, 6, 14]) {
    const ids = Array.from({ length: count }, (_, i) => "b" + i);
    const plan = homePlan(ids, faceLayout(box, undefined, rtl), { width: box.width, height: box.height }, 1, rtl);
    const usable = faceLayout(box, undefined, rtl).usable;
    const cells = plan.areas.flatMap((part) => part.cells.map((cell) => ({ part,
      paint: { ...cell.paint, x: cell.paint.x + part.frame.x }, safe: { ...cell.safe, x: cell.safe.x + part.frame.x } })));
    const said = name + (rtl ? " rtl " : " ") + count;
    // Nothing that is read or drawn over the color leaves the safe part.
    for (const { safe } of cells) assert.ok(safe.x >= usable.x - 0.5 && safe.x + safe.width <= usable.x + usable.width + 0.5, said + " safe");
    // Some band reaches each edge of the window, and at the top of the strip there is color.
    assert.ok(cells.some(({ paint }) => paint.x <= 0.5), said + " left");
    assert.ok(cells.some(({ paint }) => paint.x + paint.width >= box.width - 0.5), said + " right");
    const stripX = box.shape.rail === "left" ? 40 : box.width - 40;
    for (const y of [1, 120, 230]) assert.ok(cells.some(({ part, paint }) => paint.x <= stripX && paint.x + paint.width >= stripX && part.frame.y + paint.y <= y && part.frame.y + paint.y + paint.height >= y), said + " color under the icons at " + y);
    // The bands fill to the bottom, with one bot or a few.
    assert.ok(cells.some(({ part, paint }) => part.frame.y + paint.y + paint.height >= box.height - 0.5), said + " bottom");
    assert.ok(plan.menu.x >= usable.x && plan.menu.x + 48 <= usable.x + usable.width, said + " menu");
  }
});

test("in right-to-left text the same arrangement is read from the other side, mirrored once", async (t) => {
  const { FaceHome } = load({ bots: team.slice(0, 6), window: book, roster: true, rtl: true });
  const screen = await mount(el(FaceHome));
  t.after(screen.unmount);
  const parts = screen.root.root.findAllByType("Viewport" as never).map((part) => part.props.style);
  // `left` is mirrored by the system: 0 there is the page that ends at the window's right edge, under the rail.
  assert.deepEqual(parts.map((style) => [style.left, style.width]), [[0, 465], [486, 465]]);
});

test("the menu button opens the five places and closes again", async (t) => {
  const { FaceHome } = load();
  const screen = await mount(el(FaceHome));
  t.after(screen.unmount);
  const tree = screen.root.root;
  // The button itself has its own test (tests/main-screen-menu.test.ts): Home holds the menu's state for its clock.
  const button = () => tree.findByType("FaceMenuButton" as never).props;
  assert.ok(button().size >= 44, "the menu button is a full touch target");
  // Home hears when it opens, for its clock.
  await act(async () => button().onMenu(true));
  await act(async () => button().onMenu(false));
});

test("an older install can hydrate its saved Faces default without losing other choices", async () => {
  const { loadPrefs, usePrefs } = phoneModule("../src/state/prefs", {
    "@/state/keep": { readKept: async () => JSON.stringify({ homeScreen: "faces", homeBot: "saved", mode: "dark" }) },
  });
  await loadPrefs();
  const saved = usePrefs.getState();
  assert.deepEqual([saved.homeScreen, saved.homeBot, saved.mode], ["bots", "saved", "dark"]);
});

test("a start screen saved before Face is ignored, and the person's own choices are kept", () => {
  const { readPrefs } = phoneModule("../src/state/prefs", { "@/state/keep": {} });
  for (const mainChat of ["face", "brief", "carousel", "list"]) {
    const prefs = readPrefs({ mainChat, bar: ["work"], startPromptSeen: false, homeBot: "b", homePanels: [{ panelId: "p", spaceId: "s" }] });
    for (const old of ["mainChat", "bar", "barLayout", "startPromptSeen", "startBot"]) assert.ok(!(old in prefs), old);
    assert.equal(prefs.homeBot, "b");
    assert.equal(prefs.homePanels.length, 1);
    assert.equal(prefs.homeScreen, "bots");
  }
  assert.equal(readPrefs({ homeScreen: "bots" }).homeScreen, "bots");
  assert.equal(readPrefs({ homeScreen: "carousel" }).homeScreen, "bots");
  assert.equal(readPrefs({ homeScreen: "faces" }).homeScreen, "bots", "the old default was saved even without a choice");
  assert.equal(readPrefs({ homeScreen: "faces", homeScreenPicked: true }).homeScreen, "faces");
});

test("phones open Bots, tablets open Main and an explicit Home wins on either layout", () => {
  for (const [OS, isPad, width, height, expected] of [
    ["ios", false, 393, 852, "bots"], ["ios", false, 920, 669, "bots"],
    ["ios", true, 540, 768, "primary"], ["android", false, 812, 375, "bots"], ["android", false, 1024, 768, "primary"],
  ] as const) {
    const { usePrefs, readPrefs } = phoneModule("../src/state/prefs", {
      "@/state/keep": {}, "react-native": { Platform: { OS, isPad }, Dimensions: { get: () => ({ width, height }) } },
    }, OS);
    assert.equal(usePrefs.getState().homeScreen, expected, OS + " " + width);
    for (const homeScreen of [undefined, "faces", "primary", "invalid"]) {
      assert.equal(readPrefs({ homeScreen, homeScreenPicked: false }).homeScreen, expected);
    }
    for (const homeScreen of ["bots", "primary", "faces"]) {
      assert.equal(readPrefs({ homeScreen, homeScreenPicked: true }).homeScreen, homeScreen);
    }
    assert.equal(readPrefs({ homeScreen: "bots" }).homeScreen, "bots", "keep the old list choice on a tablet");
  }
});

test("a phone's automatic Home stays automatic across writes and an explicit Main survives a restart", async () => {
  let saved = "";
  const start = async (isPad: boolean) => {
    const prefs = phoneModule("../src/state/prefs", {
      "@/state/keep": { readKept: async () => saved, keep: async (_key: string, text: string) => { saved = text; } },
      "react-native": { Platform: { OS: "ios", isPad }, Dimensions: { get: () => ({ width: 669, height: 920 }) } },
    });
    await prefs.loadPrefs();
    return prefs;
  };
  const phone = await start(false);
  phone.setPrefs({ mode: "dark" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await start(true)).usePrefs.getState().homeScreen, "primary");
  phone.setPrefs({ homeScreen: "primary", homeScreenPicked: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await start(false)).usePrefs.getState().homeScreen, "primary");
});

test("the Face menu opens each of the five places, and leaves out the ones this person can't open", async (t) => {
  const opened: string[] = [];
  const router = { push: (path: string) => opened.push(path), navigate: (path: string) => opened.push(path), dismissTo: (path: string) => opened.push("back to " + path) };
  const load = (places: string[], bots = true, at = "/face", homeScreen = "faces") => phoneModule("../src/features/face/FaceMenu", {
    "expo-router": { usePathname: () => at, router },
    "./navigation": phoneModule("../src/features/face/navigation", { "expo-router": { router }, "./FaceFlight": { flyHome: (go: () => void) => go() } }),
    "./tokens": { useFaceType: () => ({ display: {} }) },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "react-native": { I18nManager: { isRTL: false }, Keyboard: { dismiss() {} }, ScrollView: "ScrollView", View: "View", StyleSheet: { absoluteFill: {} } },
    "./layout/useFaceWindow": { useFaceWindow: () => windowOf(390, 844) },
    "@/features/all/open": { openAllBots: () => opened.push("all bots"), openChannels: () => opened.push("channels"), openPlace: (id: string) => opened.push("place " + id), openSearch: () => opened.push("search") },
    "@/features/all/usePlaces": { usePlaces: () => places },
    "@/state/hooks": { useCan: () => bots },
    "@/state/prefs": { usePrefs: (pick: (prefs: object) => unknown) => pick({ homeScreen }) },
    "@/ui": { Glass: "Glass", IconButton: "IconButton", space: {}, T: "T", Tap: "Tap", tint: () => "", useTheme: () => ({ colors: {} }) },
  }).FaceMenuPanel;
  let closed = 0;
  const FaceMenu = load(["chats", "routines", "market", "projects"]);
  const screen = await mount(el(FaceMenu, { close: () => closed++ }));
  t.after(screen.unmount);
  const rows = () => screen.root.root.findAll((node) => node.type === ("Tap" as never) && node.props.accessibilityRole === "menuitem");
  assert.deepEqual(rows().map((row) => row.props.accessibilityLabel), ["Bots", "Channels", "Flows", "Marketplace", "Settings"]);
  for (const row of rows()) await act(async () => row.props.onPress());
  assert.deepEqual(opened, ["all bots", "channels", "place routines", "place market", "/settings"]);
  assert.equal(closed, 5, "choosing a place closes the menu");

  const Limited = load(["chats"], false);
  const limited = await mount(el(Limited, { close: () => {} }));
  t.after(limited.unmount);
  const labels = limited.root.root.findAll((node) => node.type === ("Tap" as never) && node.props.accessibilityRole === "menuitem").map((row) => row.props.accessibilityLabel);
  assert.deepEqual(labels, ["Channels", "Settings"], "a member without those places sees only what they can open; Settings is always there");

  const Elsewhere = load(["chats"], false, "/settings");
  const elsewhere = await mount(el(Elsewhere, { close: () => {} }));
  t.after(elsewhere.unmount);
  const away = elsewhere.root.root.findAll((node) => node.type === ("Tap" as never) && node.props.accessibilityRole === "menuitem");
  assert.deepEqual(away.map((row) => row.props.accessibilityLabel), ["Home", "Channels", "Settings"], "away from Home the menu leads back to it");
  await act(async () => away[0].props.onPress());
  assert.equal(opened.at(-1), "back to /face");

  // With the list of bots as Home, Bots is the way back: never two rows to one page, and never none.
  const labelsAt = async (at: string, bots: boolean) => {
    const menu = await mount(el(load(["chats"], bots, at, "bots"), { close: () => {} }));
    t.after(menu.unmount);
    return menu.root.root.findAll((node) => node.type === ("Tap" as never) && node.props.accessibilityRole === "menuitem");
  };
  for (const at of ["/face", "/settings"]) assert.deepEqual((await labelsAt(at, true)).map((row) => row.props.accessibilityLabel), ["Bots", "Channels", "Settings"], at);
  opened.length = 0;
  const [listed] = await labelsAt("/settings", true);
  await act(async () => listed!.props.onPress());
  assert.deepEqual(opened, ["back to /face"], "Home itself, not a second list over it");
  assert.deepEqual((await labelsAt("/settings", false)).map((row) => row.props.accessibilityLabel), ["Home", "Channels", "Settings"], "someone without the Bots row keeps Home");

  // Search is the way to the places the menu leaves out: its sheet opens once the menu has gone back.
  opened.length = 0;
  let then: (() => void) | undefined;
  const Menu = load(["chats"]);
  const menu = await mount(el(Menu, { close: (next?: () => void) => { then = next; } }));
  t.after(menu.unmount);
  await act(async () => menu.root.root.findAll((node) => node.type === ("IconButton" as never) && node.props.label === "Search")[0]!.props.onPress());
  assert.deepEqual(opened, []);
  then!();
  assert.deepEqual(opened, ["search"]);
});

test("setup ends on Face Home with the new bot, without opening its chat over it", async () => {
  const calls: string[] = [];
  const { openFirstChat } = phoneModule("../src/features/firstRun/finish", {
    "expo-router": { router: { dismissTo: (path: string) => calls.push("home " + path) } },
    "@/state/firstRun": { finishFirstRun: async () => { calls.push("done"); } },
    "./LearningQuestion": { endSetupUnanswered: async () => {} },
    "@/features/bots/upkeep": { learningHost: () => null },
    "@/state/store": { useApp: { getState: () => ({}) } },
  });
  await openFirstChat("nova");
  assert.deepEqual(calls, ["done", "home /face"]);
});

test("names wait for Gabarito without keeping the system font, and the status bar takes the first band's ink", async (t) => {
  const loading = load({ font: false });
  const before = await mount(el(loading.FaceHome));
  t.after(before.unmount);
  const name = (tree: typeof before.root.root) => tree.findAll((node) => node.type === ("T" as never) && node.props.children === "Glory")[0].props.style;
  assert.equal(name(before.root.root).fontFamily, undefined, "until the font loads, the system's heavy weight");
  assert.equal(name(before.root.root).fontWeight, "800");
  const ready = load({ font: true });
  const after = await mount(el(ready.FaceHome));
  t.after(after.unmount);
  assert.equal(name(after.root.root).fontFamily, "Gabarito-ExtraBold");
  // The kit's inks are dark, so dark clock and battery over the bands, in light and dark mode alike.
  // As the screen's own option: the navigator sets one on every screen, which wins over any other call.
  assert.deepEqual(after.root.root.findAllByType("Stack.Screen" as never).map((node) => node.props.options), [{ statusBarStyle: "dark" }]);
});

test("the first bot's name stays below the Menu button in the largest text", () => {
  const { nameUnder } = load();
  for (const [height, scale] of [[133, 2.35], [170, 1], [240, 3.1]] as const) {
    const size = nameUnder(height, scale);
    // From the foot: the state's line, then the name. The button takes the first 48 of the band.
    assert.ok(size * 1.08 + 20 * Math.min(2, scale) <= height - 48, height + " at " + scale);
  }
  assert.equal(nameUnder(60, 3), 18, "a very short band keeps a name that can be read");
});
