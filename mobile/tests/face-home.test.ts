// Face Home on the phone (src/features/face/FaceHome.tsx): the roster keeps the person's order and
// each bot's band color, a tap opens that bot's Main chat, a hold opens its profile, and the menu
// button opens the five places. What moves is in face-roster.test.ts and face-flight.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, Fragment } from "react";
import { contrast, faceColors, FACE_MOTION, faceStatus } from "../../desktop/src/shared/face";
import { countAttention } from "../../desktop/src/shared/faceAttention";
import { create } from "zustand";
import { mount, phoneModule } from "./render-phone";

const bots = [
  { id: "a", name: "Glory", role: "Coding partner", look: { head: "mallow", palette: "original" } },
  { id: "b", name: "Orbit", look: { head: "orbit", palette: "original" } },
  { id: "c", name: "Clover", look: { head: "clover", palette: "original" } },
];

function load(options: { bots?: typeof bots; font?: boolean; fontScale?: number; rtl?: boolean; more?: boolean; left?: string; motion?: boolean } = {}) {
  const calls: string[] = [];
  /** The bots so far, the ones scrolled out of the window, and whether a band is flying into its chat. */
  const now = create(() => ({ bots: options.bots ?? bots, gone: [] as string[], opening: false }));
  const reader = !!options.left;
  const bar: string[] = [];
  const blur: (() => void)[] = [];
  const passthrough = (name: string) => (props: Record<string, unknown>) => el(name, props, props.children as never);
  const focus: unknown[] = [];
  const chain = { delay: () => chain, duration: () => chain, easing: () => chain };
  const { default: FaceHome, fitName, rosterCells } = phoneModule("../src/features/face/FaceHome", {
    "../../../assets/fonts/Gabarito-ExtraBold.ttf": 1,
    "expo-font": { useFonts: () => [options.font ?? true] },
    "expo-router": {
      router: { push: (path: string | object) => calls.push("push " + (typeof path === "string" ? path : JSON.stringify(path))) },
      useFocusEffect: (run: () => () => void) => { const off = run(); if (off) blur.push(off); },
    },
    "expo-status-bar": { setStatusBarStyle: (style: string) => bar.push(style) },
    "lucide-react-native": { Menu: "MenuIcon" },
    "react-native": {
      View: "View", I18nManager: { isRTL: options.rtl ?? false },
      AccessibilityInfo: { sendAccessibilityEvent: (_: unknown, what: string) => focus.push(what) },
      useWindowDimensions: () => ({ width: 390, height: 844, fontScale: options.fontScale ?? 1 }),
    },
    "react-native-reanimated": { __esModule: true, default: { View: passthrough("AnimatedView") }, FadeInDown: chain, Easing: { bezier: () => (t: number) => t } },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 47, left: 0, right: 0, bottom: 34 }) },
    "@/features/home/homeBot": { homeBots: (list: typeof bots) => list },
    "@/features/home/useWorkAccess": { useWorkAccess: () => ({}) },
    "@/state/hooks": { useBots: () => now((s) => s.bots), useChats: () => [], useBotActivity: (id: string) => (id === "c" ? "working" : "idle") },
    "@/state/prefs": { setPrefs: (patch: { homeBot: string }) => calls.push("home " + patch.homeBot) },
    "@/data/botLook": { lookOf: (bot: { look: unknown }) => bot.look, colorOf: () => "#888888" },
    "@/ui": {
      T: "T", useMotion: () => options.motion ?? false,
      IconButton: "IconButton", Tap: passthrough("Tap"), haptic: { tap: () => {} },
    },
    "./useFaceAttention": { useAttentionCount: (id: string) => countAttention(id === "b" ? [{ group: "answer" }, { group: "answer" }] : []) },
    "./FaceMenu": { FACE_FONT: "Gabarito-ExtraBold", FaceMenu: "FaceMenu" },
    "./BandFace": { BandFace: "BandFace" },
    "./FaceFlight": {
      openingChat: () => now.getState().opening,
      flyToChat: ({ bot, go }: { bot: { id: string }; go: () => void }) => { calls.push("fly " + bot.id); go(); },
      revealBand: (id: string) => calls.push("reveal " + id), takeLeft: () => { const id = options.left; options.left = undefined; return id; }, useFlightBand: () => {},
    },
    "./RosterWindow": {
      useScreenReader: () => !!options.left || reader,
      RosterWindow: ({ cells, render }: { cells: { id: string }[]; render: (cell: unknown, near: boolean) => never }) => {
        const gone = now((s) => s.gone);
        return el("Roster", { cells }, cells.filter((cell) => !gone.includes(cell.id)).map((cell) => el(Fragment, { key: cell.id }, render(cell, true))));
      },
    },
    "./tokens": { useMoreContrast: () => options.more ?? false },
  });
  return { now, FaceHome, calls, bar, blur, focus, fitName, rosterCells };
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
  const rising = () => screen.root.root.findAllByType("AnimatedView" as never).map((view) => !!view.props.entering);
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
  const { rosterCells, fitName } = load();
  const ids = ["a", "b", "c", "d", "e", "f"];
  const usual = rosterCells(ids, 390, 844, 1, false), large = rosterCells(ids, 390, 600, 2, false);
  assert.equal(usual.height, 844);
  assert.ok(large.height > 600 && large.cells.every((cell: { paint: { height: number } }) => cell.paint.height >= 160));
  assert.deepEqual(rosterCells(Array.from({ length: 100 }, (_, i) => "b" + i), 390, 844, 1, false).cells.map((c: { id: string }) => c.id), Array.from({ length: 100 }, (_, i) => "b" + i));
  // A field of bands reads from the right in right-to-left text.
  const [first, second] = rosterCells(ids, 860, 400, 1, true).cells;
  assert.ok(first.paint.x > second.paint.x);
  assert.equal(fitName("Proof", 40, 300, 1), 40);
  assert.equal(fitName("Proof", 40, 300, 2), 80);
  assert.ok(fitName("Donaudampfschifffahrt", 40, 200, 2) < 20);
});

