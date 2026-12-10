// The rail's live segment (the turn under way: its dot, shimmering words and clock) and the chat
// header avatar with the phone's actual timer and animation effects. Native layout and native animation execution are supplied by the fixture.
import { createElement as el, Fragment, useState } from "react";
import { phoneModule } from "./render-phone";

const animation = { start() {}, stop() {} };
const native = {
  Text: "Text", View: "View", StyleSheet: {},
  Animated: { View: "AnimatedView", timing: () => animation, loop: () => animation, sequence: () => animation },
  Easing: { ease: (t) => t, inOut: (ease) => ease },
  AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) },
  useAnimatedValue: () => useState(() => ({ setValue() {}, interpolate: () => 0 }))[0],
  useWindowDimensions: () => ({ fontScale: 1, height: 800 }),
};
const svg = { __esModule: true, default: "Svg", Defs: "Defs", LinearGradient: "Gradient", Rect: "Rect", Stop: "Stop", G: "G", Circle: "Circle", Ellipse: "Ellipse", Path: "Path" };
const foreground = { useAppActive: (on) => on };
const router = { useIsFocused: () => true };
const look = { head: { name: "Blue", left: 85, right: 158, y: 121, tx: 0, ty: 0, scale: 1 }, eyes: "oval", ink: "black" };
export const { BotAvatar } = phoneModule("../src/ui/BotAvatar", {
  "react-native": native, "react-native-svg": svg, "expo-image": { Image: "Image" }, "@/state/useAppActive": foreground,
  "@/data/botLook": { lookOf: () => ({}), resolveLook: () => look },
  "@/state/prefs": { usePrefs: (select) => select({ avatarAnimations: true }) },
  "./useOnShow": { useOnShow: (on) => on }, "./avatarMotion": { useAvatarMotion: () => false },
});
const { Shimmer } = phoneModule("../src/ui/Shimmer", {
  "react-native": native, "expo-router": router, "react-native-svg": svg,
  "@react-native-masked-view/masked-view": "Mask", "./useMotion": { useMotion: (on = true) => on, useLoopLedger() {} },
});
const elapsed = phoneModule("../src/features/chat/useElapsedClock", { "expo-router": router, "@/state/useAppActive": foreground });
const { useLiveSegment } = phoneModule("../src/features/chat/LiveSegment", {
  "expo-router": { router: { push() {} } },
  "@/ui": { BreathDot: "Dot", T: "T", useTheme: () => ({ colors: { info: "info", warning: "warning" } }) },
  "@/ui/Shimmer": { Shimmer },
  "@/state/chatPrefs": { useChatPrefs: (select) => select({ work: "lines" }) },
  "@/state/hooks": { useChat: () => undefined, useChatActivity: () => "talking" },
  "./ContextRail": { registerRailSegment() {} },
  "./useElapsedClock": elapsed,
});

/** What the rail over the message box draws for the turn under way: its live segment (LiveSegment.tsx), as the rail mounts it. */
function LiveRail({ chatId }) {
  const segment = useLiveSegment(chatId);
  return segment ? el("RailSegment", { accessibilityLabel: segment.spoken }, segment.content) : null;
}

export function WorkingChat({ chatId }) {
  return el(Fragment, null, el(BotAvatar, { state: "talking", animated: true, size: 30 }), el(LiveRail, { chatId }));
}
