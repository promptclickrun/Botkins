// iPad Threads side menu: always uses the flush, full-height edge-attached sidebar look with a
// hairline divider and drag-to-resize right edge (double-tap to reset width).
// Settings › Chat › Opening controls collapse behavior:
// 1. Auto-close (default): full-height attached edge drawer sliding over ChatPane via Reanimated
//    translateX (zero ChatPane layout reflow on open/close), auto-collapsing when a chat is picked,
//    or via scrim tap, swipe-left, or the collapse button.
// 2. Sticky: docked side-by-side beside ChatPane so the whole conversation stays visible while the
//    menu stays open across chat switches until the user explicitly taps collapse. Resizing drags
//    a lightweight UI-thread ghost divider and commits once on release (zero mid-drag reflow).
import { type ReactNode, useCallback, useEffect, useRef } from "react";
import { I18nManager, Platform, Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import { GestureDetector, GestureStateManager, useCompetingGestures, usePanGesture, useTapGesture } from "react-native-gesture-handler";
import Animated, { Easing, useAnimatedStyle, useReducedMotion, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { setPrefs, usePrefs } from "@/state/prefs";
import {
  androidInnerBandHitSlop,
  clampThreadsMenuWidth,
  EDGE_SWIPE,
  EDGE_SWIPE_ZONE,
  edgeStripHitSlop,
  haptic,
  isInAndroidInnerBand,
  isInEdgeZone,
  leadingDirection,
  listWidth,
  type Shape,
  shouldCommitEdgeSwipe,
  THREADS_MENU_CHAT_MIN_WIDTH,
  THREADS_MENU_MAX_WIDTH,
  THREADS_MENU_MIN_WIDTH,
  tint,
  useBackLayer,
  useTheme,
} from "@/ui";
import { setChatListShown, useChatSplit } from "./split";

const OPEN_MS = 220;
const CLOSE_MS = 180;
const HANDLE_HIT_WIDTH = 24;

function clampWorklet(value: number, min: number, max: number): number {
  "worklet";
  return Math.max(min, Math.min(max, value));
}

export type IPadThreadsSplitProps = {
  shape: Shape;
  chatPane: ReactNode;
  renderSidebar: (opts: { active: boolean; onCollapse: () => void }) => ReactNode;
};

export function IPadThreadsSplit({ shape, chatPane, renderSidebar }: IPadThreadsSplitProps) {
  const { colors, dark } = useTheme();
  const { width: windowWidth } = useWindowDimensions();
  const mode = usePrefs((prefs) => prefs.threadsMenuMode);
  const savedWidth = usePrefs((prefs) => prefs.threadsMenuWidth);
  const open = useChatSplit((state) => state.listShown);
  const pickedId = useChatSplit((state) => state.id);
  const taps = useChatSplit((state) => state.taps);

  const clampedWidth = clampThreadsMenuWidth(savedWidth, shape, windowWidth, mode);
  const contentWidth = Math.max(0, windowWidth - shape.left - shape.right);
  const maxForMode =
    mode === "sticky"
      ? Math.min(THREADS_MENU_MAX_WIDTH, Math.max(THREADS_MENU_MIN_WIDTH, contentWidth - THREADS_MENU_CHAT_MIN_WIDTH))
      : Math.min(THREADS_MENU_MAX_WIDTH, Math.max(THREADS_MENU_MIN_WIDTH, Math.round(contentWidth * 0.72)));

  // Auto-close closes the menu whenever the user picks a chat; sticky opens when entering sticky
  // mode and stays open across chat switches until the user explicitly taps collapse.
  const prevMode = useRef(mode);
  const didInitSticky = useRef(false);
  useEffect(() => {
    if (mode === "sticky") {
      if (!didInitSticky.current || prevMode.current !== "sticky") {
        didInitSticky.current = true;
        setChatListShown(true);
      }
    } else {
      didInitSticky.current = false;
      if (prevMode.current === "sticky") setChatListShown(false);
    }
    prevMode.current = mode;
  }, [mode]);

  const prevPick = useRef({ pickedId, taps });
  useEffect(() => {
    const changed = prevPick.current.pickedId !== pickedId || prevPick.current.taps !== taps;
    prevPick.current = { pickedId, taps };
    if (changed && mode === "auto-close") setChatListShown(false);
  }, [pickedId, taps, mode]);

  const close = useCallback(() => setChatListShown(false), []);
  const openDrawer = useCallback(() => setChatListShown(true), []);
  const commitWidth = useCallback((nextWidth: number | null) => {
    haptic.select();
    setPrefs({ threadsMenuWidth: nextWidth });
  }, []);

  if (mode === "sticky") {
    return (
      <StickySplit
        shape={shape}
        open={open}
        width={clampedWidth}
        minWidth={THREADS_MENU_MIN_WIDTH}
        maxWidth={maxForMode}
        windowWidth={windowWidth}
        defaultWidth={listWidth(shape, windowWidth)}
        onCommitWidth={commitWidth}
        onCollapse={close}
        chatPane={chatPane}
        sidebar={renderSidebar({ active: open, onCollapse: close })}
      />
    );
  }

  return (
    <AutoCloseSplit
      shape={shape}
      open={open}
      width={clampedWidth}
      minWidth={THREADS_MENU_MIN_WIDTH}
      maxWidth={maxForMode}
      windowWidth={windowWidth}
      dark={dark}
      canvas={colors.canvas}
      line={colors.line}
      accent={colors.accent}
      muted={colors.muted}
      onCommitWidth={commitWidth}
      onOpen={openDrawer}
      onClose={close}
      chatPane={chatPane}
      sidebar={renderSidebar({ active: open, onCollapse: close })}
    />
  );
}

/** Flush full-height attached sidebar (Auto-close mode). Slides over ChatPane with zero reflow. */
function AutoCloseSplit({
  shape,
  open,
  width,
  minWidth,
  maxWidth,
  windowWidth,
  dark,
  canvas,
  line,
  accent,
  muted,
  onCommitWidth,
  onOpen,
  onClose,
  chatPane,
  sidebar,
}: {
  shape: Shape;
  open: boolean;
  width: number;
  minWidth: number;
  maxWidth: number;
  windowWidth: number;
  dark: boolean;
  canvas: string;
  line: string;
  accent: string;
  muted: string;
  onCommitWidth: (next: number | null) => void;
  onOpen: () => void;
  onClose: () => void;
  chatPane: ReactNode;
  sidebar: ReactNode;
}) {
  const rtl = I18nManager.isRTL;
  const reduceMotion = !!useReducedMotion();
  const leadDir = leadingDirection(rtl);
  const closeDir: 1 | -1 = leadDir > 0 ? -1 : 1;
  const leadingInset = rtl ? shape.right : shape.left;

  const progress = useSharedValue(open ? 1 : 0);
  const liveWidth = useSharedValue(width);
  const startWidth = useSharedValue(width);
  const resizing = useSharedValue(0);
  const dismissOffset = useSharedValue(0);

  useBackLayer("pane", onClose, open);

  useEffect(() => {
    dismissOffset.value = 0;
    progress.value = withTiming(open ? 1 : 0, {
      duration: reduceMotion ? 120 : open ? OPEN_MS : CLOSE_MS,
      easing: Easing.out(Easing.cubic),
    });
  }, [open, progress, dismissOffset, reduceMotion]);

  useEffect(() => {
    if (resizing.value === 0) liveWidth.value = width;
  }, [width, liveWidth, resizing]);

  const isIOS = Platform.OS === "ios";
  const isAndroid = Platform.OS === "android";

  // Interactive UI-thread open gesture: leading 20pt edge on iOS, directional 40pt inner-edge band on Android.
  const openPan = usePanGesture({
    enabled: !open && (isIOS || isAndroid),
    hitSlop: isIOS ? edgeStripHitSlop("leading", rtl) : androidInnerBandHitSlop("leading", rtl),
    activeOffsetX: isIOS
      ? leadDir > 0 ? EDGE_SWIPE.ACTIVATE_X : -EDGE_SWIPE.ACTIVATE_X
      : leadDir > 0 ? EDGE_SWIPE.ANDROID_INTERIOR_ACTIVATE_X : -EDGE_SWIPE.ANDROID_INTERIOR_ACTIVATE_X,
    failOffsetX: leadDir > 0 ? -EDGE_SWIPE.FAIL_OPPOSITE_X : EDGE_SWIPE.FAIL_OPPOSITE_X,
    failOffsetY: [-EDGE_SWIPE.FAIL_Y, EDGE_SWIPE.FAIL_Y],
    onTouchesDown: (event) => {
      "worklet";
      if (!isAndroid) return;
      const touch = event.allTouches[0];
      if (!touch || !isInAndroidInnerBand(touch.absoluteX, windowWidth, "leading", rtl)) {
        GestureStateManager.fail(event.handlerTag);
      }
    },
    onUpdate: (event) => {
      "worklet";
      const total = Math.max(1, leadingInset + liveWidth.value);
      const inward = Math.max(0, event.translationX * leadDir);
      progress.value = clampWorklet(inward / total, 0, 1);
    },
    onDeactivate: (event) => {
      "worklet";
      if (!event.canceled && shouldCommitEdgeSwipe(event.translationX, event.velocityX, leadDir, liveWidth.value)) {
        scheduleOnRN(onOpen);
      } else {
        progress.value = withTiming(0, { duration: reduceMotion ? 100 : CLOSE_MS, easing: Easing.out(Easing.cubic) });
      }
    },
    onFinalize: (event) => {
      "worklet";
      if (event.canceled && !open) {
        progress.value = withTiming(0, { duration: 120 });
      }
    },
  });

  const resizePan = usePanGesture({
    enabled: open,
    activeOffsetX: [-8, 8],
    failOffsetY: [-EDGE_SWIPE.FAIL_Y, EDGE_SWIPE.FAIL_Y],
    onTouchesDown: (event) => {
      "worklet";
      const touch = event.allTouches[0];
      if (touch && isInEdgeZone(touch.absoluteX, windowWidth, EDGE_SWIPE_ZONE)) {
        GestureStateManager.fail(event.handlerTag);
      }
    },
    onActivate: () => {
      "worklet";
      startWidth.value = liveWidth.value;
      resizing.value = 1;
    },
    onUpdate: (event) => {
      "worklet";
      liveWidth.value = clampWorklet(startWidth.value + event.translationX * leadDir, minWidth, maxWidth);
    },
    onDeactivate: () => {
      "worklet";
      const committed = Math.round(liveWidth.value);
      resizing.value = 0;
      scheduleOnRN(onCommitWidth, committed);
    },
    onFinalize: () => {
      "worklet";
      resizing.value = 0;
    },
  });

  const resetDoubleTap = useTapGesture({
    numberOfTaps: 2,
    maxDelay: 280,
    runOnJS: true,
    onActivate: () => onCommitWidth(null),
  });

  const handleGesture = useCompetingGestures(resetDoubleTap, resizePan);
  const idlePillColor = tint(muted, 0.35);

  // Swipe toward the drawer's own edge closes it; opposite drags fail immediately so row swipes win.
  const dismissPan = usePanGesture({
    enabled: open,
    activeOffsetX: closeDir > 0 ? 18 : -18,
    failOffsetX: closeDir > 0 ? -12 : 12,
    failOffsetY: [-EDGE_SWIPE.FAIL_Y, EDGE_SWIPE.FAIL_Y],
    onUpdate: (event) => {
      "worklet";
      dismissOffset.value = Math.max(0, event.translationX * closeDir);
    },
    onDeactivate: (event) => {
      "worklet";
      if (!event.canceled && shouldCommitEdgeSwipe(event.translationX, event.velocityX, closeDir, liveWidth.value)) {
        scheduleOnRN(onClose);
      } else {
        dismissOffset.value = reduceMotion
          ? withTiming(0, { duration: 120 })
          : withSpring(0, { damping: 24, stiffness: 320, mass: 0.7 });
      }
    },
  });

  const scrimStyle = useAnimatedStyle(() => {
    const total = Math.max(1, leadingInset + liveWidth.value);
    const dragFraction = Math.max(0, 1 - dismissOffset.value / total);
    return {
      opacity: progress.value * dragFraction * (dark ? 0.36 : 0.2),
    };
  }, [dark, leadingInset]);

  const drawerStyle = useAnimatedStyle(() => {
    const totalWidth = leadingInset + liveWidth.value;
    const dragFraction = totalWidth > 0 ? Math.max(0, 1 - dismissOffset.value / totalWidth) : 1;
    if (reduceMotion) {
      return {
        width: totalWidth,
        opacity: progress.value * dragFraction,
        transform: [{ translateX: 0 }],
      };
    }
    const baseSlide = (1 - progress.value) * -(totalWidth + 16) * leadDir;
    const dragSlide = dismissOffset.value * closeDir;
    return {
      width: totalWidth,
      opacity: Math.min(1, progress.value * 4),
      transform: [{ translateX: baseSlide + dragSlide }],
    };
  }, [leadingInset, leadDir, closeDir, reduceMotion]);

  const pillStyle = useAnimatedStyle(() => ({
    backgroundColor: resizing.value > 0 ? accent : idlePillColor,
    transform: [{ scaleY: resizing.value > 0 ? 1.25 : 1 }],
  }));

  return (
    <GestureDetector gesture={openPan}>
      <View
        onAccessibilityEscape={() => {
          if (open) {
            onClose();
            return true;
          }
          return false;
        }}
        style={{ flex: 1, backgroundColor: canvas }}
      >
        <View style={{ flex: 1, paddingLeft: shape.left, paddingRight: shape.right }}>{chatPane}</View>
        <Animated.View
          pointerEvents={open ? "auto" : "none"}
          style={[StyleSheet.absoluteFill, { zIndex: 10, backgroundColor: "#000000" }, scrimStyle]}
        >
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel="Close threads menu"
          />
        </Animated.View>
        <Animated.View
          pointerEvents={open ? "auto" : "none"}
          accessibilityViewIsModal={open}
          accessibilityElementsHidden={!open}
          importantForAccessibility={open ? "yes" : "no-hide-descendants"}
          style={[
            {
              position: "absolute",
              top: 0,
              bottom: 0,
              ...(rtl ? { right: 0 } : { left: 0 }),
              zIndex: 11,
              backgroundColor: canvas,
              borderEndWidth: StyleSheet.hairlineWidth,
              borderEndColor: line,
              shadowColor: "#000000",
              shadowOpacity: dark ? 0.4 : 0.14,
              shadowRadius: 16,
              shadowOffset: { width: 4 * leadDir, height: 0 },
            },
            drawerStyle,
          ]}
        >
          <GestureDetector gesture={dismissPan}>
            <View style={{ flex: 1 }}>{sidebar}</View>
          </GestureDetector>
          <GestureDetector gesture={handleGesture}>
            <View
              accessible
              accessibilityRole="adjustable"
              accessibilityLabel="Resize threads side menu"
              accessibilityHint="Drag left or right to resize, or double tap to reset width"
              style={{
                position: "absolute",
                top: 0,
                bottom: 0,
                ...(rtl ? { left: -HANDLE_HIT_WIDTH / 2 } : { right: -HANDLE_HIT_WIDTH / 2 }),
                width: HANDLE_HIT_WIDTH,
                alignItems: "center",
                justifyContent: "center",
                zIndex: 12,
              }}
            >
              <Animated.View style={[{ width: 4, height: 40, borderRadius: 2 }, pillStyle]} />
            </View>
          </GestureDetector>
        </Animated.View>
      </View>
    </GestureDetector>
  );
}

/** Docked split view (Sticky mode). Resizing drags a UI-thread ghost divider and commits once on release. */
function StickySplit({
  shape,
  open,
  width,
  minWidth,
  maxWidth,
  windowWidth,
  onCommitWidth,
  chatPane,
  sidebar,
}: {
  shape: Shape;
  open: boolean;
  width: number;
  minWidth: number;
  maxWidth: number;
  windowWidth: number;
  defaultWidth: number;
  onCommitWidth: (next: number | null) => void;
  onCollapse: () => void;
  chatPane: ReactNode;
  sidebar: ReactNode;
}) {
  const { colors } = useTheme();
  const rtl = I18nManager.isRTL;
  const leadDir = leadingDirection(rtl);
  const leadingInset = rtl ? shape.right : shape.left;
  const dragging = useSharedValue(0);
  const ghostWidth = useSharedValue(width);
  const startWidth = useSharedValue(width);

  useEffect(() => {
    if (dragging.value === 0) ghostWidth.value = width;
  }, [width, ghostWidth, dragging]);

  const resizePan = usePanGesture({
    enabled: open,
    activeOffsetX: [-8, 8],
    failOffsetY: [-EDGE_SWIPE.FAIL_Y, EDGE_SWIPE.FAIL_Y],
    onTouchesDown: (event) => {
      "worklet";
      const touch = event.allTouches[0];
      if (touch && isInEdgeZone(touch.absoluteX, windowWidth, EDGE_SWIPE_ZONE)) {
        GestureStateManager.fail(event.handlerTag);
      }
    },
    onActivate: () => {
      "worklet";
      startWidth.value = width;
      ghostWidth.value = width;
      dragging.value = 1;
    },
    onUpdate: (event) => {
      "worklet";
      ghostWidth.value = clampWorklet(startWidth.value + event.translationX * leadDir, minWidth, maxWidth);
    },
    onDeactivate: () => {
      "worklet";
      const committed = Math.round(ghostWidth.value);
      dragging.value = 0;
      scheduleOnRN(onCommitWidth, committed);
    },
    onFinalize: () => {
      "worklet";
      dragging.value = 0;
    },
  });

  const resetDoubleTap = useTapGesture({
    enabled: open,
    numberOfTaps: 2,
    maxDelay: 280,
    runOnJS: true,
    onActivate: () => onCommitWidth(null),
  });

  const handleGesture = useCompetingGestures(resetDoubleTap, resizePan);

  const idlePillColor = tint(colors.muted, 0.35);
  const accentColor = colors.accent;

  const ghostLineStyle = useAnimatedStyle(() => ({
    opacity: dragging.value,
    transform: [{ translateX: (leadingInset + ghostWidth.value) * leadDir }],
  }), [leadingInset, leadDir]);

  const pillStyle = useAnimatedStyle(() => ({
    backgroundColor: dragging.value > 0 ? accentColor : idlePillColor,
    transform: [{ scaleY: dragging.value > 0 ? 1.25 : 1 }],
  }));

  return (
    <View style={{ flex: 1, flexDirection: "row", backgroundColor: colors.canvas }}>
      <View
        accessibilityElementsHidden={!open}
        importantForAccessibility={open ? "yes" : "no-hide-descendants"}
        style={{ display: open ? "flex" : "none", width: leadingInset + width }}
      >
        {sidebar}
      </View>
      {open && <View style={{ width: StyleSheet.hairlineWidth, backgroundColor: colors.line }} />}
      <View style={{ flex: 1, paddingStart: open ? 0 : leadingInset, paddingEnd: rtl ? shape.left : shape.right }}>{chatPane}</View>
      {open && (
        <GestureDetector gesture={handleGesture}>
          <View
            accessible
            accessibilityRole="adjustable"
            accessibilityLabel="Resize threads side menu"
            accessibilityHint="Drag left or right to resize, or double tap to reset width"
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              ...(rtl ? { right: leadingInset + width - HANDLE_HIT_WIDTH / 2 } : { left: leadingInset + width - HANDLE_HIT_WIDTH / 2 }),
              width: HANDLE_HIT_WIDTH,
              alignItems: "center",
              justifyContent: "center",
              zIndex: 12,
            }}
          >
            <Animated.View style={[{ width: 4, height: 40, borderRadius: 2 }, pillStyle]} />
          </View>
        </GestureDetector>
      )}
      <Animated.View
        pointerEvents="none"
        style={[
          {
            position: "absolute",
            top: 0,
            bottom: 0,
            ...(rtl ? { right: 0 } : { left: 0 }),
            width: 2,
            backgroundColor: colors.accent,
            zIndex: 13,
          },
          ghostLineStyle,
        ]}
      />
    </View>
  );
}
