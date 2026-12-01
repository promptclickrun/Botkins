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
import { Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import { GestureDetector, useCompetingGestures, usePanGesture, useTapGesture } from "react-native-gesture-handler";
import Animated, { Easing, useAnimatedStyle, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { setPrefs, usePrefs } from "@/state/prefs";
import {
  clampThreadsMenuWidth,
  haptic,
  listWidth,
  type Shape,
  THREADS_MENU_CHAT_MIN_WIDTH,
  THREADS_MENU_MAX_WIDTH,
  THREADS_MENU_MIN_WIDTH,
  tint,
  useTheme,
} from "@/ui";
import { setChatListShown, useChatSplit } from "./split";

const OPEN_MS = 220;
const CLOSE_MS = 180;
const DISMISS_DISTANCE = 72;
const DISMISS_VELOCITY = -500;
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
      dark={dark}
      canvas={colors.canvas}
      line={colors.line}
      accent={colors.accent}
      muted={colors.muted}
      onCommitWidth={commitWidth}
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
  dark,
  canvas,
  line,
  accent,
  muted,
  onCommitWidth,
  onClose,
  chatPane,
  sidebar,
}: {
  shape: Shape;
  open: boolean;
  width: number;
  minWidth: number;
  maxWidth: number;
  dark: boolean;
  canvas: string;
  line: string;
  accent: string;
  muted: string;
  onCommitWidth: (next: number | null) => void;
  onClose: () => void;
  chatPane: ReactNode;
  sidebar: ReactNode;
}) {
  const progress = useSharedValue(open ? 1 : 0);
  const liveWidth = useSharedValue(width);
  const startWidth = useSharedValue(width);
  const resizing = useSharedValue(0);
  const dismissX = useSharedValue(0);

  useEffect(() => {
    dismissX.value = 0;
    progress.value = withTiming(open ? 1 : 0, {
      duration: open ? OPEN_MS : CLOSE_MS,
      easing: Easing.out(Easing.cubic),
    });
  }, [open, progress, dismissX]);

  useEffect(() => {
    if (resizing.value === 0) liveWidth.value = width;
  }, [width, liveWidth, resizing]);

  const resizePan = usePanGesture({
    activeOffsetX: [-6, 6],
    failOffsetY: [-24, 24],
    onActivate: () => {
      startWidth.value = liveWidth.value;
      resizing.value = 1;
    },
    onUpdate: (event) => {
      liveWidth.value = clampWorklet(startWidth.value + event.translationX, minWidth, maxWidth);
    },
    onDeactivate: () => {
      const committed = Math.round(liveWidth.value);
      resizing.value = 0;
      scheduleOnRN(onCommitWidth, committed);
    },
    onFinalize: () => {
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

  const dismissPan = usePanGesture({
    enabled: open,
    activeOffsetX: [-18, 9999],
    failOffsetY: [-14, 14],
    onUpdate: (event) => {
      dismissX.value = Math.min(0, event.translationX);
    },
    onDeactivate: (event) => {
      if (!event.canceled && (event.translationX < -DISMISS_DISTANCE || event.velocityX < DISMISS_VELOCITY)) {
        scheduleOnRN(onClose);
      } else {
        dismissX.value = withSpring(0, { damping: 24, stiffness: 320, mass: 0.7 });
      }
    },
  });

  const scrimStyle = useAnimatedStyle(() => ({
    opacity: progress.value * (dark ? 0.36 : 0.2),
  }));

  const drawerStyle = useAnimatedStyle(() => {
    const totalWidth = shape.left + liveWidth.value;
    return {
      width: totalWidth,
      opacity: Math.min(1, progress.value * 4),
      transform: [{ translateX: (1 - progress.value) * -(totalWidth + 16) + dismissX.value }],
    };
  });

  const pillStyle = useAnimatedStyle(() => ({
    backgroundColor: resizing.value > 0 ? accent : idlePillColor,
    transform: [{ scaleY: resizing.value > 0 ? 1.25 : 1 }],
  }));

  return (
    <View style={{ flex: 1, backgroundColor: canvas }}>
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
            left: 0,
            zIndex: 11,
            backgroundColor: canvas,
            borderRightWidth: StyleSheet.hairlineWidth,
            borderRightColor: line,
            shadowColor: "#000000",
            shadowOpacity: dark ? 0.4 : 0.14,
            shadowRadius: 16,
            shadowOffset: { width: 4, height: 0 },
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
              right: -HANDLE_HIT_WIDTH / 2,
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
  );
}

/** Docked split view (Sticky mode). Resizing drags a UI-thread ghost divider and commits once on release. */
function StickySplit({
  shape,
  open,
  width,
  minWidth,
  maxWidth,
  onCommitWidth,
  chatPane,
  sidebar,
}: {
  shape: Shape;
  open: boolean;
  width: number;
  minWidth: number;
  maxWidth: number;
  defaultWidth: number;
  onCommitWidth: (next: number | null) => void;
  onCollapse: () => void;
  chatPane: ReactNode;
  sidebar: ReactNode;
}) {
  const { colors } = useTheme();
  const dragging = useSharedValue(0);
  const ghostWidth = useSharedValue(width);
  const startWidth = useSharedValue(width);

  useEffect(() => {
    if (dragging.value === 0) ghostWidth.value = width;
  }, [width, ghostWidth, dragging]);

  const resizePan = usePanGesture({
    enabled: open,
    activeOffsetX: [-6, 6],
    failOffsetY: [-24, 24],
    onActivate: () => {
      startWidth.value = width;
      ghostWidth.value = width;
      dragging.value = 1;
    },
    onUpdate: (event) => {
      ghostWidth.value = clampWorklet(startWidth.value + event.translationX, minWidth, maxWidth);
    },
    onDeactivate: () => {
      const committed = Math.round(ghostWidth.value);
      dragging.value = 0;
      scheduleOnRN(onCommitWidth, committed);
    },
    onFinalize: () => {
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
    transform: [{ translateX: shape.left + ghostWidth.value }],
  }));

  const pillStyle = useAnimatedStyle(() => ({
    backgroundColor: dragging.value > 0 ? accentColor : idlePillColor,
    transform: [{ scaleY: dragging.value > 0 ? 1.25 : 1 }],
  }));

  return (
    <View style={{ flex: 1, flexDirection: "row", backgroundColor: colors.canvas }}>
      <View
        accessibilityElementsHidden={!open}
        importantForAccessibility={open ? "yes" : "no-hide-descendants"}
        style={{ display: open ? "flex" : "none", width: shape.left + width }}
      >
        {sidebar}
      </View>
      {open && <View style={{ width: StyleSheet.hairlineWidth, backgroundColor: colors.line }} />}
      <View style={{ flex: 1, paddingLeft: open ? 0 : shape.left, paddingRight: shape.right }}>{chatPane}</View>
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
              left: shape.left + width - HANDLE_HIT_WIDTH / 2,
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
            left: 0,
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
