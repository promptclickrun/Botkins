// Mount the same live action, Ripple and avatar as the chat. Only native drawing and the
// offscreen history are stubbed: timing, store subscriptions and effect cleanup are real.
import { createElement as el, Fragment, useState } from "react";
import { createStore } from "zustand/vanilla";
import { useApp } from "../src/state/store";
import { phoneModule } from "./render-phone";
import { liveStatus } from "./live-status";

const animation = { start() {}, stop() {} };
const native = {
  Text: "Text", View: "View", StyleSheet: {},
  Animated: { View: "AnimatedView", timing: () => animation, loop: () => animation, sequence: () => animation },
  Easing: { linear: (t) => t, ease: (t) => t, inOut: (ease) => ease },
  AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) },
  useAnimatedValue: () => useState(() => ({ setValue() {}, interpolate: () => 0 }))[0],
  useWindowDimensions: () => ({ fontScale: 1, height: 800 }),
};
const svg = { __esModule: true, default: "Svg", Defs: "Defs", LinearGradient: "Gradient", Rect: "Rect", Stop: "Stop", G: "G", Circle: "Circle", Ellipse: "Ellipse", Path: "Path" };
const foreground = { useAppActive: (on) => on };
const look = { head: { name: "Blue", left: 85, right: 158, y: 121, tx: 0, ty: 0, scale: 1 }, eyes: "oval", ink: "black" };
export const { BotAvatar } = phoneModule("../src/ui/BotAvatar", {
  "react-native": native, "react-native-svg": svg, "expo-image": { Image: "Image" }, "@/state/useAppActive": foreground,
  "@/data/botLook": { lookOf: () => ({}), resolveLook: () => look },
  "@/state/prefs": { usePrefs: (select) => select({ avatarAnimations: true }) },
  "./useOnShow": { useOnShow: (on) => on }, "./avatarMotion": { useAvatarMotion: () => false },
});
const ui = { T: "T", Tap: "Tap", space: { sm: 8, md: 12 }, useTheme: () => ({ colors: {} }),
  useMotion: (active: boolean) => active, useLoopLedger() {} };
const inView = createStore<boolean>(() => true);
const motion = phoneModule("../src/ui/chatMotion", { "react-native": native, "./useMotion": ui });
const { Ripple } = phoneModule("../src/features/chat/Ripple", { "react-native": native, "@/ui": ui, "@/ui/chatMotion": motion });
const { LiveWork } = phoneModule("../src/features/chat/LiveSegment", {
  "@/ui/Shimmer": { Shimmer: "Shimmer" },
  "./LiveStatus": liveStatus, "./WorkRows": { StepLine: "StepLine" },
  "expo-router": { router: { push() {} } },
  "react-native": native, "lucide-react-native": { ChevronRight: "ChevronRight" }, "@/ui": ui,
  "@/state/chatPrefs": { useChatPrefs: (select) => select({ work: "lines", tools: true }) },
  "./workers": { useChatWorkers: () => [] }, "./FoldRow": { useFoldOpen: () => false },
});

export function WorkingChat({ chatId }) {
  const working = useApp(s => s.running[chatId]?.status === "Working" || s.parts.live?.streams?.[chatId] !== undefined);
  return el(Fragment, null, el(BotAvatar, { state: "talking", animated: true, size: 30 }),
    working && el(motion.ChatMotion, { inView, active: true }, el(LiveWork, { chatId, ripple: el(Ripple) })));
}
