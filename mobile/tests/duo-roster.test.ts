// Exercise the page, Menu button and DuoBar together. Only the UIKit anchor and visual controls
// are stand-ins, so blur and rotation run the same readiness cleanup as the app.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement as el, type ReactNode } from "react";
import { create } from "zustand";
import type { FaceAction } from "../src/features/face/faceBar";
import { mount, phoneModule } from "./render-phone";

const shape = (height: number, rail: "left" | "right" | null = "right") => ({
  left: rail === "left" ? 84 : 0, right: rail === "right" ? 84 : 0, margins: {}, rail, hasWorkRail: !!rail,
  viewport: { height, insets: { top: 22, bottom: 21 } }, awaitingWorkRail: false,
});

async function show(t: TestContext, title = "", bridge: "menus" | "buttons" | "absent" = "menus", initial = shape(678)) {
  const useFrame = create(() => ({ focused: true, shape: initial }));
  const hits: string[] = [];
  const commands: FaceAction[] = [
    { key: "search", label: "Search", symbol: "magnifyingglass", run: key => hits.push(key) },
    { key: "filter", label: "Filter", symbol: "line.3.horizontal.decrease", active: true,
      menu: [{ id: "sections", title: "Sections", subactions: [{ id: "section:work:1", title: "Work", state: "on" }] }],
      run: id => hits.push("filter/" + id) },
    { key: "create", label: "Create", symbol: "plus", menu: [{ id: "bot", title: "New bot" }], run: id => hits.push("create/" + id) },
  ];
  const common = {
    "react-native": { View: "View" },
    "lucide-react-native": { Menu: "Menu" },
    "expo-router": { useIsFocused: () => useFrame(s => s.focused) },
    "@/ui": {
      useShape: () => useFrame(s => s.shape), useTheme: () => ({ colors: {} }), space: { xl: 20 },
      useEdgePaneRegistration() {}, IconButton: "IconButton",
      FaceHeader: ({ leading, actions, ...props }: { leading: ReactNode; actions: ReactNode }) => el("Header", props, leading, actions),
    },
  };
  const work = phoneModule("../src/features/chat/DuoWork", {
    ...common, expo: { requireNativeView: () => "Anchor" }, "./useElapsedClock": { useElapsedClock: Date.now }, "@/ui/ProviderIcon": {},
    "../../../modules/botkins-fold": { Fold: bridge === "absent" ? null : {
      hasWorkBar: () => true, ...(bridge === "menus" && { hasWorkMenus: () => true }),
    } },
  });
  const menu = phoneModule("../src/features/face/FaceMenuButton", {
    ...common, "@/features/chat/DuoWork": work,
    "./FaceMenu": { menuPanel: () => ({}), useMenuTravel: () => 328 },
    "@/ui/PullPanel": {
      Pull: ({ children }: { children: (press: () => void) => ReactNode }) => children(() => hits.push("header")),
      useEdgeDrag: () => undefined, railButton: (box: ReturnType<typeof shape>, index: number) => box.rail + "/" + index,
      usePullOpen: () => (_panel: object, from: string) => hits.push(from),
    },
  });
  const { FacePage } = phoneModule("../src/features/face/FacePage", {
    ...common, "./FaceMenuButton": menu, "./navigation": {}, "react-native-keyboard-controller": {},
    "@/state/prefs": { usePrefs: () => "clean" },
  });
  const build = (toolbar = commands) => el(FacePage, { title, back: false, scroll: false, glassMenu: true, toolbar,
    actions: el("Actions") }, el("List"));
  const screen = await mount(build());
  t.after(screen.unmount);
  const all = (name: string) => screen.root.root.findAllByType(name as never);
  const anchor = () => screen.root.root.findByType("Anchor" as never).props;
  const keys = () => anchor().items.map((item: { key: string }) => item.key);
  const ready = (value: boolean) => act(async () => anchor().onWorkReady({ nativeEvent: { ready: value } }));
  const pick = (key: string) => act(async () => anchor().onWorkPress({ nativeEvent: { key } }));
  const update = (patch: Partial<ReturnType<typeof useFrame.getState>>) => act(async () => useFrame.setState(patch));
  const header = () => ["Header", "IconButton", "Actions"].map(name => all(name).length);
  return { all, anchor, keys, ready, pick, update, header, hits,
    removeCreate: () => act(async () => screen.root.update(build(commands.slice(0, 2)))) };
}

