// Face Home on the phone (src/features/face/FaceHome.tsx): the roster keeps the person's order and
// each bot's band color, a tap opens that bot's Main chat, a hold opens its profile, and the menu
// button opens the five places. Faces stay still, as in every list.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { faceColors, FACE_MOTION, faceStatus } from "../../desktop/src/shared/face";
import { countAttention } from "../../desktop/src/shared/faceAttention";
import { mount, phoneModule } from "./render-phone";

const bots = [
  { id: "a", name: "Glory", look: { head: "mallow", palette: "original" } },
  { id: "b", name: "Orbit", look: { head: "orbit", palette: "original" } },
  { id: "c", name: "Clover", look: { head: "clover", palette: "original" } },
];

function load(options: { motion?: boolean; bots?: typeof bots; font?: boolean } = {}) {
  const calls: string[] = [];
  const bar: string[] = [];
  const blur: (() => void)[] = [];
  const passthrough = (name: string) => (props: Record<string, unknown>) => el(name, props, props.children as never);
  const chain = { delay: () => chain, duration: () => chain, easing: () => chain };
  const { default: FaceHome } = phoneModule("../src/features/face/FaceHome", {
    "../../../assets/fonts/Gabarito-ExtraBold.ttf": 1,
    "expo-font": { useFonts: () => [options.font ?? true] },
    "expo-router": {
      router: { push: (path: string | object) => calls.push("push " + (typeof path === "string" ? path : JSON.stringify(path))) },
      useFocusEffect: (run: () => () => void) => { const off = run(); if (off) blur.push(off); },
    },
    "expo-status-bar": { setStatusBarStyle: (style: string) => bar.push(style) },
    "lucide-react-native": { Menu: "MenuIcon" },
    "react-native": {
      ScrollView: passthrough("ScrollView"), View: passthrough("View"),
      useWindowDimensions: () => ({ width: 390, height: 844 }),
    },
    "react-native-reanimated": {
      __esModule: true, default: { View: passthrough("AnimatedView") }, FadeInDown: chain,
      Easing: { bezier: () => (t: number) => t }, runOnJS: (fn: () => void) => fn,
      useSharedValue: (value: number) => ({ value }), useAnimatedStyle: () => ({}), withTiming: (value: number) => value,
    },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 47, left: 0, right: 0, bottom: 34 }) },
    "@/features/home/homeBot": { homeBots: (list: typeof bots) => list },
    "@/features/home/useWorkAccess": { useWorkAccess: () => ({}) },
    "@/state/hooks": { useBots: () => options.bots ?? bots, useChats: () => [], useBotActivity: (id: string) => (id === "c" ? "working" : "idle") },
    "@/state/homeTarget": {
      browseHome: (id: string) => calls.push("home " + id),
      homeSelection: () => ({}),
    },
    "@/state/prefs": { setPrefs: () => {}, usePrefs: { getState: () => ({}) } },
    "@/data/botLook": { lookOf: (bot: { look: unknown }) => bot.look, colorOf: () => "#888888" },
    "@/ui": {
      BotAvatar: "BotAvatar", T: "T", useMotion: () => options.motion ?? false,
      IconButton: "IconButton", Tap: passthrough("Tap"), haptic: { tap: () => {} },
    },
    "./useFaceAttention": { useAttentionCount: (id: string) => countAttention(id === "b" ? [{ group: "answer" }, { group: "answer" }] : []) },
    "./FaceMenu": { FACE_FONT: "Gabarito-ExtraBold", FaceMenu: "FaceMenu" },
  });
  return { FaceHome, calls, bar, blur };
}

