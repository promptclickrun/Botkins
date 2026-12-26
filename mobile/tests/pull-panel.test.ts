// A button's panel, opened by a tap or pulled down with the finger (ui/PullPanel.tsx).
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, type ReactNode, useState } from "react";
import { commitsDrawer, EDGE_SWIPE, leadingDirection } from "../src/ui/edgeSwipe";
import { PULL, pullOpens, pullProgress } from "../src/ui/pull";
import { mount, phoneModule } from "./render-phone";

test("where a pulled panel goes: past the point or flicked it opens, early or pushed back it returns", () => {
  assert.deepEqual([pullProgress(-40), pullProgress(PULL.travel / 2), pullProgress(PULL.travel * 3)], [0, 0.5, 1]);
  assert.equal(pullOpens(1, 0), true, "a full pull");
  assert.equal(pullOpens(PULL.commit, 0), true, "the point where the haptic is felt");
  assert.equal(pullOpens(PULL.commit - 0.01, 0), false, "a short pull");
  assert.equal(pullOpens(0.1, PULL.flick + 1), true, "a flick");
  assert.equal(pullOpens(0.9, -PULL.back - 1), false, "pushed back");
});

type Any = Record<string, any>;

async function show(t: { after: (run: () => unknown) => void }, { reduced = false, allowed = true, OS = "ios", edge = false } = {}) {
  const felt: string[] = [], did: string[] = [], settled: ((done: boolean) => void)[] = [];
  let back: (() => boolean) | undefined;
  let gesture: Any | undefined, shut: Any | undefined, drag: Any | undefined;
  const layers: { kind: string; on: boolean }[] = [];
  const { PullHost, Pull, usePullOpen, useEdgeDrag } = phoneModule("../src/ui/PullPanel", {
    "react-native": {
      AccessibilityInfo: { sendAccessibilityEvent: () => did.push("focus") },
      BackHandler: { addEventListener: (_: string, run: () => boolean) => { back = run; return { remove: () => { back = undefined; } }; } },
      I18nManager: { isRTL: false }, Platform: { OS }, Pressable: "Pressable", StyleSheet: { absoluteFill: {} }, View: "View",
      useWindowDimensions: () => ({ width: 390, height: 844 }),
    },
    "react-native-gesture-handler": { GestureDetector: ({ children }: { children: ReactNode }) => children, usePanGesture: (config: Any) => { if (config.activeOffsetX) shut = config; else gesture = config; return config; } },
    "react-native-reanimated": {
      __esModule: true, default: { View: "Animated" }, useReducedMotion: () => reduced, useSharedValue: (value: unknown) => useState(() => ({ value }))[0],
      useAnimatedStyle: (style: () => object) => style(), withSpring: (value: number) => value,
      withTiming: (value: number, _: object, done?: (finished: boolean) => void) => { if (done) settled.push(done); return value; },
    },
    "react-native-worklets": { scheduleOnRN: (run: (...args: unknown[]) => void, ...args: unknown[]) => run(...args) },
    "./cover": { FaceCover: ({ on, children }: { on: boolean; children: ReactNode }) => el("Cover", { on }, children) },
    "./backHandler": { useBackLayer: (kind: string, _: unknown, on: boolean) => { layers.push({ kind, on }); } },
    "./edgeSwipe": { commitsDrawer, EDGE_SWIPE, leadingDirection },
    "./haptics": { haptic: { select: () => felt.push("tick") } },
    "./pull": { PULL, pullOpens, pullProgress },
  }, OS as "ios");
  const panel = () => ({ dismiss: "Close menu", edge, onShow: (shown: boolean) => did.push(shown ? "shown" : "gone"), render: (close: (then?: () => void) => void) => el("Panel", { close }) });
  // The Touch Bar: its buttons stay over an open panel, and it hands over a new panel at each press.
  const Bar = () => {
    const press = usePullOpen();
    return el("Bar", { press: (dismiss: string) => press({ ...panel(), dismiss }, { x: 0, y: 0 }) });
  };
  const Edge = () => {
    drag = useEdgeDrag(panel, 335);
    return null;
  };
  const screen = await mount(el(PullHost, null, el(Bar), el(Edge), el(Pull, { panel: allowed ? panel : undefined, onPress: () => did.push("pressed"), children: (press: () => void) => el("Button", { press }) })),
    { createNodeMock: () => ({ measureInWindow: (done: (...frame: number[]) => void) => done(10, 50, 44, 44) }) });
  t.after(screen.unmount);
  const tree = screen.root.root;
  const panels = () => tree.findAllByType("Panel" as never);
  const cover = () => tree.findAllByType("Cover" as never)[0]?.props.on as boolean | undefined;
  const run = (step: () => void) => act(async () => step());
  const tap = () => run(() => tree.findByType("Button" as never).props.press());
  /** The finger down on the button, moved to `y`, and let go. */
  const pull = async (y: number, velocityY = 0, canceled = false) => {
    await run(() => gesture!.onBegin({}));
    assert.equal(panels().length, 1, "ready as the drag starts, so there is no blank frame");
    assert.equal(cover(), false, "out of sight until it is pulled");
    await run(() => { gesture!.onActivate({}); gesture!.onUpdate({ translationY: y }); });
    await run(() => { gesture!.onDeactivate({ translationY: y, velocityY, canceled }); gesture!.onFinalize({}); });
  };
  const finish = () => run(() => settled.splice(0).forEach((done) => done(true)));
  return { tree, felt, did, panels, cover, run, tap, pull, finish, gesture: () => gesture, shut: () => shut!, drag: () => drag!, layers, back: () => back };
}

