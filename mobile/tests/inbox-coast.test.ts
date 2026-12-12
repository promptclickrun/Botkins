import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, useEffect, useRef } from "react";
import { mount, phoneModule } from "./render-phone";
import { coastArt } from "../../desktop/src/shared/inboxCoastArt";

test("the coast uses a single visible clock and keeps its paths between sky updates", async () => {
  const frame = {
    sky: ["#101936", "#29335d", "#605c88"], water: "#253b5d", ridge: "#303556", shore: "#101d35", light: "#e6ebff",
    sunX: 0.71, sunY: 1.32, daylight: 0, stars: 1, cloud: 0, fog: 0, rain: 0, snow: 0, hail: 0, storm: 0, wind: 0, direction: 0,
  };
  const clocks = new Set<(event: { timestamp: number }) => void>();
  let paints = 0, allowed = true, complete: (finished: boolean) => void;
  const { InboxCoast } = phoneModule("../src/features/home/InboxCoast", {
    "react-native": { View: "View", StyleSheet: { absoluteFill: {} } },
    "react-native-svg": {
      __esModule: true, default: "Svg", Defs: "Defs", LinearGradient: "LinearGradient", RadialGradient: "RadialGradient", Stop: "Stop",
      Path: (props) => { paints++; return el("Path", props); },
    },
    "react-native-reanimated": {
      __esModule: true, default: { View: "Animated" }, cancelAnimation() {}, withTiming: (v, _, done) => { complete = done; return v; },
      useSharedValue: (value) => useRef({ value }).current, useAnimatedStyle: (fn) => fn(),
      useFrameCallback: (tick) => useEffect(() => { clocks.add(tick); return () => { clocks.delete(tick); }; }, [tick]),
    },
    "react-native-worklets": { scheduleOnRN: (fn, ...args) => fn(...args) },
    "@/ui/useMotion": { useMotion: (enabled) => enabled && allowed, useLoopLedger() {} },
  });
  const draw = (active: boolean) => el(InboxCoast, { frame: { ...frame }, active });
  const screen = await mount(draw(true));
  assert.equal(clocks.size, 0);
  await act(async () => screen.root.root.findByType("View").props.onLayout({ nativeEvent: { layout: { width: 402, height: 238 } } }));
  assert.equal(clocks.size, 1);
  assert.ok(paints > 0);
  const layers = screen.root.root.findAllByType("Svg").length;
  const before = paints;
  for (let timestamp = 10; timestamp < 1000; timestamp += 10) clocks.forEach(tick => tick({ timestamp }));
  await act(async () => screen.root.update(draw(true)));
  assert.equal(paints, before, "unchanged sky should not be redrawn");
  await act(async () => screen.root.update(draw(false)));
  assert.equal(clocks.size, 0);
  allowed = false;
  await act(async () => screen.root.update(draw(true)));
  assert.equal(clocks.size, 0);
  assert.equal(screen.root.root.findAllByType("Svg").length, layers);
  allowed = true;
  await act(async () => screen.root.update(el(InboxCoast, { frame: { ...frame, rain: 1 }, active: true })));
  assert.equal(clocks.size, 1);
  const during = screen.root.root.findAllByType("Svg").length;
  assert.ok(during > 2 * layers);
  await act(async () => complete(true));
  assert.equal(screen.root.root.findAllByType("Svg").length, during - layers);
  await screen.unmount();
  assert.equal(clocks.size, 0);
});

test("an interrupted fade keeps both disks and reflected light together, ignoring late completions", async t => {
  const frame = {
    sky: ["#83bde4", "#ffb477", "#ffdf98"] as [string, string, string], water: "#477ca7", ridge: "#455979", shore: "#253e55", light: "#fff9ce",
    sunX: 0.55, sunY: 0.8, daylight: 1, stars: 0, cloud: 0, fog: 0, rain: 0, snow: 0, hail: 0, storm: 0, wind: 0, direction: 0,
  };
  const queue: (() => void)[] = [];
  let finish: (finished: boolean) => void;
  const { InboxCoast } = phoneModule("../src/features/home/InboxCoast", {
    "react-native": { View: "View", StyleSheet: { absoluteFill: {} } },
    "react-native-svg": { __esModule: true, default: "Svg", Defs: "Defs", LinearGradient: "LinearGradient", RadialGradient: "RadialGradient", Stop: "Stop", Path: "Path" },
    "react-native-reanimated": {
      __esModule: true, default: { View: "Animated" }, cancelAnimation() {}, useFrameCallback() {}, useAnimatedStyle: fn => fn,
      withTiming: (to, _, done) => { if (to === 1) finish = done; return { to }; },
      // Leave each UI-thread animation halfway from its actual starting value.
      useSharedValue: initial => useRef({
        n: initial, get value() { return this.n; },
        set value(v) { this.n = typeof v === "number" ? v : (this.n + v.to) / 2; },
      }).current,
    },
    "react-native-worklets": { scheduleOnRN: (fn, ...args) => queue.push(() => fn(...args)) },
    "@/ui/useMotion": { useMotion: enabled => enabled, useLoopLedger() {} },
  });
  const draw = (sunX: number) => el(InboxCoast, { frame: { ...frame, sunX }, active: true });
  const screen = await mount(draw(0.55));
  t.after(screen.unmount);
  const layout = { width: 402, height: 238 };
  await act(async () => screen.root.root.findByType("View").props.onLayout({ nativeEvent: { layout } }));
  const layers = coastArt(frame, layout.width, layout.height);
  function centers() {
    const nodes = screen.root.root.findAllByType("Svg");
    assert.equal(nodes.length, 2 * layers.length);
    return [0, layers.length].map(offset => ["sun", "glint", "shimmer"].map(name => {
      const index = offset + layers.findIndex(l => l.name === name);
      const [box, read] = nodes[index].parent!.props.style;
      return box.left + box.width / 2 + read().transform[0].translateX;
    }));
  }
  await act(async () => screen.root.update(draw(0.68)));
  finish(true); // Already enqueued on JS when a newer forecast interrupts.
  await act(async () => screen.root.update(draw(0.87)));
  const [back, front] = centers();
  for (const x of [...back, ...front]) assert.ok(Math.abs(x - 277.38) < 0.01, `misaligned light: ${back} / ${front}`);
  assert.equal(queue.length, 1);
  await act(async () => queue.shift()!());
  assert.deepEqual(centers(), [back, front]);
  finish(true);
  await act(async () => queue.shift()!());
  assert.equal(screen.root.root.findAllByType("Svg").length, layers.length);
});