test("Face Home shows the team in order, in each bot's band, with still faces and one state each", async (t) => {
  const { FaceHome } = load();
  const screen = await mount(el(FaceHome));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const taps = tree.findAllByType("Tap" as never);
  const working = faceStatus("working", 0, undefined, 0).label;
  assert.deepEqual(taps.map((tap) => tap.props.accessibilityLabel), ["Glory, Free", "Orbit, 2 new answers", "Clover, " + working]);
  assert.equal(taps[0].props.style.backgroundColor, faceColors({ head: "mallow", palette: "original" }, "#888888").fill);
  assert.notEqual(taps[0].props.style.backgroundColor, taps[1].props.style.backgroundColor);
  const avatars = tree.findAllByType("BotAvatar" as never);
  assert.equal(avatars.length, 3);
  assert.ok(avatars.every((avatar) => avatar.props.still === true), "faces in the roster do not animate");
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

test("tapping a band opens that bot's Main chat; Reduce Motion skips the growing band", async (t) => {
  const { FaceHome, calls } = load({ motion: false });
  const screen = await mount(el(FaceHome));
  t.after(screen.unmount);
  const taps = screen.root.root.findAllByType("Tap" as never);
  await act(async () => taps[1].props.onPress());
  assert.deepEqual(calls, ["home b", "push /main"]);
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

test("Face is the phone's start screen unless the person chose another", () => {
  const { readPrefs, startPath } = phoneModule("../src/state/prefs", { "@/state/keep": {} });
  assert.equal(startPath({ mainChat: "face" }), "/face");
  assert.equal(startPath({ mainChat: "brief" }), "/brief");
  assert.equal(readPrefs({}).mainChat, "face");
  assert.equal(readPrefs({ mainChat: "brief" }).mainChat, "brief");
  assert.equal(readPrefs({ mainChat: "carousel" }).mainChat, "carousel");
  assert.equal(readPrefs({ mainChat: "face" }).mainChat, "face");
});

test("the Face menu opens each of the five places, and leaves out the ones this person can't open", async (t) => {
  const opened: string[] = [];
  const router = { push: (path: string) => opened.push(path), dismissTo: (path: string) => opened.push("back to " + path) };
  const load = (places: string[], bots = true, at = "/face") => phoneModule("../src/features/face/FaceMenu", {
    "expo-router": { usePathname: () => at, router },
    "./navigation": phoneModule("../src/features/face/navigation", { "expo-router": { router } }),
    "expo-font": { useFonts: () => [true] }, "../../../assets/fonts/Gabarito-ExtraBold.ttf": 1,
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "react-native": { Modal: "Modal", ScrollView: "ScrollView", View: "View", StyleSheet: { absoluteFill: {} } },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 0, left: 0, right: 0, bottom: 0 }) },
    "@/features/all/open": { openAllBots: () => opened.push("all bots"), openPlace: (id: string) => opened.push("place " + id) },
    "@/features/all/usePlaces": { usePlaces: () => places },
    "@/state/hooks": { useCan: () => bots },
    "@/ui": { Glass: "Glass", IconButton: "IconButton", space: {}, T: "T", Tap: "Tap", tint: () => "", useMotion: () => false, useTheme: () => ({ colors: {} }) },
  }).FaceMenu;
  let closed = 0;
  const FaceMenu = load(["chats", "routines", "market", "projects"]);
  const screen = await mount(el(FaceMenu, { visible: true, close: () => closed++ }));
  t.after(screen.unmount);
  const rows = () => screen.root.root.findAll((node) => node.type === ("Tap" as never) && node.props.accessibilityRole === "menuitem");
  assert.deepEqual(rows().map((row) => row.props.accessibilityLabel), ["Bots", "Channels", "Flows", "Marketplace", "Settings"]);
  for (const row of rows()) await act(async () => row.props.onPress());
  assert.deepEqual(opened, ["all bots", "place chats", "place routines", "place market", "/settings"]);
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
});

test("setup ends on Face Home with the new bot, without opening its chat over it", async () => {
  for (const mainChat of ["face", "carousel"]) {
    const calls: string[] = [];
    const { openFirstChat } = phoneModule("../src/features/firstRun/finish", {
      "expo-router": { router: { replace: (path: string) => calls.push("home " + path) } },
      "@/features/chat/open": { openBotChat: async (id: string) => { calls.push("chat " + id); } },
      "@/state/firstRun": { finishFirstRun: async () => { calls.push("done"); } },
      "./LearningQuestion": { endSetupUnanswered: async () => {} },
      "@/features/bots/upkeep": { learningHost: () => null },
      "@/state/prefs": { startPath: (prefs: { mainChat: string }) => (prefs.mainChat === "face" ? "/face" : "/conversation"), usePrefs: { getState: () => ({ mainChat }) } },
      "@/state/store": { showToast: () => {}, useApp: { getState: () => ({}) } },
    });
    await openFirstChat("nova");
    assert.deepEqual(calls, mainChat === "face" ? ["done", "home /face"] : ["done", "home /conversation", "chat nova"]);
  }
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