test("a tap opens the panel from the button, and nothing is mounted until then", async (t) => {
  const view = await show(t);
  assert.equal(view.panels().length, 0);
  await view.tap();
  assert.deepEqual([view.panels().length, view.cover(), view.did], [1, true, ["shown", "focus"]]);
});

test("a full pull and a flick open it, with one tick; a short pull and a push back return it", async (t) => {
  const full = await show(t);
  await full.pull(300);
  assert.deepEqual([full.cover(), full.felt], [true, ["tick"]]);

  const flick = await show(t);
  await flick.pull(30, 900);
  assert.equal(flick.cover(), true);

  for (const [y, velocity, canceled] of [[40, 0, false], [200, -500, false], [200, 0, true]] as const) {
    const view = await show(t);
    await view.pull(y, velocity, canceled);
    await view.finish();
    assert.deepEqual([view.panels().length, view.did.includes("shown")], [0, false], `${y} ${velocity} ${canceled}`);
  }
});

test("a touch that never pulls mounts nothing for good, and leaves the tap to the button", async (t) => {
  const view = await show(t);
  await view.run(() => view.gesture()!.onBegin({}));
  await view.run(() => view.gesture()!.onFinalize({}));
  assert.equal(view.panels().length, 0);
});

test("only a pull downward is taken, so a sideways swipe or a scroll keeps its touch", async (t) => {
  const { gesture } = await show(t);
  assert.deepEqual([gesture()!.activeOffsetY, gesture()!.failOffsetY, gesture()!.failOffsetX, gesture()!.enabled], [8, -8, [-24, 24], true]);
});

test("closing goes back into the button, then does what was waiting, and gives the button back to VoiceOver", async (t) => {
  const view = await show(t);
  await view.tap();
  await view.run(() => view.panels()[0]!.props.close(() => view.did.push("search")));
  assert.equal(view.panels().length, 1, "still on its way back");
  await view.finish();
  assert.deepEqual([view.panels().length, view.did.slice(2)], [0, ["gone", "focus", "search"]]);
});

test("Android's back button closes it, and listens only while it is open", async (t) => {
  const view = await show(t, { OS: "android" });
  assert.equal(view.back(), undefined);
  await view.tap();
  await view.run(() => assert.equal(view.back()!(), true));
  await view.finish();
  assert.deepEqual([view.panels().length, view.back()], [0, undefined]);
});

test("with Reduce Motion the panel only fades, by tap and by pull", async (t) => {
  for (const reduced of [true, false]) {
    const view = await show(t, { reduced });
    await view.pull(300);
    const grown = view.tree.findAllByType("Animated" as never).at(-1)!.props.style.at(-1);
    assert.equal("transform" in grown, !reduced, String(reduced));
  }
});

