// A button whose panel opens by a tap, or by pulling down on it: the panel grows out of the button and
// follows the finger (pull.ts says where it goes when let go). A panel along the edge, such as the menu, can
// also be swiped in from that edge (useEdgeDrag) and back out. Each screen has one layer for it
// (PullHost, in src/app/_layout.tsx), in the page, because a Modal can't follow a finger. It keeps what a
// Modal gives: VoiceOver stays inside and escapes, Android's Back closes it, and what it covers rests.
import { createContext, type ReactElement, type ReactNode, type RefObject, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, BackHandler, I18nManager, Platform, Pressable, StyleSheet, useWindowDimensions, View, type ViewInstance } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { type SharedValue, useAnimatedStyle, useReducedMotion, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useBackLayer } from "./backHandler";
import { FaceCover } from "./cover";
import type { EdgeDrag } from "./EdgeSwipeHost";
import { commitsDrawer, EDGE_SWIPE, leadingDirection } from "./edgeSwipe";
import { haptic } from "./haptics";
import { PULL, pullOpens, pullProgress } from "./pull";

export type PullPanel = {
  /** What closes it is called, for a screen reader. */
  dismiss: string;
  /** The panel places itself in the screen. `close` takes what to do once it is gone. */
  render: (close: (then?: () => void) => void) => ReactNode;
  onShow?: (shown: boolean) => void;
  /** It lies along the edge where reading starts, so a swipe toward that edge puts it away. */
  edge?: boolean;
};
/** Where the panel grows from, in the window. */
export type PullFrom = { x: number; y: number };

type Held = { panel: PullPanel; from: PullFrom; button?: RefObject<ViewInstance | null>; open: boolean };
type Layers = {
  progress: SharedValue<number>;
  /** How far it slides in from the edge. 0: it grows out of its button. */
  slide: SharedValue<number>;
  /** A finger is on the button: mount the panel, out of sight. */
  ready: (held: Omit<Held, "open">) => void;
  /** The finger left without pulling. */
  drop: () => void;
  open: (held: Omit<Held, "open">) => void;
  /** The button again: its own open panel closes, any other gives way to it. */
  toggle: (held: Omit<Held, "open">) => void;
  close: (then?: () => void) => void;
};

const Host = createContext<Layers | null>(null);
const SPRING = { damping: 24, stiffness: 260, mass: 0.7 } as const;

export function PullHost({ children }: { children: ReactNode }) {
  const progress = useSharedValue(0);
  const slide = useSharedValue(0);
  const reduced = !!useReducedMotion();
  const [held, setHeld] = useState<Held | null>(null);
  const shown = useRef<Held | null>(null);
  shown.current = held;
  const after = useRef<(() => void) | undefined>(undefined);
  const gone = useCallback(() => {
    const last = shown.current;
    setHeld(null);
    last?.panel.onShow?.(false);
    if (last?.button?.current) AccessibilityInfo.sendAccessibilityEvent(last.button.current, "focus");
    const then = after.current;
    after.current = undefined;
    then?.();
  }, []);
  const layers = useMemo<Layers>(() => {
    const open: Layers["open"] = (next) => {
      after.current = undefined;
      setHeld({ ...next, open: true });
      next.panel.onShow?.(true);
      progress.value = reduced ? withTiming(1, { duration: 150 }) : withSpring(1, SPRING);
    };
    const close: Layers["close"] = (then) => {
      // A press handler may hand its event straight to `close`.
      after.current = typeof then === "function" ? then : undefined;
      setHeld((now) => now && { ...now, open: false });
      progress.value = withTiming(0, { duration: 160 }, (done) => {
        "worklet";
        if (done) scheduleOnRN(gone);
      });
    };
    return {
      progress, slide, open, close,
      // Panels are made anew for each press, so what closes one says which it is.
      toggle: (next) => {
        if (shown.current?.open && shown.current.panel.dismiss === next.panel.dismiss) return close();
        slide.value = 0;
        open(next);
      },
      ready: (next) => setHeld((now) => (now?.open ? now : { ...next, open: false })),
      drop: () => setHeld((now) => (now?.open ? now : null)),
    };
  }, [progress, slide, reduced, gone]);
  return (
    <Host.Provider value={layers}>
      {/* TalkBack has no modal views: what is behind an open panel is taken out of its way. */}
      {Platform.OS === "android" ? <View style={{ flex: 1 }} importantForAccessibility={held?.open ? "no-hide-descendants" : "auto"}>{children}</View> : children}
      {held && <Layer held={held} progress={progress} slide={slide} close={layers.close} />}
    </Host.Provider>
  );
}

