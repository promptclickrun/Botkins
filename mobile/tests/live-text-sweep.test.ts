import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { createStore } from "zustand/vanilla";
import { countPhoneTimers } from "./phone-timers";
import { mount, phoneModule } from "./render-phone";

test("the dots and arc loop without a rest, the label sweep rests, and hiding stops both", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const visible = createStore<boolean>(() => true);
  const progress = { setValue() {}, interpolate: (config: unknown) => config };
  let starts = 0, stops = 0, loops = 0, loopStops = 0, allowed = true;
  let finish!: (result: { finished: boolean }) => void;
  const native = {
    View: "View", StyleSheet: {}, useAnimatedValue: () => progress, Easing: { linear: (t: number) => t },
    Animated: { View: "AnimatedView", loop: (pass: { duration: unknown }) => {
      assert.equal(pass.duration, motion.LOOP_MS);
      return { start() { loops++; }, stop() { loopStops++; } };
    }, timing: (value: unknown, config: Record<string, unknown>) => {
      assert.equal(value, progress);
      assert.equal(config.useNativeDriver, true);
      assert.equal(config.isInteraction, false);
      if (config.duration !== motion.PASS_MS) return { duration: config.duration };
      return { start(done: typeof finish) { starts++; finish = done; }, stop() { stops++; } };
    } },
  };
  const motion = phoneModule("../src/ui/chatMotion", {
    "react-native": native, "./useMotion": { useMotion: (on: boolean) => on && allowed, useLoopLedger() {} },
  });
  const svg = { __esModule: true, default: "Svg", Circle: "Circle", Path: "Path", Defs: "Defs", LinearGradient: "Gradient", Rect: "Rect", Stop: "Stop" };
  const { Shimmer } = phoneModule("../src/ui/Shimmer", {
    "./chatMotion": motion, "react-native": native, "react-native-svg": svg,
    "@react-native-masked-view/masked-view": { __esModule: true, default: "Mask" },
  });
  const shared = {
    "react-native": native, "@/ui/chatMotion": motion,
    "@/ui": { useTheme: () => ({ colors: {}, type: { callout: { lineHeight: 20 } } }), tint: () => "", Markdown: "Markdown" },
  };
  const { Ripple } = phoneModule("../src/features/chat/Ripple", shared);
  const { UpdateBody } = phoneModule("../src/features/chat/Aside", {
    ...shared, "react-native-svg": svg, "@/ui/Shimmer": { Shimmer }, "@/state/chatPrefs": { useChatPrefs: () => true },
    "@/features/artifacts/ArtifactBits": {}, "@/features/artifacts/logic": {}, "@/features/artifacts/data": { useMessageLinks: () => ({}) },
  });
  const render = (word: string) => el(motion.ChatMotion, { active: true, inView: visible },
    el(Ripple), el(UpdateBody, { text: word, active: true, canvas: true }), el(Shimmer, { on: true, lit: word }, word));
  const screen = await mount(render("Thinking"));
  t.after(screen.unmount);
  const measure = async (width: number) => act(async () => {
    for (const v of screen.root.root.findAllByType("View" as never)) v.props.onLayout?.({ nativeEvent: { layout: { width } } });
  });
  assert.equal(starts, 1);
  const transforms = screen.root.root.findAllByType("AnimatedView" as never).map(node => node.props.style.transform[0]);
  const waves = transforms.slice(0, 3).map(t => t.translateY.outputRange);
  assert.equal(waves.length, 3);
  assert.deepEqual(waves.map(values => values.indexOf(-5)), [10, 16, 22]);
  assert.ok(waves[2].at(-2) < 0, "the last dot is still landing as the loop restarts");
  for (const wave of waves) {
    assert.ok(wave[0] === 0 && wave.at(-1) === 0);
    assert.ok(wave.every((v: number, i: number) => !i || Math.abs(v - wave[i - 1]) < 1));
  }
  const spin = transforms[3].rotate.outputRange;
  assert.deepEqual(spin, ["0deg", "360deg"]);
  assert.equal(loops, 1);
  await measure(100);
  assert.equal(starts, 1);
  await act(async () => screen.root.update(render("Searching 5 websites")));
  await measure(205);
  assert.equal(starts, 1);
  const overlay = screen.root.root.findByProps({ accessibilityElementsHidden: true });
  assert.equal(overlay.props.accessibilityElementsHidden, true);
  assert.equal(overlay.props.pointerEvents, "none");
  finish({ finished: true });
  t.mock.timers.tick(motion.REST_MS - 1);
  assert.equal(starts, 1);
  t.mock.timers.tick(1);
  assert.equal(starts, 2);
  assert.equal(loops, 1, "the sweep's passes never restart the loop");
  finish({ finished: true });
  await act(async () => visible.setState(false, true));
  assert.equal(loopStops, 1);
  t.mock.timers.tick(motion.REST_MS * 2);
  assert.equal(starts, 2);
  assert.equal(stops, 1);
  const still = screen.root.root.findAllByType("AnimatedView" as never);
  assert.deepEqual(still.map(n => n.props.style.transform[0]), [{ translateY: 0 }, { translateY: 0 }, { translateY: 0 }, { rotate: "0deg" }]);
  allowed = false;
  await act(async () => visible.setState(true, true));
  assert.equal(screen.root.root.findAllByType("Mask" as never).length, 0);
  assert.equal(starts, 2);
  allowed = true;
  await act(async () => screen.root.update(render("Reading")));
  assert.equal(starts, 3);
  await act(async () => screen.root.update(el("Reply")));
  finish({ finished: true }); // A late native callback must not resurrect a removed row.
  t.mock.timers.tick(motion.REST_MS * 2);
  assert.equal(starts, 3);
  assert.equal(stops, 2);
});

test("ten seconds of visible work uses four JS rest timers and no animation frame timers", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const timers = countPhoneTimers(t);

  let finish: ((result: { finished: boolean }) => void) | undefined;
  const phase = { setValue() {} };
  const motion = phoneModule("../src/ui/chatMotion", {
    "./useMotion": { useMotion: (on: boolean) => on, useLoopLedger() {} },
    "react-native": {
      useAnimatedValue: () => phase, Easing: { linear: (t: number) => t },
      Animated: {
        timing: () => ({ start(done: typeof finish) { finish = done; }, stop() { finish = undefined; } }),
        loop: () => ({ start() {}, stop() {} }),
      },
    },
  });
  const visible = createStore<boolean>(() => true);
  const screen = await mount(el(motion.ChatMotion, { active: true, inView: visible }, el("Feed")));
  t.after(screen.unmount);
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(motion.PASS_MS);
    assert.deepEqual(timers.snapshot().active, []);
    finish!({ finished: true });
    assert.equal(timers.snapshot().active.length, 1);
    t.mock.timers.tick(motion.REST_MS);
  }
  t.mock.timers.tick(10_000 - 4 * (motion.PASS_MS + motion.REST_MS));
  const after = timers.snapshot().fired["ui/chatMotion.tsx"];
  assert.equal(after, 4);
  assert.equal(timers.snapshot().peak, 1);
  await act(async () => visible.setState(false, true));
  t.mock.timers.tick(60_000);
  assert.deepEqual(timers.snapshot().active, []);
  assert.equal(timers.snapshot().fired["ui/chatMotion.tsx"], after);
  t.diagnostic(JSON.stringify({ sharedRestTicks: after, hiddenTicks: 0 }));
});
