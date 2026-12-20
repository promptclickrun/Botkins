// This is a presentation of chat/[id], never another chat screen. Resizing its parent
// keeps the same composer, keyboard, watched reply and anchored transcript in place.
import { router, useIsFocused, useNavigation } from "expo-router";
import { Maximize2, X } from "lucide-react-native";
import { type ReactNode, useContext, useLayoutEffect, useRef, useState } from "react";
import { EdgeRail, WindowRegion } from "@/ui/windowRegion";
import { I18nManager, Keyboard, Platform, StyleSheet, useWindowDimensions, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import { useKeyboardState } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { rowTop } from "@/features/home/strip";
import { Glass, IconButton, radius, space, Tap, useTheme } from "@/ui";
import { EDGE_SWIPE, edgeStripHitSlop, leadingDirection, shouldCommitEdgeSwipe, shouldDismissSheetDown } from "@/ui/edgeSwipe";

export type SheetHeader = (content?: ReactNode, botHeader?: (close: ReactNode, expand: ReactNode) => ReactNode) => ReactNode;

export function InboxChatSheet({ children, initiallyExpanded = false }: { children: (height: number, header: SheetHeader) => ReactNode; initiallyExpanded?: boolean }) {
  const { colors } = useTheme();
  const window = useWindowDimensions();
  const regular = useSafeAreaInsets();
  const { viewport, marginBottom = 0, marginRight = 0 } = useContext(WindowRegion);
  const insets = viewport?.insets ?? regular;
  const height = (viewport ?? window).height - marginBottom;
  // Keep the dimmed area tappable on both pages. Only the chat surface is confined
  // to the current safe rectangle, including the corners on the cover.
  const width = viewport ? viewport.width - marginRight - insets.left - insets.right : window.width - marginRight;
  const left = viewport ? 0 : insets.left;
  const right = viewport ? 0 : insets.right;
  const focused = useIsFocused();
  const navigation = useNavigation();
  const closing = useRef(false);
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const keyboard = useKeyboardState(state => state.isVisible);
  const reduced = useReducedMotion();
  // The composer already follows the keyboard. Give it room without adding another inset.
  const full = expanded || (focused && keyboard) || height < 560;
  const rest = full ? 0 : Math.round(height * 0.3);
  const top = useSharedValue(rest);
  // Expansion changes the space above the chat, keeping its bottom at the screen edge.
  // Only a dismissal drag may translate the composer below that edge.
  const pull = useSharedValue(0);
  const duration = reduced ? 0 : 220;
  const previousSize = useRef({ width, height });
  useLayoutEffect(() => {
    const resized = previousSize.current.width !== width || previousSize.current.height !== height;
    previousSize.current = { width, height };
    // A fold or rotation has already moved the stack. Don't animate from the old display.
    top.value = resized ? rest : withTiming(rest, { duration });
    pull.value = resized ? 0 : withTiming(0, { duration });
  }, [top, pull, rest, duration, focused, width, height]);
  const close = () => {
    // A notification can push another chat before a gesture reaches the JS thread.
    if (closing.current || !navigation.isFocused()) return;
    closing.current = true;
    Keyboard.dismiss();
    if (router.canGoBack()) router.back();
    else router.replace("/");
  };
  const expand = () => setExpanded(true);
  // UIKit pops pushed chats, but not transparent modals. Use the same leading strip here,
  // leaving Android's system edges and swipes starting on messages alone.
  const rtl = I18nManager.isRTL;
  const rail = useContext(EdgeRail);
  const direction = leadingDirection(rtl);
  const back = usePanGesture({
    enabled: Platform.OS === "ios" && focused,
    hitSlop: edgeStripHitSlop("leading", rtl, EDGE_SWIPE.CHAT_ZONE, rail.leading),
    maxPointers: 1,
    activeOffsetX: direction * EDGE_SWIPE.CHAT_ACTIVATE_X,
    failOffsetX: -direction * EDGE_SWIPE.FAIL_OPPOSITE_X,
    failOffsetY: [-EDGE_SWIPE.FAIL_Y, EDGE_SWIPE.FAIL_Y],
    onUpdate: event => {
      "worklet";
      // Follow the sheet's downward dismissal, without resizing the transcript or composer.
      if (!reduced) pull.value = Math.max(0, direction * event.translationX);
    },
    onDeactivate: event => {
      "worklet";
      if (!event.canceled && shouldCommitEdgeSwipe(event.translationX, event.velocityX, direction, width)) {
        scheduleOnRN(close);
      } else {
        pull.value = withTiming(0, { duration });
      }
    },
  });
  // On individual chats the close control keeps the sheet drag. The title owns bot switching.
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
  // The header itself is the drag target. Keep a small edge gap until the sheet
  // reaches the status bar, then follow the same safe top as the other chat headers.
  const safeTop = rowTop(insets.top);
  const sheet = useAnimatedStyle(() => ({
    marginTop: top.value,
    paddingTop: Math.max(space.xs, safeTop - top.value),
    transform: [{ translateY: pull.value }],
    borderTopLeftRadius: Math.min(radius.xl, top.value), borderTopRightRadius: Math.min(radius.xl, top.value),
  }));
  const header: SheetHeader = (content, botHeader) => botHeader ? botHeader(
    <GestureDetector gesture={pan}>
      <View collapsable={false}><IconButton label="Close chat" icon={X} size={44} onPress={close} /></View>
    </GestureDetector>,
    !full && <IconButton label="Expand chat" icon={Maximize2} size={44} onPress={expand} />,
  ) : (
    <GestureDetector gesture={pan}>
      <View collapsable={false} style={{ paddingLeft: left + space.sm, paddingRight: right + space.sm, paddingBottom: space.xs }}>
        <Glass style={{ flexDirection: "row", alignItems: "center", minHeight: 50, borderRadius: radius.pill, paddingHorizontal: space.xs }}>
          <IconButton label="Close chat" icon={X} size={44} onPress={close} />
          {content ?? <View style={{ flex: 1 }} />}
          {!full && <IconButton label="Expand chat" icon={Maximize2} size={44} onPress={expand} />}
        </Glass>
      </View>
    </GestureDetector>
  );
  return (
    <GestureDetector gesture={back}>
      <View collapsable={false} accessibilityViewIsModal onAccessibilityEscape={close} style={{ flex: 1, backgroundColor: colors.scrim }}>
        <Tap accessible={false} onPress={close} sink={1} hitSlop={0} feel="none" style={StyleSheet.absoluteFill} />
        <Animated.View style={[{ flex: 1, overflow: "hidden", backgroundColor: colors.canvas, marginBottom,
          marginLeft: viewport ? insets.left : 0, marginRight: marginRight + (viewport ? insets.right : 0) }, sheet]}>
          {children(height - rest, header)}
        </Animated.View>
      </View>
    </GestureDetector>
  );
}
