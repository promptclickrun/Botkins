// Every Face page's frame: a real way back, the title as a heading, and room for a page's own list.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";

function load({ canGoBack = true, font = true } = {}) {
  const went: string[] = [];
  const router = { canGoBack: () => canGoBack, back: () => went.push("back"), dismissTo: (path: string) => went.push("home " + path) };
  const theme = () => ({ colors: { accent: "#111111" }, dark: false });
  const space = { xs: 4, sm: 8, xl: 20, xxl: 24 }, tint = (color: string) => color;
  const native = { I18nManager: { isRTL: false }, StyleSheet: { absoluteFill: {} }, View: "View" };
  const { FaceHeader } = phoneModule("../src/ui/FaceHeader", {
    "expo-linear-gradient": { LinearGradient: "Wash" }, "expo-router": { router }, "lucide-react-native": { ChevronLeft: "ChevronLeft" }, "react-native": native,
    "@/features/face/tokens": { useFaceType: () => ({ title: font ? { fontFamily: "Gabarito-Bold" } : { fontWeight: "800" } }) },
    "./Button": { IconButton: "IconButton" }, "./Text": { T: "T" }, "./theme": { space, tint, useTheme: theme }, "./useShape": {},
  });
  const { FacePage } = phoneModule("../src/features/face/FacePage", {
    "expo-router": { router }, "lucide-react-native": { Menu: "MenuIcon" }, "react-native": native,
    "react-native-keyboard-controller": { KeyboardAwareScrollView: "Scroll" },
    "@/state/prefs": { usePrefs: (pick: (prefs: object) => unknown) => pick({ backdrop: "clean" }) },
    "@/ui": {
      BackdropLayer: "Backdrop", FaceHeader, IconButton: "IconButton", LinkBanner: "LinkBanner", T: "T",
      FaceViewport: ({ children }: { children: (handlers: object) => unknown }) => children({}),
      space, triggerAccessibilityEscape: () => false,
      useShape: () => ({ left: 0, right: 0, margins: {}, viewport: { insets: { top: 59, bottom: 34 } } }),
      useTheme: theme,
    },
    "./FaceMenuButton": phoneModule("../src/features/face/FaceMenuButton", {
      "expo-router": { useIsFocused: () => true }, "lucide-react-native": { Menu: "MenuIcon" }, "react-native": { Keyboard: { dismiss() {} } },
      "@/features/chat/DuoWork": { DuoBar: "DuoBar" }, "@/ui": { IconButton: "IconButton", useEdgePaneRegistration() {}, useShape: () => ({ hasWorkRail: false, viewport: { height: 800 } }) },
      "./FaceMenu": { menuPanel: () => { opened.push("menu"); return {}; }, useMenuTravel: () => 335 },
      "@/ui/PullPanel": { Pull: ({ panel, children }: { panel: () => object; children: (press: () => void) => unknown }) => children(() => void panel()), usePullOpen: () => undefined, useEdgeDrag: () => undefined },
    }),
    "./navigation": phoneModule("../src/features/face/navigation", { "expo-router": { router }, "./FaceFlight": { flyHome: (go: () => void) => go() } }),
  });
  return { FacePage, went };
}

const opened: string[] = [];
async function show(t: { after: (run: () => unknown) => void }, options: Parameters<typeof load>[0], props: object) {
  const { FacePage, went } = load(options);
  const screen = await mount(el(FacePage, { title: "Flows", ...props } as never, el("Rows")));
  t.after(screen.unmount);
  const root = screen.root.root;
  return { root, went, button: (label: string) => root.findAllByType("IconButton" as never).find((node) => node.props.label === label) };
}

test("Back goes to the page before, or Home when a link opened the app here", async (t) => {
  const pushed = await show(t, {}, {});
  assert.ok(pushed.button("Back")!.props.size >= 48);
  pushed.button("Back")!.props.onPress();
  assert.deepEqual(pushed.went, ["back"]);
  const linked = await show(t, { canGoBack: false }, {});
  linked.button("Back")!.props.onPress();
  assert.deepEqual(linked.went, ["home /face"]);
  let left = 0;
  const own = await show(t, {}, { back: () => left++ });
  own.button("Back")!.props.onPress();
  assert.equal(left, 1);
  assert.deepEqual(own.went, []);
});

test("a page without Back has the Face menu in its place", async (t) => {
  const { button } = await show(t, {}, { back: false });
  assert.equal(button("Back"), undefined);
  opened.length = 0;
  await act(async () => button("Menu")!.props.onPress());
  assert.deepEqual(opened, ["menu"]);
});

test("the title is a heading in Face's type, the accent colors the wash, and a list can own the scrolling", async (t) => {
  const { root } = await show(t, {}, { accent: "#ff8800", actions: el("Action") });
  const title = root.findByType("T" as never);
  assert.equal(title.props.accessibilityRole, "header");
  assert.equal(title.props.children, "Flows");
  assert.equal(title.props.numberOfLines, undefined, "a long title wraps");
  assert.equal(title.props.fit, undefined);
  const name = await show(t, {}, { title: "Gordiehausen", fitTitle: true });
  assert.equal(name.root.findByType("T" as never).props.fit, true, "a bot's name shrinks instead");
  assert.equal(title.props.style.fontFamily, "Gabarito-Bold");
  assert.equal(root.findByType("Wash" as never).props.colors[0], "#ff8800");
  assert.equal(root.findAllByType("Action" as never).length, 1);
  assert.equal(root.findByType("Scroll" as never).findAllByType("Rows" as never).length, 1);
  const list = await show(t, { font: false }, { scroll: false });
  assert.equal(list.root.findAllByType("Scroll" as never).length, 0);
  assert.equal(list.root.findAllByType("Rows" as never).length, 1);
  assert.equal(list.root.findByType("T" as never).props.style.fontWeight, "800", "readable before the font loads");
});
