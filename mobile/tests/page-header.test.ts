import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { act, createContext, createElement as el, useImperativeHandle } from "react";
import { mount, phoneModule } from "./render-phone";

test("discarding a draft defers follow-up navigation and cannot pop a different screen", async t => {
  const events: string[] = [];
  let focused = true;
  let discard: () => void;
  const { useDraftExit } = phoneModule("../src/ui/useDraftExit", {
    "expo-router": {
      useNavigation: () => ({ isFocused: () => focused, canGoBack: () => true, goBack: () => events.push("back") }),
      usePreventRemove: () => () => events.push("disable"),
    },
    "react-native": { Alert: { alert: (_title, _text, buttons) => { discard = buttons.find(item => item.style === "destructive").onPress; } } },
  });
  function Editor() { return el("Editor", useDraftExit(true)); }
  const screen = await mount(el(Editor));
  t.after(screen.unmount);
  const leave = () => screen.root.root.findByType("Editor").props.leave(() => events.push("chat"));
  leave();
  assert.deepEqual(events, []);
  focused = false;
  await act(async () => discard());
  assert.deepEqual(events, []);
  focused = true;
  leave();
  await act(async () => discard());
  assert.deepEqual(events, ["disable", "back", "chat"]);
});

function screens(backdrop: string, { KeyboardAwareScrollView = "KeyboardScroll", canGoBack = true } = {}) {
  const shape = { useShape: () => ({ ...edges, margins: {}, viewport: { insets: { top: 59, bottom: 34 } } }) };
  const went: string[] = [];
  const router = { canGoBack: () => canGoBack, back: () => went.push("back"), dismissTo: (path: string) => went.push(path) };
  const theme = { useTheme: () => ({ colors: { accent: "#ee2277" }, control: { sheetButton: 34 }, type: { headline: { fontSize: 20 } } }), slopFor: () => 5, tint: () => "", space: { xs: 4, sm: 8, md: 12, xl: 20, xxl: 24 } };
  const header = phoneModule("../src/ui/FaceHeader", {
    "expo-linear-gradient": { LinearGradient: "Wash" }, "expo-router": { router }, "lucide-react-native": { ChevronLeft: "Back" },
    "react-native": { I18nManager: { isRTL: false }, StyleSheet: { absoluteFill: {} }, View: "View" }, "@/features/face/tokens": { useFaceType: () => ({ title: {} }) },
    "./Button": { IconButton: "IconButton" }, "./Text": { T: "Text" }, "./theme": theme, "./useShape": shape,
  });
  return { went, ...header, ...phoneModule("../src/ui/Screen", {
    "expo-router": { router, Stack: { Screen: "NativeOptions" } }, "./FaceHeader": header,
    "expo-router/react-navigation": { HeaderHeightContext: createContext(103) },
    "react-native": { View: "View", ScrollView: "Scroll", Platform: { OS: "ios" }, useWindowDimensions: () => ({ width: 669, fontScale: 2 }) },
    "react-native-keyboard-controller": { KeyboardAwareScrollView },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 59, bottom: 34 }) },
    "./useShape": shape,
    "./List": { WrapRows: createContext(false), useHeadingFace: () => ({}) }, "./Backdrop": { BackdropLayer: "Backdrop" },
    "./theme": theme,
    "./Text": { T: "Text" }, "@/state/prefs": { usePrefs: (pick) => pick({ backdrop }) },
    "lucide-react-native": { X: "X" }, "./Glass": {}, "./LoadingGrid": {}, "./Tap": { Tap: "Tap" }, "./backHandler": {},
    "@/state/appUpdate": {}, "@/state/link": {}, "@/state/store": {}, "@/state/launch": {}, "@/state/useLaunchTiming": {},
  }) };
}

const page = (...args: Parameters<typeof screens>) => screens(...args).Page;

test("a large work title scrolls on a short page; Close and the action remain pinned", async t => {
  const { WorkPage, Sheet } = screens("clean");
  let closed = 0;
  const screen = await mount(el(WorkPage.Provider, { value: () => closed++ },
    el(Sheet, { title: "A very long work title", action: "Save changes" }, el("Rows"))));
  t.after(screen.unmount);
  const root = screen.root.root;
  const list = root.findByType("KeyboardScroll");
  assert.equal(list.findAllByProps({ accessibilityRole: "header" }).length, 1);
  assert.equal(list.findAllByType("Tap").length, 0);
  assert.equal(root.findByProps({ accessibilityLabel: "Save changes" }).findByType("Text").props.numberOfLines, undefined, "the action is never cut");
  root.findByProps({ accessibilityLabel: "Close" }).props.onPress();
  assert.equal(closed, 1);
});