test("the untitled roster starts without a duplicate header while the capable vertical bar mounts", async t => {
  const page = await show(t);
  assert.deepEqual(page.header(), [0, 0, 0], "no flash before UIKit confirms");
  assert.deepEqual(page.keys(), ["search", "filter", "create", "menu"]);
  const items = page.anchor().items;
  assert.deepEqual(items.map((item: { pinned?: string }) => item.pinned), [undefined, undefined, undefined, "yes"]);
  assert.equal(items[1].selected, "yes");
  const [sections] = JSON.parse(items[1].menu);
  assert.equal(sections.id, "filter:sections");
  assert.deepEqual(sections.subactions, [{ id: "filter:section:work:1", title: "Work", state: "on" }]);
  await page.pick("search");
  assert.deepEqual(page.hits, [], "ignore premature presses");
  await page.ready(true);
  assert.deepEqual(page.header(), [0, 0, 0]);
  assert.equal(page.all("Anchor").length, 1);
  assert.equal(page.all("View").filter(node => node.props.style.height === 22).length, 1, "only the safe top remains");
  assert.equal(page.all("List").length, 1);
  for (const key of ["search", "filter:section:work:1", "create:bot", "menu"]) await page.pick(key);
  assert.deepEqual(page.hits.splice(0), ["search", "filter/section:work:1", "create/bot", "right/0"]);
  await page.removeCreate();
  for (const key of ["create:bot", "filter", "search:bot", "unknown"]) await page.pick(key);
  assert.deepEqual(page.hits, [], "stale, malformed and removed actions are ignored");
  await page.ready(false);
  assert.deepEqual(page.header(), [1, 1, 1]);
});

test("a short rail can overflow actions while the title and safe sides stay in the page", async t => {
  const page = await show(t, "Channels");
  await page.update({ shape: shape(466, "left") });
  await page.ready(true);
  assert.deepEqual(page.keys(), ["search", "filter", "create", "menu"], "UIKit owns overflow on a three-slot bar");
  assert.deepEqual(page.header(), [1, 0, 0]);
  const { title, top, left, right } = page.all("Header")[0]!.props;
  assert.deepEqual([title, top, left, right], ["Channels", 22, 104, 20]);
  await page.pick("menu");
  assert.deepEqual(page.hits, ["left/0"]);
  await page.update({ shape: shape(324) });
  assert.deepEqual(page.keys(), ["menu"]);
  assert.deepEqual(page.header(), [1, 0, 1], "one slot only fits Menu");
  await page.update({ shape: shape(323) });
  assert.equal(page.all("Anchor").length, 0);
  assert.deepEqual(page.header(), [1, 1, 1]);
});

test("blur and unfolding retire the previous anchor and require fresh readiness on return", async t => {
  const page = await show(t);
  await page.ready(true);
  const stale = page.anchor();
  await page.update({ focused: false });
  assert.equal(page.all("Anchor").length, 0);
  assert.deepEqual(page.header(), [0, 0, 0], "interactive Back can reveal the still-unfocused roster");
  await page.update({ focused: true });
  await act(async () => {
    stale.onWorkReady({ nativeEvent: { ready: true } });
    stale.onWorkPress({ nativeEvent: { key: "search" } });
  });
  assert.deepEqual(page.hits, []);
  assert.deepEqual(page.header(), [0, 0, 0], "returning does not flash the header");
  await page.ready(true);
  assert.deepEqual(page.header(), [0, 0, 0]);
  await page.update({ shape: shape(951, null) });
  assert.equal(page.all("Anchor").length, 0);
  assert.deepEqual(page.header(), [1, 1, 1]);
  await page.update({ shape: shape(669) });
  assert.deepEqual(page.header(), [0, 0, 0], "fresh rail mount does not flash the header");
});

