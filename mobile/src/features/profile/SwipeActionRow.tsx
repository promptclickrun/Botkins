// Shared swipe-to-reveal destructive row for Profile subpages (Computers & Devices).
// HARD RULE: Swiping only reveals the destructive button. Tapping that button invokes onAction,
// which MUST open a confirmation Alert before any API call runs.
import { type ReactNode, useCallback, useEffect } from "react";
import { I18nManager, useWindowDimensions, View } from "react-native";
import { GestureDetector, GestureStateManager, usePanGesture } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { usePrefs } from "@/state/prefs";
import { EDGE_SWIPE, EDGE_SWIPE_ZONE, edgeSafeHitSlop, HoldMenu, isInEdgeZone, T, Tap, trailingDirection, useTheme } from "@/ui";

const ACTION_WIDTH = 86;

export function SwipeActionRow({
  children,
  actionLabel,
  actionId,
  menuTitle,
  disabled,
  revealed,
  onRevealChange,
  onAction,
}: {
  children: ReactNode;
  actionLabel: string;
  actionId: string;
  menuTitle: string;
  disabled?: boolean;
  revealed: boolean;
  onRevealChange: (next: boolean) => void;
  onAction: () => void;
}) {
  const { colors } = useTheme();
  const { width: windowWidth } = useWindowDimensions();
  const reduceMotion = !!useReducedMotion();
  const rtl = I18nManager.isRTL;
  // Trailing inward swipe opens the destructive button (-1 leftward in LTR, +1 rightward in RTL).
  const revealDir = trailingDirection(rtl);
  const openX = ACTION_WIDTH * revealDir;
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  const translateX = useSharedValue(revealed ? openX : 0);

  useEffect(() => {
    translateX.value = reduceMotion
      ? withTiming(revealed ? openX : 0, { duration: 120 })
      : withSpring(revealed ? openX : 0, { damping: 22, stiffness: 280 });
  }, [revealed, openX, translateX, reduceMotion]);

  const setRevealed = useCallback((next: boolean) => onRevealChange(next), [onRevealChange]);

  const pan = usePanGesture({
    enabled: !disabled,
    hitSlop: edgeSafeHitSlop(),
    activeOffsetX: revealed ? [-12, 12] : revealDir > 0 ? 12 : -12,
    failOffsetX: revealed ? undefined : revealDir > 0 ? -EDGE_SWIPE.FAIL_OPPOSITE_X : EDGE_SWIPE.FAIL_OPPOSITE_X,
    failOffsetY: [-10, 10],
    onTouchesDown: (event) => {
      "worklet";
      const touch = event.allTouches[0];
      if (touch && isInEdgeZone(touch.absoluteX, windowWidth, EDGE_SWIPE_ZONE)) {
        GestureStateManager.fail(event.handlerTag);
      }
    },
    onUpdate: (e) => {
      "worklet";
      const base = revealed ? openX : 0;
      const inward = Math.max(0, Math.min(ACTION_WIDTH, (base + e.translationX) * revealDir));
      translateX.value = inward * revealDir;
    },
    onDeactivate: (e) => {
      "worklet";
      const base = revealed ? openX : 0;
      const next = (base + e.translationX) * revealDir > ACTION_WIDTH / 2;
      scheduleOnRN(setRevealed, next);
      translateX.value = reduceMotion
        ? withTiming(next ? openX : 0, { duration: 120 })
        : withSpring(next ? openX : 0, { damping: 22, stiffness: 280 });
    },
    onFinalize: (e) => {
      "worklet";
      if (e.canceled) {
        translateX.value = reduceMotion
          ? withTiming(revealed ? openX : 0, { duration: 120 })
          : withSpring(revealed ? openX : 0, { damping: 22, stiffness: 280 });
      }
    },
  });

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
  }));

  const actionRevealStyle = useAnimatedStyle(() => ({
    opacity: translateX.value * revealDir > 2 ? 1 : 0,
  }), [revealDir]);

  return (
    <View style={{ overflow: "hidden" }}>
      <Animated.View
        pointerEvents={revealed ? "auto" : "none"}
        style={[
          {
            position: "absolute",
            top: 0,
            bottom: 0,
            ...(rtl ? { left: 0 } : { right: 0 }),
            width: ACTION_WIDTH,
            backgroundColor: colors.danger,
          },
          actionRevealStyle,
        ]}
      >
        <Tap
          disabled={disabled}
          onPress={() => {
            onRevealChange(false);
            onAction();
          }}
          accessibilityLabel={actionLabel + " " + menuTitle}
          style={{ flex: 1, alignItems: "center", justifyContent: "center" }}
        >
          <T variant="subhead" weight="600" color={colors.onAccent} numberOfLines={1}>
            {actionLabel}
          </T>
        </Tap>
      </Animated.View>
      <HoldMenu
        title={menuTitle}
        actions={disabled ? [] : [{ id: actionId, title: actionLabel, attributes: { destructive: true } }]}
        onPressAction={({ nativeEvent }) => {
          if (nativeEvent.event === actionId) {
            onRevealChange(false);
            onAction();
          }
        }}
      >
        <GestureDetector gesture={pan}>
          <Animated.View style={[{ backgroundColor: hasBackdrop ? "transparent" : colors.surface }, animatedStyle]}>
            {children}
          </Animated.View>
        </GestureDetector>
      </HoldMenu>
    </View>
  );
}
