import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, useRef } from "react";
import { createStore } from "zustand/vanilla";
import { mount, phoneModule } from "./render-phone";

function headerFixture() {
  const completed: Array<(done: boolean) => void> = [];
  const picks: string[] = [], pages: string[] = [];
  const bots = [{ id: "a", name: "Pip" }, { id: "b", name: "Scout" }];
  const draft = createStore(() => "");
  let motion = false;
  const { BotChatHeader } = phoneModule("../src/features/chat/BotChatHeader", {
    "@/features/home/BotRail": { BotRail: "Rail" }, "@/features/home/useCarousel": {}, "@/features/home/useWorkAccess": {},
    "@/features/voice/VoiceAvatarTransition": { VoiceAvatarAnchor: "Anchor" },
    "@/state/hooks": { useChats: () => [] }, "@/state/useAppActive": { useAppActive: Boolean }, "@/state/prefs": { usePrefs: () => true },
    "./open": {}, "expo-router": { useIsFocused: () => true, router: { push: ({ params }: { params: { id: string } }) => pages.push(params.id) } },
    "@/ui": { BotAvatar: "Avatar", T: "T", Glass: "Glass", IconButton: "Button", useMotion: () => motion,
      useOnShow: Boolean, haptic: { select() {} }, radius: { pill: 24 }, space: { xs: 4, sm: 8 } },
    "react-native": { View: "View" }, "lucide-react-native": {},
    "react-native-gesture-handler": { GestureDetector: "Detector", usePanGesture: Object, useTapGesture: Object,
      useCompetingGestures: (pan: object, tap: object) => ({ pan, tap }) },
    "react-native-worklets": { scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args) },
    "react-native-reanimated": { __esModule: true, default: { View: "Animated" }, cancelAnimation() {}, useAnimatedStyle: (fn: () => object) => fn,
      useSharedValue: (value: number) => useRef({ value }).current,
      withTiming: (value: number, _: object, done: (ok: boolean) => void) => { completed.push(done); return value; } },
  });
  const render = (active = true) => el(BotChatHeader, {
    active, bots, chosen: "a", home: true, onPick: (id: string) => picks.push(id), draft,
    meter: el("Meter"), goal: el("Goal"), views: el("Views"), menu: (ring: boolean, includeViews: boolean) => el("Options", { ring, includeViews }),
  });
  return { render, completed, picks, pages, draft, animate() { motion = true; } };
}

test("the closed header mounts one face; updates do not restart the idle deadline or leave a covered rail alive", async t => {
  const f = headerFixture();
  const screen = await mount(f.render());
  t.after(screen.unmount);
  const tree = screen.root.root;
  const layout = (width: number) => act(async () => tree.findByProps({ pointerEvents: "box-none" }).props.onLayout({ nativeEvent: { layout: { width } } }));
  await layout(304);
  assert.equal(tree.findByType("Options").props.includeViews, true);
  assert.equal(tree.findAllByType("Meter").length, 1);
  assert.equal(tree.findAllByType("Goal").length, 0);
  await layout(414);
  assert.equal(tree.findByType("Options").props.includeViews, false);
  assert.equal(tree.findAllByType("Goal").length, 1);
  assert.equal(tree.findAllByType("Avatar").length, 1);
  const rail = () => tree.findAllByType("Rail");
  const toggle = () => act(async () => tree.findByProps({ label: "Show bots" }).props.onPress());
  assert.equal(rail().length, 0);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await toggle();
  assert.equal(rail().length, 1);
  assert.equal(tree.findAllByType("Avatar").length, 0);
  await act(async () => rail()[0].props.onBusy(true));
  await act(async () => t.mock.timers.tick(7000));
  await act(async () => rail()[0].props.onBusy(false));
  await act(async () => t.mock.timers.tick(4500));
  await act(async () => screen.root.update(f.render()));
  await act(async () => t.mock.timers.tick(499));
  assert.equal(rail().length, 1);
  await act(async () => t.mock.timers.tick(1));
  assert.equal(rail().length, 0);
  await toggle();
  await act(async () => f.draft.setState("a"));
  assert.equal(rail().length, 0);
  await toggle();
  await act(async () => rail()[0].props.onPick("a"));
  assert.deepEqual(f.picks, []);
  await toggle();
  await act(async () => screen.root.update(f.render(false)));
  assert.equal(rail().length, 0);
  assert.ok(tree.findByType("Avatar").props.still);
  assert.equal(f.completed.length, 0, "no animation when motion is disabled");
});

test("a profile tap and a pull compete; selection waits for the landing and ignores an interrupted completion", async t => {
  const f = headerFixture();
  f.animate();
  const screen = await mount(f.render());
  t.after(screen.unmount);
  const tree = screen.root.root;
  await act(async () => tree.findByProps({ pointerEvents: "box-none" }).props.onLayout({ nativeEvent: { layout: { width: 360 } } }));
  const gesture = () => tree.findByType("Detector").props.gesture;
  await act(async () => gesture().tap.onActivate());
  assert.deepEqual(f.pages, ["a"]);
  const pull = async () => {
    const { pan } = gesture();
    await act(async () => { pan.onActivate(); pan.onUpdate({ translationY: 36 }); pan.onDeactivate({ translationY: 36, canceled: false }); });
    await act(async () => f.completed.shift()!(true));
    await act(async () => tree.findByType("Rail").props.onPick("b"));
    assert.equal(tree.findByType("Rail").props.hiddenId, "b");
    assert.equal(tree.findByType("Avatar").props.bot.id, "b");
    assert.deepEqual(f.picks, []);
  };
  await pull();
  const stale = f.completed.shift()!;
  await act(async () => screen.root.update(f.render(false)));
  await act(async () => screen.root.update(f.render()));
  await act(async () => stale(true));
  await pull();
  await act(async () => f.completed.shift()!(true));
  assert.deepEqual(f.picks, ["b"]);
  assert.deepEqual(f.pages, ["a"]);
});
