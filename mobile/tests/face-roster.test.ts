// Face Home's animation work on the phone (src/features/face/RosterWindow.tsx, BandFace.tsx and
// BotAvatar's calm face): the same six visible bots cost the same in a roster of 6, 30 or 100, and a
// roster nobody can see costs nothing.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement as el, useState } from "react";
import { create } from "zustand";
import { mount, phoneModule } from "./render-phone";

const HEIGHT = 480, BAND = 80, MINUTE = 60_000;
const HEADS = ["Mallow", "Orbit", "Clover", "Wisp", "Ripple", "Dune"];
const DOING = ["working", "thinking", "idle", "waiting", "talking", "sleeping"];

async function roster(t: TestContext, count: number, options: { reader?: boolean } = {}) {
  const allowed = create(() => ({ on: true }));
  let scroll = 0;
  /** Animations started, by bot. */
  const passes: Record<string, number> = {};
  let measured = 0;
  const View = "View";
  /** The face being drawn, so that its animated values know whose they are. */
  let drawing = "";
  const value = () => useState(() => ({ owner: drawing, setValue() {}, interpolate: () => 0 }))[0];
  const animation = (owner: string) => ({ owner, start: () => { passes[owner] = (passes[owner] ?? 0) + 1; }, stop() {} });
  const native = {
    View, ScrollView: "ScrollView", I18nManager: { isRTL: false },
    AccessibilityInfo: { isScreenReaderEnabled: async () => !!options.reader, isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) },
    Animated: { View: "AnimatedView", timing: (of: { owner: string }) => animation(of.owner), sequence: (parts: { owner: string }[]) => animation(parts[0]!.owner), loop: () => assert.fail("no loop on Home") },
    Easing: { linear: (v: number) => v, ease: (v: number) => v, inOut: (e: unknown) => e }, useAnimatedValue: value,
  };
  const faceMotion = phoneModule("../src/ui/faceMotion", { "react-native": native, "./useMotion": { useMotion: (on: boolean) => allowed((s) => s.on) && on }, "./useOnShow": {}, "@/state/useAppActive": {} });
  const { BotAvatar } = phoneModule("../src/ui/BotAvatar", {
    "react-native": native, "expo-image": { Image: "Image" },
    "react-native-svg": { __esModule: true, default: "Svg", Circle: "Circle", Ellipse: "Ellipse", G: "G", Path: "Path", Text: "SvgText" },
    "@/state/useAppActive": { useAppActive: () => true }, "@/state/ledger": { trackResource: () => ({ bump() {}, release() {} }) },
    "@/data/downloadedFaces": { useFaces: () => null },
    "@/data/botLook": { lookOf: (bot: { look: object }) => bot.look, resolveLook: (look: { head: string }) => ({ head: { name: look.head, left: 85, right: 158, y: 121, tx: 0, ty: 0, scale: 1 }, eyes: "oval", ink: "black", image: 1 }) },
    "@/state/prefs": { usePrefs: (pick: (p: object) => unknown) => pick({ avatarAnimations: true }) },
    "./useOnShow": { useOnShow: () => true }, "./avatarMotion": { useAvatarMotion: () => false },
  });
  const ui = { BotAvatar: (props: { bot: { look: { head: string } } }) => { drawing = props.bot.look.head; return el(BotAvatar, props as never); }, ...faceMotion };
  const flight = { away: { value: 0 }, useFlight: () => null, useFlightReveal: (run: (id: string) => boolean) => { reveal = run; } };
  let reveal: (id: string) => boolean = () => false;
  const { RosterWindow } = phoneModule("../src/features/face/RosterWindow", {
    "@/ui/EdgeFree": { EdgeFree: ({ children }: { children: unknown }) => children },
    "react-native": native, "react-native-reanimated": { __esModule: true, default: { View: "AnimatedView" }, useAnimatedStyle: () => ({}) },
    "@/ui": ui, "./FaceFlight": flight,
  });
  const { BandFace } = phoneModule("../src/features/face/BandFace", { "react-native": native, "@/ui": ui });
  const cells = Array.from({ length: count }, (_, i) => ({ id: "bot" + i, paint: { x: 0, y: i * BAND, width: 390, height: BAND } }));
  const refs = new Map<string, { current: null }>();
  const render = (cell: { id: string }, near: boolean) => {
    const i = Number(cell.id.slice(3));
    if (!refs.has(cell.id)) refs.set(cell.id, { current: null });
    return el("Band", { id: cell.id }, near && el(BandFace, { bot: { id: cell.id, look: { head: HEADS[i % 6] + i } }, state: DOING[i % 6], size: 60, face: refs.get(cell.id)! }));
  };
  // A host view answers with where it is: the frame, or the band it is in.
  const nodes = { createNodeMock: (element: { type: string; props: Record<string, any> }) => ({
    scrollTo: ({ y }: { y: number }) => { scroll = y; },
    measureInWindow(done: (...box: number[]) => void) {
      measured++;
      const id = [...refs].find(([, ref]) => (ref.current as unknown) === this)?.[0];
      if (id) done(0, Number(id.slice(3)) * BAND - scroll, 60, 60);
      else done(0, 0, 390, HEIGHT);
    },
  }) } as never;
  const screen = await mount(el(RosterWindow, { frame: { x: 0, y: 0, width: 390, height: HEIGHT }, height: Math.max(HEIGHT, count * BAND), cells, render }), nodes);
  t.after(screen.unmount);
  const tree = screen.root.root;
  const bands = () => tree.findAllByType("Band" as never).map((band) => band.props.id as string);
  const faces = () => tree.findAllByType("Image" as never).length;
  return {
    bands, faces, allowed, reveal: (id: string) => act(async () => { reveal(id); }), scroll: () => scroll,
    async to(y: number) {
      scroll = y;
      await act(async () => tree.findByType("ScrollView" as never).props.onScroll({ nativeEvent: { contentOffset: { y } } }));
      await act(async () => t.mock.timers.tick(200));
    },
    /** What one minute costs: started animations by bot, and layout reads. */
    async minute() {
      for (const name of Object.keys(passes)) delete passes[name];
      measured = 0;
      for (let i = 0; i < 60; i++) await act(async () => t.mock.timers.tick(MINUTE / 60));
      return { passes: { ...passes }, measured };
    },
  };
}