test("a place has one header with one title and one Back, which leads Home when it is the first page", async t => {
  for (const canGoBack of [true, false]) for (const title of ["Threads", "Inbox", "Projects", "Tasks", "Work", "Marketplace", "Flows", "Wiki", "Usage"]) {
    const { Page, went } = screens("clean", { canGoBack });
    const screen = await mount(el(Page, { title, destination: true, quietLink: true, pinned: el("Period"), actions: el("Add") }, el("Rows")));
    t.after(screen.unmount);
    const root = screen.root.root;
    const back = root.findByType("IconButton");
    assert.equal(back.props.label, "Back");
    assert.equal(back.props.size, 48);
    back.props.onPress();
    assert.deepEqual(went, [canGoBack ? "back" : "/face"], title);
    assert.deepEqual(root.findAllByType("Text").map(n => n.props.children), [title]);
    assert.equal(root.findAllByType("NativeOptions").length, 0);
    assert.equal(root.findAllByType("Add").length, 1);
    const list = root.findByType("Scroll");
    assert.equal(list.findAllByType("Period").length, 0, "the period picker stays above the scroller");
    assert.equal(list.props.contentInsetAdjustmentBehavior, "never");
    assert.equal(list.props.contentContainerStyle[0].paddingTop, 0);
    assert.equal(list.props.contentContainerStyle[0].paddingBottom, 34 + 24, "no room is kept for a tab bar");
  }
});

test("any other page hands its title to the stack's header, and starts under it over a backdrop", async t => {
  for (const [backdrop, room] of [["clean", 0], ["mesh", 103]] as const) {
    const screen = await mount(el(page(backdrop), { title: "Tools", caption: "Alfie", quietLink: true }, el("Rows")));
    t.after(screen.unmount);
    const root = screen.root.root;
    assert.equal(root.findByType("NativeOptions").props.options.title, "Tools");
    assert.deepEqual(root.findAllByType("Text").map(node => node.props.children), ["Alfie"]);
    assert.equal(root.findAllByType("View").some(node => node.props.style?.height === 103), !!room);
  }
});

let edges = { left: 0, right: 0 };

test("in landscape the neutral stack header keeps its glass controls clear of both safe edges", async t => {
  edges = { left: 62, right: 34 };
  t.after(() => { edges = { left: 0, right: 0 }; });
  const { FaceStackHeader } = screens("clean");
  const padding = async (headerTransparent: boolean) => {
    const screen = await mount(el(FaceStackHeader, { options: { title: "Tools", headerTransparent } }));
    t.after(screen.unmount);
    const root = screen.root.root;
    assert.equal(root.findAllByType("Wash").length, 0);
    assert.equal(root.findByType("IconButton").props.variant, "glass");
    return root.findAllByType("View")[0].props.style;
  };
  const inLine = await padding(false), over = await padding(true);
  assert.equal(over.paddingLeft - inLine.paddingLeft, edges.left);
  assert.equal(over.paddingRight - inLine.paddingRight, edges.right);
});

test("a page with an explicit accent extends its wash across the safe sides", async t => {
  const { FaceHeader } = screens("clean");
  const screen = await mount(el(FaceHeader, { title: "Tools", accent: "#2277ee", top: 0, left: 20, right: 20, bleed: { left: 62, right: 34 } }));
  t.after(screen.unmount);
  const wash = screen.root.root.findByType("Wash");
  assert.equal(wash.props.style[1].left, -62);
  assert.equal(wash.props.style[1].right, -34);
});

test("the stack's header draws a page's own title, buttons and Cancel in place of Back", async t => {
  const { FaceStackHeader } = screens("clean");
  const plain = await mount(el(FaceStackHeader, { options: { title: "Tools", headerRight: () => el("Add") } }));
  t.after(plain.unmount);
  assert.equal(plain.root.root.findByType("Text").props.children, "Tools");
  assert.equal(plain.root.root.findByType("IconButton").props.label, "Back");
  assert.equal(plain.root.root.findAllByType("Add").length, 1);
  // Opened from a sheet it is inside it, below the status bar already.
  const top = (screen: typeof plain) => screen.root.root.findAllByType("View")[0].props.style.paddingTop;
  const routes = [{ key: "a", name: "bot/[id]/edit" }, { key: "b", name: "bot/[id]/tools/index" }];
  const inside = await mount(el(FaceStackHeader, { options: { title: "Tools" }, route: routes[1], navigation: { getState: () => ({ routes }) } }));
  t.after(inside.unmount);
  assert.ok(top(plain) > top(inside));
  assert.equal(top(inside), 4);
  const editor = await mount(el(FaceStackHeader, { options: { title: "Edit", headerLeft: () => el("Cancel"), headerTitle: () => el("Picker") } }));
  t.after(editor.unmount);
  assert.equal(editor.root.root.findAllByType("IconButton").length, 0);
  assert.equal(editor.root.root.findAllByType("Cancel").length, 1);
  assert.equal(editor.root.root.findAllByType("Picker").length, 1);
});

