// Focused tests for the iPad resizable Threads side menu & mobile performance fixes:
// 1. clampThreadsMenuWidth: default, min/max bounds, sticky chat-room clamping, auto-close overlay cap, book fold.
// 2. readPrefs: validates threadsMenuMode ("auto-close" | "sticky") and threadsMenuWidth.
// 3. BotAvatar: singleton AccessibilityInfo subscription across many rows + static StillAvatar fast path.
// 4. frameCache: prefetch deduplication, LRU eviction at FRAME_CACHE_LIMIT, error cleanup, computer-switch clear.
// 5. PaneSheet & IPadThreadsDrawer structural invariants (rich_ui keyed by frame, flush full-height sidebar in both modes).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement as el } from "react";
import {
  clampThreadsMenuWidth,
  listWidth,
  type Shape,
  THREADS_MENU_CHAT_MIN_WIDTH,
  THREADS_MENU_MAX_WIDTH,
  THREADS_MENU_MIN_WIDTH,
} from "../src/ui/shape";
import { mount, phoneModule } from "./render-phone";

const flatIPad: Shape = { rail: null, wide: true, pose: "flat", left: 0, right: 0, tabRoom: 76, fold: null };
const bookDuo: Shape = { rail: null, wide: true, pose: "book", left: 0, right: 0, tabRoom: 0, fold: { x: 392, y: 0, width: 24, height: 800 } };

test("clampThreadsMenuWidth enforces defaults, min/max, sticky chat room, auto-close cap, and book fold", () => {
  assert.equal(clampThreadsMenuWidth(null, flatIPad, 1024, "auto-close"), listWidth(flatIPad, 1024));
  assert.equal(clampThreadsMenuWidth(null, flatIPad, 1024, "sticky"), listWidth(flatIPad, 1024));

  // Clamps too-narrow and too-wide values.
  assert.equal(clampThreadsMenuWidth(100, flatIPad, 1366, "sticky"), THREADS_MENU_MIN_WIDTH);
  assert.equal(clampThreadsMenuWidth(900, flatIPad, 1366, "sticky"), THREADS_MENU_MAX_WIDTH);
  assert.equal(clampThreadsMenuWidth(900, flatIPad, 1366, "auto-close"), THREADS_MENU_MAX_WIDTH);

  // Sticky mode on 768pt portrait iPad leaves at least THREADS_MENU_CHAT_MIN_WIDTH for the chat pane.
  assert.equal(clampThreadsMenuWidth(500, flatIPad, 768, "sticky"), 768 - THREADS_MENU_CHAT_MIN_WIDTH);
  // Auto-close overlay on 768pt portrait can be wider without crushing the chat pane beneath.
  assert.equal(clampThreadsMenuWidth(500, flatIPad, 768, "auto-close"), 500);
  assert.equal(clampThreadsMenuWidth(600, flatIPad, 600, "auto-close"), Math.round(600 * 0.72));

  // Book pose honors the physical hinge width.
  assert.equal(clampThreadsMenuWidth(260, bookDuo, 808, "sticky"), 392);
  assert.equal(clampThreadsMenuWidth(null, bookDuo, 808, "auto-close"), 392);
});

test("readPrefs validates threadsMenuMode and threadsMenuWidth cleanly", () => {
  const { readPrefs } = phoneModule("../src/state/prefs", {
    "@/state/keep": { keep: () => {}, readKept: () => null },
  });

  const defaults = readPrefs({});
  assert.equal(defaults.threadsMenuMode, "auto-close");
  assert.equal(defaults.threadsMenuWidth, null);

  const valid = readPrefs({ threadsMenuMode: "sticky", threadsMenuWidth: 380 });
  assert.equal(valid.threadsMenuMode, "sticky");
  assert.equal(valid.threadsMenuWidth, 380);

  const invalid = readPrefs({ threadsMenuMode: "floating", threadsMenuWidth: -50 });
  assert.equal(invalid.threadsMenuMode, "auto-close");
  assert.equal(invalid.threadsMenuWidth, null);

  const nonFinite = readPrefs({ threadsMenuWidth: "360" });
  assert.equal(nonFinite.threadsMenuWidth, null);
});