test("a button-only build moves Menu alone and a missing native view leaves everything usable", async t => {
  const old = await show(t, "", "buttons");
  assert.deepEqual(old.keys(), ["menu"]);
  await old.ready(true);
  assert.deepEqual(old.header(), [1, 0, 1]);
  await old.pick("create:bot");
  assert.deepEqual(old.hits, []);
  const missing = await show(t, "", "absent");
  assert.equal(missing.all("Anchor").length, 0);
  assert.deepEqual(missing.header(), [1, 1, 1]);
  await act(async () => missing.all("IconButton")[0]!.props.onPress());
  assert.deepEqual(missing.hits, ["header"]);
});

test("a capable untitled roster waits through a late fold sample, then mounts the rail without flashing", async t => {
  const page = await show(t, "", "menus", { ...shape(678, null), awaitingWorkRail: true });
  assert.deepEqual(page.header(), [0, 0, 0]);
  assert.equal(page.all("Anchor").length, 0);
  await page.update({ shape: shape(678) });
  assert.deepEqual(page.header(), [0, 0, 0]);
  await page.ready(true);
  assert.deepEqual(page.header(), [0, 0, 0]);
  await page.ready(false);
  assert.deepEqual(page.header(), [1, 1, 1], "explicit native failure restores all header actions");
});

test("a roster exposed under an interactive Back gesture keeps its final layout before focus changes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = await show(t);
  await page.ready(true);
  await page.update({ focused: false });
  assert.equal(page.all("Anchor").length, 0, "the chat alone owns the bar while the roster is unfocused");
  assert.deepEqual(page.header(), [0, 0, 0], "no inline menu in the revealed background page");
  await act(async () => t.mock.timers.tick(2000));
  assert.deepEqual(page.header(), [0, 0, 0], "the placement timer must not run behind the chat");
  // A cancelled swipe keeps the same unfocused page; a completed swipe grants focus.
  await page.update({ focused: true });
  assert.deepEqual(page.header(), [0, 0, 0]);
  await page.ready(true);
  assert.deepEqual(page.header(), [0, 0, 0]);
  assert.equal(page.all("Anchor").length, 1);
});

test("a silent native anchor falls back instead of hiding controls indefinitely", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = await show(t);
  assert.deepEqual(page.header(), [0, 0, 0]);
  await act(async () => t.mock.timers.tick(1000));
  assert.deepEqual(page.header(), [1, 1, 1]);
  await page.ready(true);
  assert.deepEqual(page.header(), [0, 0, 0], "a later ready event still moves the row");
});

test("known no-rail, one-slot and named screens retain immediate header controls", async t => {
  const noRail = await show(t, "", "menus", shape(951, null));
  assert.deepEqual(noRail.header(), [1, 1, 1]);
  await noRail.update({ focused: false });
  assert.deepEqual(noRail.header(), [1, 1, 1], "ordinary phone layout is stable during Back too");
  const unresolved = await show(t, "", "menus", { ...shape(951, null), awaitingWorkRail: true });
  assert.deepEqual(unresolved.header(), [0, 0, 0]);
  await unresolved.update({ shape: shape(951, null) });
  assert.deepEqual(unresolved.header(), [1, 1, 1], "the no-rail sample restores the header without waiting for the timer");
  const slim = await show(t, "", "menus", shape(324));
  assert.deepEqual(slim.header(), [1, 1, 1]);
  const named = await show(t, "Channels");
  assert.deepEqual(named.header(), [1, 1, 1]);
});
