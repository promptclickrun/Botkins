// The scroll timeline beside the iPhone Duo's Touch Bar: when it stands in that strip, and where.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createContext, createElement as el } from "react";
import { createChatViewport } from "../src/features/chat/scroll";
import { TIMELINE_STRIP_REACH, timelineStrip } from "../src/features/chat/scrollTimelineModel";
import { chatTimeline } from "../src/features/chat/turn";
import { RAIL_STATUS } from "../src/ui/duoLayout";
import { mount, phoneModule } from "./render-phone";

const cover = (rail: "left" | "right" | null, width = 466, height = 678) => ({
  rail, left: rail === "left" ? 84 : 0, right: rail === "right" ? 84 : 0, viewport: { width, height },
});

test("only a transcript that meets the strip uses it, under the status icons and clear of the bottom", () => {
  assert.deepEqual(timelineStrip({ x: 0, y: 0, width: 382, height: 678 }, cover("right")), { side: "right", top: RAIL_STATUS, bottom: 24 });
  assert.deepEqual(timelineStrip({ x: 84, y: 0, width: 382, height: 678 }, cover("left")), { side: "left", top: RAIL_STATUS, bottom: 24 });
  // No vertical bar, or a work pane between the chat and the bar.
  assert.equal(timelineStrip({ x: 0, y: 0, width: 466, height: 678 }, cover(null)), null);
  assert.equal(timelineStrip({ x: 0, y: 0, width: 465, height: 669 }, cover("right", 951, 669)), null);
  assert.equal(timelineStrip({ x: 486, y: 0, width: 381, height: 669 }, cover("right", 951, 669))?.side, "right");
  // Too little left under the status icons: it stays over the transcript.
  assert.equal(timelineStrip({ x: 0, y: 0, width: 382, height: 390 }, cover("right", 466, 390)), null);
});

const chat = (turns: number) => chatTimeline({
  messages: Array.from({ length: turns }, (_, i) => ({ role: "user" as const, text: "Question " + i, time: 1_764_000_000_000 + i * 60_000 })),
  from: 0, runs: {}, timeline: true, group: false, prefs: { activity: "compact", thinking: "hide", timestamps: true },
}).reverse();

async function timeline(t: { after: (run: () => unknown) => void }, props: object, rtl = false) {
  const { ScrollTimeline } = phoneModule("../src/features/chat/ScrollTimeline", {
    "react-native": { I18nManager: { isRTL: rtl }, StyleSheet: { hairlineWidth: 1 }, View: "View" },
    "react-native-gesture-handler": { GestureDetector: ({ children }: { children: unknown }) => children, useCompetingGestures: () => ({}), usePanGesture: () => ({}), useTapGesture: () => ({}) },
    "react-native-reanimated": { __esModule: true, default: { View: "Animated" }, useAnimatedStyle: (style: () => object) => style(), useReducedMotion: () => false, useSharedValue: (value: unknown) => ({ value }), withTiming: (value: unknown) => value },
    "react-native-worklets": { scheduleOnRN() {} },
    "@/ui": { haptic: { select() {} }, radius: {}, T: "T", useTheme: () => ({ colors: {} }) },
    "./MessageDates": { MessageTimestamp: createContext(() => "") },
  });
  const viewport = createChatViewport();
  const screen = await mount(el(ScrollTimeline, { chatId: "c", data: chat(12), viewport, top: 100, bottom: 80, atLatest: true, onJump() {}, ...props }));
  t.after(screen.unmount);
  await act(async () => viewport.timeline.poke());
  const nodes = screen.root.root.findAllByType("Animated" as never);
  const flat = (style: unknown) => Object.assign({}, ...[style].flat(3).filter(Boolean)) as Record<string, unknown>;
  return { outer: nodes[0] && flat(nodes[0].props.style), tick: nodes[1] && flat(nodes[1].props.style), viewport };
}

test("in the strip it reaches past the chat's edge on the bar's side; without one nothing changes", async (t) => {
  const plain = await timeline(t, {});
  assert.deepEqual([plain.outer!.left, plain.outer!.right, plain.outer!.top, plain.outer!.bottom, plain.outer!.alignItems, plain.tick!.right], [0, 0, 110, 94, "flex-end", 4]);
  const right = await timeline(t, { strip: { side: "right", top: 248, bottom: 24 } });
  assert.deepEqual([right.outer!.left, right.outer!.right, right.outer!.top, right.outer!.bottom, right.outer!.alignItems, right.tick!.right], [0, -TIMELINE_STRIP_REACH, 248, 24, "flex-end", 4]);
  const left = await timeline(t, { strip: { side: "left", top: 248, bottom: 24 } });
  assert.deepEqual([left.outer!.left, left.outer!.right, left.outer!.alignItems, left.tick!.left, left.tick!.right], [-TIMELINE_STRIP_REACH, 0, "flex-start", 4, undefined]);
  // Right-to-left: the system swaps `left` and `right`, so the style names swap to keep the physical side.
  const mirrored = await timeline(t, { strip: { side: "right", top: 248, bottom: 24 } }, true);
  assert.deepEqual([mirrored.outer!.left, mirrored.outer!.alignItems, mirrored.tick!.left], [-TIMELINE_STRIP_REACH, "flex-start", 4]);
});

test("a short chat has no timeline, in the strip or out", async (t) => {
  for (const strip of [null, { side: "right", top: 248, bottom: 24 }]) {
    assert.equal((await timeline(t, { data: chat(1), strip })).outer, undefined);
  }
});

test("the transcript is measured again when the phone folds, and a sheet's chat never takes the strip", async (t) => {
  let frame = [0, 0, 382, 678];
  let shape: ReturnType<typeof cover> = cover("right");
  const { useTimelineStrip } = phoneModule("../src/features/chat/useTimelineStrip", { "@/ui/useShape": { useShape: () => shape } });
  let strip: unknown;
  const Probe = ({ ok }: { ok: boolean }) => {
    const found = useTimelineStrip(ok);
    strip = found.strip;
    return el("View", { ref: found.ref, onLayout: found.onLayout });
  };
  const screen = await mount(el(Probe, { ok: true }), { createNodeMock: () => ({ measureInWindow: (done: (...frame: number[]) => void) => done(...frame) }) });
  t.after(screen.unmount);
  assert.deepEqual(strip, { side: "right", top: RAIL_STATUS, bottom: 24 });
  // Unfolded to a screen with no vertical bar, then turned so the bar is on the left.
  frame = [0, 0, 669, 951];
  shape = cover(null, 669, 951);
  await act(async () => screen.root.update(el(Probe, { ok: true })));
  assert.equal(strip, null);
  frame = [84, 0, 382, 678];
  shape = cover("left");
  await act(async () => screen.root.update(el(Probe, { ok: true })));
  assert.deepEqual(strip, { side: "left", top: RAIL_STATUS, bottom: 24 });
  await act(async () => screen.root.update(el(Probe, { ok: false })));
  assert.equal(strip, null);
});