test("coming back from a chat shows its band and puts a screen reader on it", async (t) => {
  const { FaceHome, calls, focus } = load({ left: "b" });
  const screen = await mount(el(FaceHome), { createNodeMock: () => ({}) } as never);
  t.after(screen.unmount);
  assert.deepEqual(calls, ["reveal b"]);
  assert.deepEqual(focus, ["focus"]);
});

test("the menu button opens the five places and closes again", async (t) => {
  const { FaceHome } = load();
  const screen = await mount(el(FaceHome));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const button = tree.findAllByType("IconButton" as never).find((node) => node.props.label === "Menu")!;
  assert.ok(button.props.size >= 44, "the menu button is a full touch target");
  assert.equal(tree.findByType("FaceMenu" as never).props.visible, false);
  await act(async () => button.props.onPress());
  assert.equal(tree.findByType("FaceMenu" as never).props.visible, true);
  await act(async () => tree.findByType("FaceMenu" as never).props.close());
  assert.equal(tree.findByType("FaceMenu" as never).props.visible, false);
});

test("a start screen saved before Face is ignored, and the person's own choices are kept", () => {
  const { readPrefs } = phoneModule("../src/state/prefs", { "@/state/keep": {} });
  for (const mainChat of ["face", "brief", "carousel", "list"]) {
    const prefs = readPrefs({ mainChat, bar: ["work"], startPromptSeen: false, homeBot: "b", homePanels: [{ panelId: "p", spaceId: "s" }] });
    for (const old of ["mainChat", "bar", "barLayout", "startPromptSeen", "startBot"]) assert.ok(!(old in prefs), old);
    assert.equal(prefs.homeBot, "b");
    assert.equal(prefs.homePanels.length, 1);
  }
});