function Layer({ held, progress, slide, close }: { held: Held; progress: SharedValue<number>; slide: SharedValue<number>; close: Layers["close"] }) {
  const reduced = !!useReducedMotion();
  const box = useWindowDimensions();
  const root = useRef<ViewInstance>(null);
  const scrim = useRef<ViewInstance>(null);
  const [origin, setOrigin] = useState({ x: 0, y: 0 });
  useEffect(() => {
    if (!held.open) return;
    const back = BackHandler.addEventListener("hardwareBackPress", () => { close(); return true; });
    if (scrim.current) AccessibilityInfo.sendAccessibilityEvent(scrim.current, "focus");
    return () => back.remove();
  }, [held.open, close]);
  const dim = useAnimatedStyle(() => ({ opacity: progress.value }));
  const direction = leadingDirection(I18nManager.isRTL);
  const grow = useAnimatedStyle(() => (reduced ? { opacity: progress.value }
    : slide.value ? { opacity: Math.min(1, progress.value * 8), transform: [{ translateX: (Math.min(1, progress.value) - 1) * slide.value * direction }] }
    : { opacity: Math.min(1, progress.value * 3), transform: [{ scale: 0.12 + 0.88 * progress.value }] }), [reduced, direction]);
  const layer = (
    <View ref={root} collapsable={false} pointerEvents={held.open ? "auto" : "none"} accessibilityViewIsModal={held.open}
      accessibilityElementsHidden={!held.open} onAccessibilityEscape={() => close()} style={StyleSheet.absoluteFill}
      onLayout={() => root.current?.measureInWindow((x, y) => setOrigin({ x, y }))}>
      <Animated.View style={[StyleSheet.absoluteFill, dim]}>
        <Pressable ref={scrim} accessibilityRole="button" accessibilityLabel={held.panel.dismiss} onPress={() => close()}
          style={[StyleSheet.absoluteFill, { backgroundColor: "rgba(0,0,0,0.28)" }]} />
      </Animated.View>
      {/* The panel places itself in the window, as it would in a Modal, wherever the screen starts. */}
      <Animated.View pointerEvents="box-none" style={[{ position: "absolute", top: -origin.y, [I18nManager.isRTL ? "right" : "left"]: -origin.x, width: box.width, height: box.height, transformOrigin: [held.from.x, held.from.y, 0] }, grow]}>
        <FaceCover on={held.open}>{held.panel.render(close)}</FaceCover>
      </Animated.View>
    </View>
  );
  return held.panel.edge ? <SwipeShut open={held.open} progress={progress} slide={slide} close={close}>{layer}</SwipeShut> : layer;
}

/** The swipe that puts a panel along the edge away again, from anywhere on the screen. While it is open, no edge swipe reaches the page under it. */
function SwipeShut({ open, progress, slide, close, children }: { open: boolean; progress: SharedValue<number>; slide: SharedValue<number>; close: Layers["close"]; children: ReactElement }) {
  const { width } = useWindowDimensions();
  const reduced = !!useReducedMotion();
  const direction = leadingDirection(I18nManager.isRTL);
  const travel = Math.min(420, width);
  useBackLayer("pane", () => close(), open);
  const shut = () => close();
  const pan = usePanGesture({
    enabled: open,
    maxPointers: 1,
    activeOffsetX: -direction * EDGE_SWIPE.ACTIVATE_X,
    failOffsetX: direction * EDGE_SWIPE.FAIL_OPPOSITE_X,
    failOffsetY: [-EDGE_SWIPE.FAIL_Y, EDGE_SWIPE.FAIL_Y],
    onActivate: () => {
      "worklet";
      // In place it looks the same however it came, so one that grew out of the button can slide away too.
      slide.value = travel;
    },
    onUpdate: (event) => {
      "worklet";
      progress.value = Math.min(1, Math.max(0, 1 + (event.translationX * direction) / travel));
    },
    onDeactivate: (event) => {
      "worklet";
      if (!event.canceled && commitsDrawer(event.translationX, event.velocityX, direction > 0 ? -1 : 1, width)) scheduleOnRN(shut);
      else progress.value = reduced ? withTiming(1, { duration: 150 }) : withSpring(1, SPRING);
    },
  });
  return <GestureDetector gesture={pan}>{children}</GestureDetector>;
}

