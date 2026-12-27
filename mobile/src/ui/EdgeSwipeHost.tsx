// Interactive UI-thread edge-swipe host for root leading panels (Threads drawer), trailing side
// panes, and Safari-style forward navigation. Leaves pushed-screen leading-edge back untouched for
// react-native-screens on iOS, and never competes with Android's left/right system back edges.
import { ChevronLeft, ChevronRight, PanelLeft, PanelRight } from "lucide-react-native";
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useSyncExternalStore } from "react";
import { I18nManager, Platform, StyleSheet, useWindowDimensions, View } from "react-native";
import { GestureDetector, GestureStateManager, usePanGesture, useSimultaneousGestures } from "react-native-gesture-handler";
import Animated, {
  Easing,
  type SharedValue,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { create } from "zustand";
import { goForward, useCanGoForward, useForwardHistory } from "@/state/forwardHistory";
import { isNonForwardableRoute } from "@/state/forwardHistoryLogic";
import { backRegistry, triggerAccessibilityEscape } from "./backHandler";
import {
  androidInnerBandHitSlop,
  commitsDrawer,
  EDGE_SWIPE,
  edgeStripHitSlop,
  isInAndroidInnerBand,
  leadingDirection,
  railEdges,
  shouldCommitEdgeSwipe,
  trailingDirection,
} from "./edgeSwipe";
import { haptic } from "./haptics";
import { lift, useTheme } from "./theme";
import { useShape } from "./useShape";
import { EdgeRail } from "./windowRegion";

/** A panel that comes in with the finger, such as the menu (useEdgeDrag in PullPanel.tsx). */
export type EdgeDrag = {
  /** 0 out of sight, 1 in place. */
  progress: SharedValue<number>;
  /** How far the panel goes, in points, so it stays under the finger. */
  travel: number;
  /** The drag began: mount the panel. */
  begin: () => void;
  /** The finger let go. */
  end: (opens: boolean) => void;
};

export type EdgePaneSlot = {
  id: string;
  leading?: { open: () => void; label?: string; chat?: boolean; drag?: EdgeDrag };
  trailing?: { open: () => void; label?: string };
};

// Named like a hook for the React Compiler (see mobile/AGENTS.md).
const useEdgePaneStore = create<{ slots: EdgePaneSlot[] }>(() => ({ slots: [] }));

/**
 * Registers a focused screen's leading panel (e.g. root Threads drawer) and/or trailing side pane
 * (e.g. chat side pane or agents rail) so edge swipes on iOS and interior swipes on Android open it.
 */
export function useEdgePaneRegistration(options: {
  active?: boolean;
  leading?: EdgePaneSlot["leading"] | null;
  trailing?: EdgePaneSlot["trailing"] | null;
}) {
  const id = useId();
  const leadingRef = useRef(options.leading);
  leadingRef.current = options.leading;
  const trailingRef = useRef(options.trailing);
  trailingRef.current = options.trailing;

  const hasLeading = Boolean(options.active !== false && options.leading);
  const hasTrailing = Boolean(options.active !== false && options.trailing);
  const leadingLabel = options.leading?.label;
  const chat = options.leading?.chat;
  const trailingLabel = options.trailing?.label;
  const progress = options.leading?.drag?.progress;
  const travel = options.leading?.drag?.travel;

  useEffect(() => {
    if (!hasLeading && !hasTrailing) {
      useEdgePaneStore.setState((state) => ({
        slots: state.slots.filter((slot) => slot.id !== id),
      }));
      return;
    }
    const next: EdgePaneSlot = {
      id,
      ...(hasLeading && {
        leading: {
          open: () => leadingRef.current?.open(),
          label: leadingLabel,
          chat,
          ...(progress && travel && {
            drag: {
              progress,
              travel,
              begin: () => leadingRef.current?.drag?.begin(),
              end: (opens: boolean) => leadingRef.current?.drag?.end(opens),
            },
          }),
        },
      }),
      ...(hasTrailing && {
        trailing: {
          open: () => trailingRef.current?.open(),
          label: trailingLabel,
        },
      }),
    };
    useEdgePaneStore.setState((state) => ({
      slots: [...state.slots.filter((slot) => slot.id !== id), next],
    }));
    return () => {
      useEdgePaneStore.setState((state) => ({
        slots: state.slots.filter((slot) => slot.id !== id),
      }));
    };
  }, [id, hasLeading, hasTrailing, leadingLabel, trailingLabel, chat, progress, travel]);
}

const topBackLayer = () => backRegistry.ordered()[0]?.kind;

const INDICATOR_SIZE = 44;
const INDICATOR_TRAVEL = 36;

export function EdgeSwipeHost({ children }: { children: ReactNode }) {
  const theme = useTheme();
  const { width, height } = useWindowDimensions();
  const reduceMotion = !!useReducedMotion();
  const rtl = I18nManager.isRTL;
  // iPhone Duo's side rail covers the window's first points on its side. The strips are measured
  // from the window's edge, so they reach past the rail to the content's own edge.
  const shape = useShape();
  const { leading: leadingRail, trailing: trailingRail } = railEdges(shape, rtl);
  const rail = useMemo(() => ({ leading: leadingRail, trailing: trailingRail }), [leadingRail, trailingRail]);

  const slots = useEdgePaneStore((state) => state.slots);
  const lastNav = useForwardHistory((state) => state.lastNav);
  const canGoForward = useCanGoForward();
  const backLayer = useSyncExternalStore(backRegistry.subscribe, topBackLayer, topBackLayer);

  const topRoute = lastNav?.routes[lastNav.routes.length - 1];
  const canGoBack = (lastNav?.routes.length ?? 1) > 1;
  // Home is never a forward target itself, but it is a page: a forward swipe reopens what Back just left.
  const isModalOrSheet = topRoute ? isNonForwardableRoute(topRoute.name, topRoute.params) && topRoute.name !== "face" : false;

  const activeLeading = useMemo(() => {
    for (let i = slots.length - 1; i >= 0; i--) {
      if (slots[i]!.leading) return slots[i]!.leading!;
    }
    return null;
  }, [slots]);

  const activeTrailing = useMemo(() => {
    for (let i = slots.length - 1; i >= 0; i--) {
      if (slots[i]!.trailing) return slots[i]!.trailing!;
    }
    return null;
  }, [slots]);

  const isIOS = Platform.OS === "ios";
  const isAndroid = Platform.OS === "android";

  // On the Duo cover the route handler IS Back to Threads. Only an actual overlay should block it.
  const chat = activeLeading?.chat;
  const leadingBlocked = chat ? backLayer === "sheet" || backLayer === "pane" : !!backLayer;
  const iosLeadingEnabled = isIOS && !canGoBack && !isModalOrSheet && !leadingBlocked && Boolean(activeLeading);
  // iOS: trailing edge opens trailing side pane if present, else Safari-style forward navigation.
  const iosTrailingEnabled = isIOS && !isModalOrSheet && !backLayer && (Boolean(activeTrailing) || canGoForward);
  // Android: never touch OS back edges (0..24pt) or middle content; use directional 40pt inner-edge bands.
  const androidLeadingEnabled = isAndroid && !canGoBack && !isModalOrSheet && !backLayer && Boolean(activeLeading);
  const androidTrailingEnabled = isAndroid && !isModalOrSheet && !backLayer && Boolean(activeTrailing);

  const triggerLeading = useCallback(() => {
    activeLeading?.open();
  }, [activeLeading]);
  // The worklets below take only the shared value and the number: the rest runs in React Native.
  const drag = activeLeading?.drag;
  const drawer = drag?.progress;
  const travel = drag?.travel ?? 1;
  const beginDrag = useCallback(() => drag?.begin(), [drag]);
  const endDrag = useCallback((opens: boolean) => drag?.end(opens), [drag]);
  // Nothing on these screens moves sideways, so the strip can be as wide as a chat's.
  const wideStrip = chat || !!drag;

  const triggerTrailing = useCallback(() => {
    if (activeTrailing) {
      activeTrailing.open();
      return;
    }
    goForward();
  }, [activeTrailing]);

  // UI-thread shared values for instant visual feedback during iOS edge drags.
  const leadingProgress = useSharedValue(0);
  const trailingProgress = useSharedValue(0);
  const leadingY = useSharedValue(height * 0.5);
  const trailingY = useSharedValue(height * 0.5);
  const leadingArmed = useSharedValue(0);
  const trailingArmed = useSharedValue(0);

  const leadDir = leadingDirection(rtl);
  const trailDir = trailingDirection(rtl);

  // RNGH resets translationX when a pan activates. Count the whole one-finger
  // swipe from touch-down, including the movement that got the menu started.
  const drawerDownX = useSharedValue(0);
  const activateDrawer = (event: { absoluteX: number }) => {
    "worklet";
    if (!drawer) return;
    drawer.value = Math.min(1, Math.max(0, (event.absoluteX - drawerDownX.value) * leadDir) / travel);
    scheduleOnRN(beginDrag);
  };

  const leadingPan = usePanGesture({
    enabled: iosLeadingEnabled,
    maxPointers: drawer ? 1 : undefined,
    hitSlop: edgeStripHitSlop("leading", rtl, wideStrip ? EDGE_SWIPE.CHAT_ZONE : EDGE_SWIPE.ZONE, leadingRail),
    activeOffsetX: leadDir * (wideStrip ? EDGE_SWIPE.CHAT_ACTIVATE_X : EDGE_SWIPE.ACTIVATE_X),
    failOffsetX: leadDir > 0 ? -EDGE_SWIPE.FAIL_OPPOSITE_X : EDGE_SWIPE.FAIL_OPPOSITE_X,
    failOffsetY: [-EDGE_SWIPE.FAIL_Y, EDGE_SWIPE.FAIL_Y],
    onBegin: (event) => {
      "worklet";
      if (drawer) drawerDownX.value = event.absoluteX;
      leadingY.value = event.absoluteY;
      leadingArmed.value = 0;
    },
    onActivate: activateDrawer,
    onUpdate: (event) => {
      "worklet";
      const dx = drawer ? event.absoluteX - drawerDownX.value : event.translationX;
      const inward = Math.max(0, dx * leadDir);
      const next = Math.min(1, inward / EDGE_SWIPE.COMMIT_DISTANCE);
      if (drawer) drawer.value = Math.min(1, inward / travel);
      else leadingProgress.value = next;
      const nowArmed = next >= 1 ? 1 : 0;
      if (nowArmed !== leadingArmed.value) {
        leadingArmed.value = nowArmed;
        if (nowArmed === 1) scheduleOnRN(haptic.select);
      }
    },
    onDeactivate: (event) => {
      "worklet";
      if (drawer) {
        scheduleOnRN(endDrag, !event.canceled && commitsDrawer(event.absoluteX - drawerDownX.value, event.velocityX, leadDir, width));
        return;
      }
      const commit = !event.canceled && shouldCommitEdgeSwipe(event.translationX, event.velocityX, leadDir, width);
      leadingProgress.value = reduceMotion
        ? withTiming(0, { duration: 120 })
        : withSpring(0, { damping: 24, stiffness: 320 });
      leadingArmed.value = 0;
      if (commit) scheduleOnRN(triggerLeading);
    },
    onFinalize: () => {
      "worklet";
      leadingArmed.value = 0;
      leadingProgress.value = withTiming(0, { duration: 120, easing: Easing.out(Easing.quad) });
    },
  });

  const trailingPan = usePanGesture({
    enabled: iosTrailingEnabled,
    hitSlop: edgeStripHitSlop("trailing", rtl, EDGE_SWIPE.ZONE, trailingRail),
    activeOffsetX: trailDir > 0 ? EDGE_SWIPE.ACTIVATE_X : -EDGE_SWIPE.ACTIVATE_X,
    failOffsetX: trailDir > 0 ? -EDGE_SWIPE.FAIL_OPPOSITE_X : EDGE_SWIPE.FAIL_OPPOSITE_X,
    failOffsetY: [-EDGE_SWIPE.FAIL_Y, EDGE_SWIPE.FAIL_Y],
    onBegin: (event) => {
      "worklet";
      trailingY.value = event.absoluteY;
      trailingArmed.value = 0;
    },
    onUpdate: (event) => {
      "worklet";
      const inward = Math.max(0, event.translationX * trailDir);
      const next = Math.min(1, inward / EDGE_SWIPE.COMMIT_DISTANCE);
      trailingProgress.value = next;
      const nowArmed = next >= 1 ? 1 : 0;
      if (nowArmed !== trailingArmed.value) {
        trailingArmed.value = nowArmed;
        if (nowArmed === 1) scheduleOnRN(haptic.select);
      }
    },
    onDeactivate: (event) => {
      "worklet";
      const commit = !event.canceled && shouldCommitEdgeSwipe(event.translationX, event.velocityX, trailDir, width);
      trailingProgress.value = reduceMotion
        ? withTiming(0, { duration: 120 })
        : withSpring(0, { damping: 24, stiffness: 320 });
      trailingArmed.value = 0;
      if (commit) scheduleOnRN(triggerTrailing);
    },
    onFinalize: () => {
      "worklet";
      trailingArmed.value = 0;
      trailingProgress.value = withTiming(0, { duration: 120, easing: Easing.out(Easing.quad) });
    },
  });

  // Android directional inner-edge band pans (just inside the 24pt OS back edges):
  // leaves both Android OS back edges AND middle horizontal scrollers/FeedTouch completely untouched.
  const androidLeadingPan = usePanGesture({
    enabled: androidLeadingEnabled,
    maxPointers: drawer ? 1 : undefined,
    hitSlop: androidInnerBandHitSlop("leading", rtl),
    activeOffsetX: leadDir > 0 ? EDGE_SWIPE.ANDROID_INTERIOR_ACTIVATE_X : -EDGE_SWIPE.ANDROID_INTERIOR_ACTIVATE_X,
    failOffsetX: leadDir > 0 ? -EDGE_SWIPE.FAIL_OPPOSITE_X : EDGE_SWIPE.FAIL_OPPOSITE_X,
    failOffsetY: [-EDGE_SWIPE.FAIL_Y, EDGE_SWIPE.FAIL_Y],
    onTouchesDown: (event) => {
      "worklet";
      const touch = event.allTouches[0];
      if (!touch || !isInAndroidInnerBand(touch.absoluteX, width, "leading", rtl)) {
        GestureStateManager.fail(event.handlerTag);
      }
    },
    onBegin: (event) => {
      "worklet";
      if (drawer) drawerDownX.value = event.absoluteX;
    },
    onActivate: activateDrawer,
    onUpdate: (event) => {
      "worklet";
      if (drawer) drawer.value = Math.min(1, Math.max(0, (event.absoluteX - drawerDownX.value) * leadDir) / travel);
    },
    onDeactivate: (event) => {
      "worklet";
      if (drawer) {
        scheduleOnRN(endDrag, !event.canceled && commitsDrawer(event.absoluteX - drawerDownX.value, event.velocityX, leadDir, width));
        return;
      }
      if (!event.canceled && shouldCommitEdgeSwipe(event.translationX, event.velocityX, leadDir, width)) {
        scheduleOnRN(triggerLeading);
      }
    },
  });

  const androidTrailingPan = usePanGesture({
    enabled: androidTrailingEnabled,
    hitSlop: androidInnerBandHitSlop("trailing", rtl),
    activeOffsetX: trailDir > 0 ? EDGE_SWIPE.ANDROID_INTERIOR_ACTIVATE_X : -EDGE_SWIPE.ANDROID_INTERIOR_ACTIVATE_X,
    failOffsetX: trailDir > 0 ? -EDGE_SWIPE.FAIL_OPPOSITE_X : EDGE_SWIPE.FAIL_OPPOSITE_X,
    failOffsetY: [-EDGE_SWIPE.FAIL_Y, EDGE_SWIPE.FAIL_Y],
    onTouchesDown: (event) => {
      "worklet";
      const touch = event.allTouches[0];
      if (!touch || !isInAndroidInnerBand(touch.absoluteX, width, "trailing", rtl)) {
        GestureStateManager.fail(event.handlerTag);
      }
    },
    onDeactivate: (event) => {
      "worklet";
      if (!event.canceled && shouldCommitEdgeSwipe(event.translationX, event.velocityX, trailDir, width)) {
        scheduleOnRN(triggerTrailing);
      }
    },
  });

  const gesture = useSimultaneousGestures(leadingPan, trailingPan, androidLeadingPan, androidTrailingPan);

  const leadingStyle = useAnimatedStyle(() => {
    const p = leadingProgress.value;
    const clampedY = Math.max(96, Math.min(height - 96, leadingY.value)) - INDICATOR_SIZE / 2;
    const slide = reduceMotion ? 0 : (-INDICATOR_SIZE + p * (INDICATOR_SIZE + INDICATOR_TRAVEL)) * leadDir;
    return {
      opacity: p > 0.02 ? Math.min(1, p * 1.35) : 0,
      top: clampedY,
      transform: [{ translateX: slide }, { scale: reduceMotion ? 1 : 0.85 + 0.15 * p }],
    };
  }, [height, leadDir, reduceMotion]);

  const trailingStyle = useAnimatedStyle(() => {
    const p = trailingProgress.value;
    const clampedY = Math.max(96, Math.min(height - 96, trailingY.value)) - INDICATOR_SIZE / 2;
    const slide = reduceMotion ? 0 : (-INDICATOR_SIZE + p * (INDICATOR_SIZE + INDICATOR_TRAVEL)) * trailDir;
    return {
      opacity: p > 0.02 ? Math.min(1, p * 1.35) : 0,
      top: clampedY,
      transform: [{ translateX: slide }, { scale: reduceMotion ? 1 : 0.85 + 0.15 * p }],
    };
  }, [height, trailDir, reduceMotion]);

  const pillSurface = {
    backgroundColor: theme.colors.surface,
    borderColor: theme.colors.line,
    ...lift(theme, 2),
  };

  const ForwardIcon = rtl ? ChevronLeft : ChevronRight;
  const LeadingIcon = rtl ? PanelRight : PanelLeft;
  const TrailingIcon = activeTrailing ? (rtl ? PanelLeft : PanelRight) : ForwardIcon;

  return (
    <GestureDetector gesture={gesture}>
      <View
        style={styles.root}
        onAccessibilityEscape={() => {
          triggerAccessibilityEscape();
          return true;
        }}
      >
        <EdgeRail.Provider value={rail}>{children}</EdgeRail.Provider>
        {iosLeadingEnabled && !drag && (
          <Animated.View
            pointerEvents="none"
            style={[
              styles.pill,
              pillSurface,
              rtl ? { right: leadingRail } : { left: leadingRail },
              leadingStyle,
            ]}
          >
            <LeadingIcon size={20} color={theme.colors.ink} strokeWidth={2.2} />
          </Animated.View>
        )}
        {iosTrailingEnabled && (
          <Animated.View
            pointerEvents="none"
            style={[
              styles.pill,
              pillSurface,
              rtl ? { left: trailingRail } : { right: trailingRail },
              trailingStyle,
            ]}
          >
            <TrailingIcon size={20} color={theme.colors.ink} strokeWidth={2.2} />
          </Animated.View>
        )}
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  pill: {
    position: "absolute",
    width: INDICATOR_SIZE,
    height: INDICATOR_SIZE,
    borderRadius: INDICATOR_SIZE / 2,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 999,
  },
});
