import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { createStore } from "zustand/vanilla";
import { SweepVisibility } from "../src/ui/sweepVisibility";
import { SHIMMER_PAUSE_MS, SHIMMER_SWEEP_MS } from "../src/ui/shimmerSteps";
import { mount, phoneModule } from "./render-phone";

test("one native pass survives tool changes, rests without frames and stops when hidden", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const visible = createStore<boolean>(() => true);
  const progress = { setValue() {}, interpolate: () => 0 };
  let starts = 0, stops = 0, allowed = true;
  let finish!: (result: { finished: boolean }) => void;
  const { Shimmer } = phoneModule("../src/ui/Shimmer", {
    "./sweepVisibility": { SweepVisibility, still: createStore(() => false) },
    "./useMotion": { useMotion: (on: boolean) => on && allowed, useLoopLedger() {} },
    "@react-native-masked-view/masked-view": { __esModule: true, default: "Mask" },
    "react-native-svg": { __esModule: true, default: "Svg", Defs: "Defs", LinearGradient: "Gradient", Rect: "Rect", Stop: "Stop" },
    "react-native": {
      View: "View", StyleSheet: {}, useAnimatedValue: () => progress, Easing: { linear: (t: number) => t },
      Animated: { View: "AnimatedView", timing: (_: unknown, config: Record<string, unknown>) => {
        assert.equal(config.useNativeDriver, true);
        assert.equal(config.isInteraction, false);
        assert.equal(config.duration, SHIMMER_SWEEP_MS);
        return { start(done: typeof finish) { starts++; finish = done; }, stop() { stops++; } };
      } },
    },
  });
  const render = (word: string) => el(SweepVisibility.Provider, { value: visible }, el(Shimmer, { smooth: true, on: true, lit: word }, word));
  const screen = await mount(render("Thinking"));
  t.after(screen.unmount);
  const measure = async (width: number) => act(async () => {
    for (const v of screen.root.root.findAllByType("View" as never)) v.props.onLayout?.({ nativeEvent: { layout: { width } } });
  });
  assert.equal(starts, 0);
  await measure(100);
  assert.equal(starts, 1);
  await act(async () => screen.root.update(render("Searching 5 websites")));
  await measure(205);
  assert.equal(starts, 1);
  const overlay = screen.root.root.findAllByType("AnimatedView" as never)[0];
  assert.equal(overlay.props.accessibilityElementsHidden, true);
  assert.equal(overlay.props.pointerEvents, "none");
  finish({ finished: true });
  t.mock.timers.tick(SHIMMER_PAUSE_MS - 1);
  assert.equal(starts, 1);
  t.mock.timers.tick(1);
  assert.equal(starts, 2);
  finish({ finished: true });
  await act(async () => visible.setState(false, true));
  t.mock.timers.tick(SHIMMER_PAUSE_MS * 2);
  assert.equal(starts, 2);
  assert.equal(stops, 1);
  allowed = false;
  await act(async () => visible.setState(true, true));
  assert.equal(screen.root.root.findAllByType("Mask" as never).length, 0);
  assert.equal(starts, 2);
  allowed = true;
  await act(async () => screen.root.update(render("Reading")));
  assert.equal(starts, 3);
  await act(async () => screen.root.update(el("Reply")));
  finish({ finished: true }); // A late native callback must not resurrect a removed row.
  t.mock.timers.tick(SHIMMER_PAUSE_MS * 2);
  assert.equal(starts, 3);
  assert.equal(stops, 2);
});
