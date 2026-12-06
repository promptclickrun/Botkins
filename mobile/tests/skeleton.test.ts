// The phone's Skeleton (src/ui/Skeleton.tsx): placeholder rows for a chip or filter press.
// 1. Nothing before 120ms by default, then a "Loading" progressbar with the asked rows.
// 2. The band steps only while motion is allowed; with Reduce Motion the rows stay still and no
//    timer runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";

function load(reduced: boolean) {
  const values: number[] = [];
  const mod = phoneModule("../src/ui/Skeleton", {
    "@react-native-masked-view/masked-view": { __esModule: true, default: "MaskedView" },
    "react-native": {
      Animated: { View: "AnimatedView" },
      StyleSheet: { absoluteFill: {} },
      View: "View",
      useAnimatedValue: () => ({ setValue: (v: number) => values.push(v), interpolate: () => 0 }),
    },
    "react-native-svg": { __esModule: true, default: "Svg", Defs: "Defs", LinearGradient: "LinearGradient", Rect: "Rect", Stop: "Stop" },
    "@/state/prefs": { usePrefs: (sel: (p: { backdrop: string }) => unknown) => sel({ backdrop: "clean" }) },
    // useMotion joins the Animations switch, Reduce Motion, on show and the app in front.
    "./useMotion": { useMotion: (enabled = true) => enabled && !reduced, useLoopLedger: () => {} },
    "./LoadingGrid": { LOADING_GRID_DELAY_MS: 120 },
    "./shimmerSteps": {
      startShimmerSteps: (p: { setValue(v: number): void }) => {
        p.setValue(0.5);
        return () => {};
      },
    },
    "./theme": {
      space: { md: 12 },
      tint: (c: string) => c,
      useTheme: () => ({ colors: { sunken: "#eee", raised: "#fff", lineStrong: "#999", ink: "#111" }, dark: false }),
    },
  });
  return { Skeleton: mod.Skeleton, values };
}

async function laidOut(screen: Awaited<ReturnType<typeof mount>>) {
  const block = screen.root.root.find((node) => typeof node.props.onLayout === "function");
  await act(async () => block.props.onLayout({ nativeEvent: { layout: { width: 320, height: 300 } } }));
}

test("Skeleton waits 120ms, then draws its rows in a Loading progressbar", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { Skeleton } = load(false);
  const screen = await mount(el(Skeleton, { rows: 3, avatar: 40 }));
  t.after(screen.unmount);
  assert.equal(screen.root.toJSON(), null, "no flash on a fast switch");
  await act(async () => t.mock.timers.tick(120));
  const region = screen.root.root.find((node) => node.props.accessibilityRole === "progressbar");
  assert.equal(region.props.accessibilityLabel, "Loading");
  const avatars = screen.root.root.findAll((node) => node.type === ("View" as never) && node.props.style?.width === 40 && node.props.style?.borderRadius === 20);
  assert.equal(avatars.length, 3);
});

test("the band steps with motion allowed and is not drawn with Reduce Motion", async () => {
  const moving = load(false);
  const a = await mount(el(moving.Skeleton, { delay: 0 }));
  await laidOut(a);
  assert.equal(a.root.root.findAll((node) => node.type === ("MaskedView" as never)).length, 1);
  assert.ok(moving.values.includes(0.5), "the stepped band started");
  await a.unmount();

  const still = load(true);
  const b = await mount(el(still.Skeleton, { delay: 0 }));
  await laidOut(b);
  assert.equal(b.root.root.findAll((node) => node.type === ("MaskedView" as never)).length, 0, "no band");
  assert.ok(!still.values.includes(0.5), "no steps run");
  await b.unmount();
});