test("BotAvatar uses a single AccessibilityInfo subscription and renders static rows without Animated.View", async (t) => {
  let addListenerCalls = 0;
  let animatedValueCalls = 0;

  const FakeAnimatedView = (p: Record<string, unknown>) => el("AnimatedView", p, p.children as never);
  const { BotAvatar } = phoneModule("../src/ui/BotAvatar", {
    "expo-image": { Image: "ExpoImage" },
    "react-native": {
      AccessibilityInfo: {
        isReduceMotionEnabled: () => Promise.resolve(false),
        addEventListener: () => {
          addListenerCalls++;
          return { remove() {} };
        },
      },
      Animated: {
        View: FakeAnimatedView,
        Value: class {
          constructor() {
            animatedValueCalls++;
          }
          setValue() {}
        },
        timing: () => ({ start() {}, stop() {} }),
        loop: () => ({ start() {}, stop() {} }),
        sequence: () => ({ start() {}, stop() {} }),
        delay: () => ({ start() {}, stop() {} }),
        parallel: () => ({ start() {}, stop() {} }),
      },
      Easing: { inOut: () => () => 0, sin: () => 0 },
      useAnimatedValue: () => {
        animatedValueCalls++;
        return { setValue() {}, interpolate: () => 0 };
      },
      View: "View",
    },
    "react-native-svg": {
      __esModule: true,
      Circle: "Circle",
      Ellipse: "Ellipse",
      G: "G",
      Path: "Path",
      Text: "SvgText",
      default: "Svg",
    },
    "@/data/botLook": {
      lookOf: () => ({ id: "classic" }),
      resolveLook: () => ({
        layers: { body: 1, accent: null, paper: null, shade: null, rest: null },
        colors: ["#D97706", "#B45309", "#FFFFFF"],
        head: { name: "classic", left: 80, right: 120, y: 100, tx: 0, ty: 0, scale: 1 },
        ink: "#111111",
        eyes: "open",
        mouth: "smile",
      }),
    },
    "@/data/downloadedFaces": { useFaces: () => new Map() },
    "@/state/ledger": { trackResource: () => () => {} },
    "@/state/prefs": {
      usePrefs: (sel: (s: { avatarAnimations: string; reducedMotion: boolean }) => unknown) =>
        sel({ avatarAnimations: "full", reducedMotion: false }),
    },
    "@/state/useAppActive": { useAppActive: () => true },
    "./avatarMotion": { useAvatarMotion: () => false },
    "./useOnShow": { useOnShow: () => {} },
  });

  // Mount 20 static avatars (e.g. a chat list) in one tree.
  const bots = Array.from({ length: 20 }, (_, i) => ({ id: "bot-" + i, name: "Bot " + i }));
  const screen = await mount(
    el(
      "View",
      null,
      bots.map((bot) => el(BotAvatar, { key: bot.id, bot, size: 40, animated: false })),
    ),
  );
  t.after(screen.unmount);

  assert.ok(addListenerCalls <= 1, `expected singleton AccessibilityInfo listener (<=1), got ${addListenerCalls}`);
  assert.equal(animatedValueCalls, 0, "static BotAvatar rows must not allocate Animated.Values");
  assert.equal(screen.root.root.findAllByType("AnimatedView" as never).length, 0, "static BotAvatar rows must not mount Animated.View");
});

test("frameCache deduplicates prefetch calls, enforces LRU eviction, drops failures, and clears on computer change", async () => {
  let resetHandler: (() => void) | null = null;
  let calls = 0;
  let failNext = false;

  const { cachedFrameCount, FRAME_CACHE_LIMIT, pageOf, prefetchFrame } = phoneModule("../src/ui/frameCache", {
    "@/state/link": {
      api: {
        "link.frame.page": (frame: string) => {
          calls++;
          if (failNext) {
            failNext = false;
            return Promise.reject(new Error("boom"));
          }
          return Promise.resolve({ html: `<p>${frame}</p>`, data: null });
        },
      },
    },
    "@/state/store": {
      onComputerChange: (fn: () => void) => {
        resetHandler = fn;
      },
    },
  });

  assert.equal(FRAME_CACHE_LIMIT, 24);
  prefetchFrame("f-1");
  const loaded = await pageOf("f-1");
  assert.equal(loaded.html, "<p>f-1</p>");
  assert.equal(calls, 1, "prefetchFrame warms the exact promise reused by pageOf");

  // Failed fetches evict themselves so a retry can succeed.
  failNext = true;
  await assert.rejects(() => pageOf("f-fail"), /boom/);
  await new Promise((r) => setTimeout(r, 0));
  const recovered = await pageOf("f-fail");
  assert.equal(recovered.html, "<p>f-fail</p>");

  // LRU caps size at FRAME_CACHE_LIMIT.
  for (let i = 0; i < FRAME_CACHE_LIMIT + 5; i++) {
    await pageOf("f-bulk-" + i);
  }
  assert.equal(cachedFrameCount(), FRAME_CACHE_LIMIT);

  // Switching paired computer clears cached frames.
  assert.ok(resetHandler, "registers onComputerChange listener");
  resetHandler!();
  assert.equal(cachedFrameCount(), 0);
});

test("PaneSheet keys rich_ui by frame id and IPadThreadsDrawer keeps flush attached sidebar in both modes", () => {
  const paneSheet = readFileSync(new URL("../src/features/pane/PaneSheet.tsx", import.meta.url), "utf8");
  assert.match(paneSheet, /panel\.kind === "rich_ui" \? panel\.id \+ ":" \+ \(panel\.frame \?\? panel\.updatedAt\)/);

  const drawer = readFileSync(new URL("../src/features/chat/IPadThreadsDrawer.tsx", import.meta.url), "utf8");
  assert.match(drawer, /function AutoCloseSplit/);
  assert.match(drawer, /function StickySplit/);
  // AutoCloseSplit must render flush full-height attached to the left edge (not a floating rounded popup card).
  assert.doesNotMatch(drawer, /borderRadius:\s*radius\.xl/);
  assert.match(drawer, /border(?:Right|End)Width:\s*StyleSheet\.hairlineWidth/);
});