test("the same six visible bots cost the same in a roster of 6, 30 and 100, and nothing when they can't be seen", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const seen: Record<number, Record<string, number>> = {};
  for (const count of [6, 30, 100]) {
    const home = await roster(t, count);
    assert.deepEqual(home.bands(), Array.from({ length: Math.min(count, 12) }, (_, i) => "bot" + i), "what shows and one screen more, in order");
    const { passes, measured } = await home.minute();
    seen[count] = passes;
    assert.equal(measured, 0, "nothing is measured at rest");
    // In the background, under a sheet, or with motion off, no timer is left.
    await act(async () => home.allowed.setState({ on: false }));
    assert.deepEqual(await home.minute(), { passes: {}, measured: 0 });
    await act(async () => home.allowed.setState({ on: true }));
    assert.deepEqual(Object.keys((await home.minute()).passes).sort(), Object.keys(passes).sort());
  }
  assert.deepEqual(Object.keys(seen[6]!).sort(), ["Clover2", "Mallow0", "Orbit1", "Ripple4", "Wisp3"], "the sleeping one is still");
  assert.deepEqual(seen[30], seen[6]);
  assert.deepEqual(seen[100], seen[6]);
});

test("scrolling mounts what is near and moves only what is on screen", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const home = await roster(t, 100);
  await home.to(50 * BAND);
  assert.deepEqual(home.bands(), Array.from({ length: 18 }, (_, i) => "bot" + (44 + i)));
  const ids = Object.keys((await home.minute()).passes).map((name) => Number(name.replace(/\D/g, "")));
  assert.deepEqual(ids.sort((a, b) => a - b), [50, 51, 52, 54, 55], "53 is asleep");
  await home.reveal("bot52");
  assert.equal(home.scroll(), 50 * BAND, "a band in view stays where it is");
  await home.reveal("bot90");
  assert.ok(home.bands().includes("bot90") && home.scroll() > 84 * BAND, "one that isn't is brought into view");
});

test("a screen reader finds every band, and only the near ones hold a drawing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const home = await roster(t, 100, { reader: true });
  assert.equal(home.bands().length, 100);
  assert.equal(home.faces(), 12);
});