/** Where the Touch Bar's button `index` from the bottom is, about: a panel grows from there. */
export function railButton(shape: { rail: "left" | "right" | null; viewport: { width: number; height: number } }, index: number): PullFrom {
  return { x: shape.rail === "left" ? 42 : shape.viewport.width - 42, y: shape.viewport.height - 50 - index * 52 };
}

/** A panel without a finger on its button, growing from `from`: the Touch Bar's buttons, which stay in reach of a second tap that closes it. */
export function usePullOpen() {
  const host = useContext(Host);
  return host ? (panel: PullPanel, from: PullFrom) => host.toggle({ panel, from }) : undefined;
}

/** A panel that a swipe from the leading edge brings in with the finger: for `useEdgePaneRegistration`. `travel` is how far it goes. */
export function useEdgeDrag(panel: () => PullPanel, travel: number): EdgeDrag | undefined {
  const host = useContext(Host);
  const pulled = useRef<Omit<Held, "open"> | undefined>(undefined);
  if (!host) return undefined;
  return {
    progress: host.progress,
    travel,
    begin: () => {
      host.slide.value = travel;
      pulled.current = { panel: panel(), from: { x: 0, y: 0 } };
      host.ready(pulled.current);
    },
    end: (opens) => {
      if (opens && pulled.current) host.open(pulled.current);
      else host.close();
    },
  };
}

/**
 * Around a button: a tap opens its panel, and a pull down on it opens it with the finger. Without a
 * panel (or a layer) the button keeps `onPress` and no pull.
 */
export function Pull({ panel, onPress, children }: {
  panel?: () => PullPanel;
  onPress?: () => void;
  children: (press: () => void) => ReactNode;
}) {
  const host = useContext(Host);
  const button = useRef<ViewInstance>(null);
  const from = useRef<PullFrom>({ x: 0, y: 0 });
  const measure = () => button.current?.measureInWindow((x, y, width, height) => { from.current = { x: x + width / 2, y: y + height / 2 }; });
  const pulled = useRef<PullPanel | undefined>(undefined);
  const ready = () => {
    if (!host || !panel) return;
    measure();
    pulled.current = panel();
    host.ready({ panel: pulled.current, from: from.current, button });
  };
  const end = (opens: boolean) => {
    if (opens && pulled.current) host?.open({ panel: pulled.current, from: from.current, button });
    else host?.close();
  };
  const drop = () => host?.drop();
  const dragging = useSharedValue(false);
  const armed = useSharedValue(false);
  const progress = host?.progress;
  const slide = host?.slide;
  const tick = () => haptic.select();
  const pan = usePanGesture({
    enabled: !!host && !!panel,
    maxPointers: 1,
    // Down only: a sideways or upward move belongs to whatever else is under the finger.
    activeOffsetY: 8,
    failOffsetY: -8,
    failOffsetX: [-24, 24],
    onBegin: () => {
      "worklet";
      if (progress) progress.value = 0;
      if (slide) slide.value = 0;
      armed.value = false;
      scheduleOnRN(ready);
    },
    onActivate: () => {
      "worklet";
      dragging.value = true;
    },
    onUpdate: (event) => {
      "worklet";
      if (!progress) return;
      progress.value = pullProgress(event.translationY);
      // One light tap, at the point where letting go opens it.
      if (!armed.value && progress.value >= PULL.commit) {
        armed.value = true;
        scheduleOnRN(tick);
      }
    },
    onDeactivate: (event) => {
      "worklet";
      scheduleOnRN(end, !event.canceled && pullOpens(pullProgress(event.translationY), event.velocityY));
    },
    onFinalize: () => {
      "worklet";
      if (!dragging.value) scheduleOnRN(drop);
      dragging.value = false;
    },
  });
  if (!host || !panel) return <>{children(() => onPress?.())}</>;
  return (
    <GestureDetector gesture={pan}>
      <View ref={button} collapsable={false} onLayout={measure}>
        {children(() => {
          measure();
          host.slide.value = 0;
          host.open({ panel: panel(), from: from.current, button });
        })}
      </View>
    </GestureDetector>
  );
}