test("the Face menu opens each of the five places, and leaves out the ones this person can't open", async (t) => {
  const opened: string[] = [];
  const router = { push: (path: string) => opened.push(path), navigate: (path: string) => opened.push(path), dismissTo: (path: string) => opened.push("back to " + path) };
  const load = (places: string[], bots = true, at = "/face", OS: "ios" | "android" = "ios") => phoneModule("../src/features/face/FaceMenu", {
    "expo-router": { usePathname: () => at, router },
    "./navigation": phoneModule("../src/features/face/navigation", { "expo-router": { router }, "./FaceFlight": { flyHome: (go: () => void) => go() } }),
    "./tokens": { useFaceType: () => ({ display: {} }) },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "react-native": { Modal: "Modal", Platform: { OS }, ScrollView: "ScrollView", View: "View", StyleSheet: { absoluteFill: {} } },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 0, left: 0, right: 0, bottom: 0 }) },
    "@/features/all/open": { openAllBots: () => opened.push("all bots"), openChannels: () => opened.push("channels"), openPlace: (id: string) => opened.push("place " + id), openSearch: () => opened.push("search") },
    "@/features/all/usePlaces": { usePlaces: () => places },
    "@/state/hooks": { useCan: () => bots },
    "@/ui": { FaceCover: ({ children }: { children: never }) => children, Glass: "Glass", IconButton: "IconButton", space: {}, T: "T", Tap: "Tap", tint: () => "", useMotion: () => false, useTheme: () => ({ colors: {} }) },
  }, OS).FaceMenu;
  let closed = 0;
  const FaceMenu = load(["chats", "routines", "market", "projects"]);
  const screen = await mount(el(FaceMenu, { visible: true, close: () => closed++ }));
  t.after(screen.unmount);
  const rows = () => screen.root.root.findAll((node) => node.type === ("Tap" as never) && node.props.accessibilityRole === "menuitem");
  assert.deepEqual(rows().map((row) => row.props.accessibilityLabel), ["Bots", "Channels", "Flows", "Marketplace", "Settings"]);
  for (const row of rows()) await act(async () => row.props.onPress());
  assert.deepEqual(opened, ["all bots", "channels", "place routines", "place market", "/settings"]);
  assert.equal(closed, 5, "choosing a place closes the menu");

  const Limited = load(["chats"], false);
  const limited = await mount(el(Limited, { visible: true, close: () => {} }));
  t.after(limited.unmount);
  const labels = limited.root.root.findAll((node) => node.type === ("Tap" as never) && node.props.accessibilityRole === "menuitem").map((row) => row.props.accessibilityLabel);
  assert.deepEqual(labels, ["Channels", "Settings"], "a member without those places sees only what they can open; Settings is always there");

  const Elsewhere = load(["chats"], false, "/settings");
  const elsewhere = await mount(el(Elsewhere, { visible: true, close: () => {} }));
  t.after(elsewhere.unmount);
  const away = elsewhere.root.root.findAll((node) => node.type === ("Tap" as never) && node.props.accessibilityRole === "menuitem");
  assert.deepEqual(away.map((row) => row.props.accessibilityLabel), ["Home", "Channels", "Settings"], "away from Home the menu leads back to it");
  await act(async () => away[0].props.onPress());
  assert.equal(opened.at(-1), "back to /face");

  // Search is the way to the places the menu leaves out. On iOS its sheet waits for the menu to be gone.
  for (const OS of ["ios", "android"] as const) {
    opened.length = 0;
    const Menu = load(["chats"], true, "/face", OS);
    const menu = await mount(el(Menu, { visible: true, close: () => opened.push("closed") }));
    t.after(menu.unmount);
    const search = menu.root.root.findAll((node) => node.type === ("IconButton" as never) && node.props.label === "Search")[0];
    await act(async () => search.props.onPress());
    assert.deepEqual(opened, OS === "ios" ? ["closed"] : ["closed", "search"], OS);
    await act(async () => menu.root.root.findByType("Modal" as never).props.onDismiss());
    assert.deepEqual(opened, ["closed", "search"], OS);
  }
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
  assert.equal(ready.bar.at(-1), "dark");
  for (const off of ready.blur) off();
  assert.equal(ready.bar.at(-1), "auto", "a chat or place over Home gets the app's own style back");
});