test("without permission there is no panel and no pull: the button only presses", async (t) => {
  const view = await show(t, { allowed: false });
  assert.equal(view.gesture()!.enabled, false);
  await view.tap();
  assert.deepEqual([view.panels().length, view.did], [0, ["pressed"]]);
});

test("a Touch Bar button closes its own open panel, opens it again, and replaces another one", async (t) => {
  const view = await show(t);
  const press = (dismiss: string) => view.run(() => view.tree.findByType("Bar" as never).props.press(dismiss));
  await press("Close model picker");
  assert.equal(view.cover(), true);
  await press("Close model picker");
  assert.equal(view.cover(), false, "the second press closes it");
  // A press while it is still on its way back opens it.
  await press("Close model picker");
  assert.equal(view.cover(), true);
  await press("Close menu");
  assert.deepEqual([view.panels().length, view.cover()], [1, true], "another button's panel takes its place");
  await press("Close menu");
  await view.finish();
  assert.equal(view.panels().length, 0);
});

/** Where the panel is drawn for the finger at `share` of the way: the last style of its layer. */
const drawnAt = async (view: Awaited<ReturnType<typeof show>>, share: number) => {
  view.drag().progress.value = share;
  await view.run(() => view.drag().begin());
  return view.tree.findAllByType("Animated" as never).at(-1)!.props.style.at(-1) as { opacity: number; transform?: { translateX?: number; scale?: number }[] };
};

test("swiped in from the edge it stays under the finger, opens when let go past the point, and goes back when not", async (t) => {
  const view = await show(t, { edge: true });
  const half = await drawnAt(view, 0.5);
  assert.deepEqual(half.transform, [{ translateX: -167.5 }], "half of its 335 points are in, and it doesn't grow out of the button");
  assert.deepEqual([view.panels().length, view.cover()], [1, false], "nothing can be pressed in it until it is open");
  await view.run(() => view.drag().end(true));
  assert.deepEqual([view.cover(), view.drag().progress.value, view.did.includes("shown")], [true, 1, true]);

  const short = await show(t, { edge: true });
  await short.run(() => short.drag().begin());
  await short.run(() => short.drag().end(false));
  await short.finish();
  assert.deepEqual([short.panels().length, short.did.includes("shown")], [0, false]);
});

test("a tap after a swipe grows the panel out of its button again", async (t) => {
  const view = await show(t, { edge: true });
  await view.run(() => view.drag().begin());
  await view.run(() => view.drag().end(false));
  await view.finish();
  await view.tap();
  const style = view.tree.findAllByType("Animated" as never).at(-1)!.props.style.at(-1);
  assert.deepEqual(style.transform, [{ scale: 1 }]);
});

test("a panel along the edge is swiped away again, however it was opened, and comes back when let go early", async (t) => {
  const view = await show(t, { edge: true });
  await view.tap();
  assert.deepEqual(view.layers.at(-1), { kind: "pane", on: true }, "the page's own edge swipes rest under it");
  const { progress } = view.drag();
  const swipe = (translationX: number, velocityX = 0, canceled = false) => view.run(() => {
    view.shut().onActivate({});
    view.shut().onUpdate({ translationX });
    view.shut().onDeactivate({ translationX, velocityX, canceled });
  });
  await view.run(() => { view.shut().onActivate({}); view.shut().onUpdate({ translationX: -195 }); });
  assert.equal(progress.value, 0.5, "it follows the finger over the screen's 390 points");
  for (const [x, velocity, canceled] of [[-30, 0, false], [-200, 400, false], [-200, 0, true]] as const) {
    await swipe(x, velocity, canceled);
    assert.deepEqual([view.cover(), progress.value], [true, 1], `${x} ${velocity} ${canceled}`);
  }
  await swipe(-90);
  await view.finish();
  assert.equal(view.panels().length, 0);
});

test("a panel that is not along the edge has no sideways swipe", async (t) => {
  const view = await show(t);
  await view.tap();
  assert.equal(view.shut(), undefined);
});
