// This is a presentation of chat/[id], never another chat screen. Resizing its parent
// keeps the same composer, keyboard, watched reply and anchored transcript in place.
import { router, useIsFocused } from "expo-router";
import { Maximize2, X } from "lucide-react-native";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Keyboard, StyleSheet, useWindowDimensions, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import { useKeyboardState } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { IconButton, radius, space, Tap, useTheme } from "@/ui";
import { shouldDismissSheetDown } from "@/ui/edgeSwipe";

export function InboxChatSheet({ children, initiallyExpanded = false }: { children: (height: number) => ReactNode; initiallyExpanded?: boolean }) {
  const { colors } = useTheme();
  const { height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const closing = useRef(false);
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const keyboard = useKeyboardState(state => state.isVisible);
  const reduced = useReducedMotion();
  // The composer already follows the keyboard. Give it room without adding another inset.
  const full = expanded || (focused && keyboard) || height < 560;
  const rest = full ? 0 : Math.round(height * 0.3);
  const top = useSharedValue(rest);
  // Expansion changes the space above the chat, keeping its bottom at the screen edge.
  // Only an actual downward drag may translate the composer below that edge.
  const pull = useSharedValue(0);
  const duration = reduced ? 0 : 220;
  useEffect(() => {
    top.value = withTiming(rest, { duration });
    pull.value = withTiming(0, { duration });
  }, [top, pull, rest, duration]);
  const close = () => {
    if (!focused || closing.current || !router.canGoBack()) return;
    closing.current = true;
    Keyboard.dismiss();
    router.back();
  };
  const expand = () => setExpanded(true);
  // Only the grabber claims vertical motion. The message list owns every scroll below it.
  const pan = usePanGesture({
    activeOffsetY: [-10, 10], failOffsetX: [-14, 14],
    onUpdate: event => {
      "worklet";
      top.value = Math.max(0, rest + Math.min(0, event.translationY));
      pull.value = Math.max(0, event.translationY);
    },
    onDeactivate: event => {
      "worklet";
      const { translationY: dy, velocityY: vy } = event;
      if (!event.canceled && shouldDismissSheetDown(dy, vy)) {
        scheduleOnRN(close);
        return;
      }
      const grow = !event.canceled && shouldDismissSheetDown(-dy, -vy);
      pull.value = withTiming(0, { duration });
      top.value = withTiming(grow ? 0 : rest, { duration });
      if (grow) scheduleOnRN(expand);
    },
    onFinalize: event => {
      "worklet";
      if (event.canceled) {
        top.value = withTiming(rest, { duration });
        pull.value = withTiming(0, { duration });
      }
    },
  });
  const safeTop = insets.top;
  const sheet = useAnimatedStyle(() => ({
    marginTop: top.value,
    paddingTop: Math.max(0, safeTop - top.value),
    transform: [{ translateY: pull.value }],
    borderTopLeftRadius: Math.min(radius.xl, top.value), borderTopRightRadius: Math.min(radius.xl, top.value),
  }));
  return (
    <View accessibilityViewIsModal onAccessibilityEscape={close} style={{ flex: 1, backgroundColor: colors.scrim }}>
      <Tap accessible={false} onPress={close} sink={1} style={StyleSheet.absoluteFill} />
      <Animated.View style={[{ flex: 1, overflow: "hidden", backgroundColor: colors.canvas }, sheet]}>
        <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.sm }}>
          <IconButton label="Close chat" icon={X} size={44} onPress={close} />
          <GestureDetector gesture={pan}>
            <View collapsable={false} style={{ height: 44, flex: 1, alignItems: "center", justifyContent: "center" }}>
              <View style={{ width: 38, height: 5, borderRadius: radius.pill, backgroundColor: colors.lineStrong }} />
            </View>
          </GestureDetector>
          {expanded ? <View style={{ width: 44 }} /> : <IconButton label="Expand chat" icon={Maximize2} size={44} onPress={expand} />}
        </View>
        {children(height - rest - 44)}
      </Animated.View>
    </View>
  );
}