for (const [backdrop, room] of [["mesh", 103], ["clean", 0]] as const) test(`${backdrop} backdrop: a category's search field and first rows start under the header`, async t => {
  const { default: Category } = phoneModule("../src/features/market/Category", {
    "expo-router": { Stack: { Screen: "NativeOptions" }, useLocalSearchParams: () => ({ id: "all" }) },
    "expo-router/react-navigation": { HeaderHeightContext: createContext(103) },
    "lucide-react-native": {}, "react-native": { FlatList: "List", View: "View" },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 59, bottom: 34 }) },
    "@/composio/catalog": { searchToolkits: (all: unknown[]) => all },
    "@/composio/store": { useComposio: Object.assign((pick: (state: object) => unknown) => pick({ catalog: { categories: [], toolkits: [{ slug: "a" }] } }), { getState: () => ({ boot() {} }) }) },
    "@/state/prefs": { usePrefs: (pick: (prefs: object) => unknown) => pick({ backdrop }) },
    "@/ui": { BackdropLayer: "Backdrop", EmptyState: "Empty", T: "Text", space: { sm: 8, xl: 20, xxl: 24 }, useTheme: () => ({ colors: {} }) },
    "./parts": { ListCell: "Cell", RowSkeleton: "Skeleton", SearchField: "SearchField" },
  });
  const screen = await mount(el(Category));
  t.after(screen.unmount);
  const frame = screen.root.root.findAllByType("View")[0];
  assert.equal(frame.props.style.paddingTop, room);
  // The list itself starts there, so rows never scroll up behind the see-through title.
  assert.equal(frame.findByType("List").props.contentInsetAdjustmentBehavior, "never");
});

test("New flow draws its own header in every state, on a route that adds no second one", async t => {
  for (const [name, can, saved] of [["choices", true, false], ["saving", true, true], ["not allowed", false, false]] as const) {
    const { NewFlow } = phoneModule("../src/features/workflows/NewFlow", {
      "expo-router": { router: {} }, "lucide-react-native": {}, "react-native": { View: "View" },
      "@/features/face/FacePage": { FacePage: "FacePage" }, "@/features/face/tokens": { useFaceType: () => ({ title: { at: () => ({}) } }) },
      "@/state/hooks": { useBots: () => [{ id: "b", name: "Harper" }], useChats: () => [], useCan: () => can },
      "@/state/link": { api: { workflowCreate: () => new Promise(() => {}) }, attempt: (made: unknown) => made },
      "@/state/store": { useApp: (pick: (state: object) => unknown) => pick({ parts: { meta: { you: { kind: "owner" } } } }) },
      "@/state/unified": {}, "@/ui": { Loading: "Loading", More: "More", T: "Text", Tap: "Tap", space: {}, useTheme: () => ({ colors: {} }) },
      "./AskBot": { AskBot: "AskBot" }, "./flowKit": { BotPicker: "BotPicker", Heading: "Heading", useFlowColors: () => ({}), useHairline: () => ({}) },
    });
    const screen = await mount(el(NewFlow));
    t.after(screen.unmount);
    if (saved) await act(async () => screen.root.root.findAllByType("Tap").at(-1)!.props.onPress());
    const pages = screen.root.root.findAllByType("FacePage");
    assert.deepEqual(pages.map(node => node.props.title), ["New flow"], name);
    assert.equal(pages[0].findAllByType("Loading").length, saved ? 1 : 0, name);
  }
  const layout = readFileSync(new URL("../src/app/_layout.tsx", import.meta.url), "utf8");
  assert.match(layout, /const destination = \{[^;]*headerShown: false/);
  for (const route of ["workflow/[id]", "workflow/edit", "routine/[id]"]) assert.ok(layout.includes(`name="${route}" options={destination}`), route);
});

test("no screen leaves its top to the system, which cannot see the stack's own header", () => {
  const src = new URL("../src/", import.meta.url);
  const files = readdirSync(src, { recursive: true }).map(String).filter(file => file.endsWith(".tsx"));
  assert.deepEqual(files.filter(file => readFileSync(new URL(file, src), "utf8").includes('contentInsetAdjustmentBehavior="automatic"')), []);
});
