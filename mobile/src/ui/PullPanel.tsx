// A button whose panel opens by a tap, or by pulling down on it: the panel grows out of the button and
// follows the finger (pull.ts says where it goes when let go). Each screen has one layer for it
// (PullHost, in src/app/_layout.tsx), in the page, because a Modal can't follow a finger. It keeps what a
// Modal gives: VoiceOver stays inside and escapes, Android's Back closes it, and what it covers rests.
import { createContext, type ReactNode, type RefObject, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, BackHandler, I18nManager, Platform, Pressable, StyleSheet, useWindowDimensions, View, type ViewInstance } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { type SharedValue, useAnimatedStyle, useReducedMotion, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { FaceCover } from "./cover";
import { haptic } from "./haptics";
import { PULL, pullOpens, pullProgress } from "./pull";

export type PullPanel = {
  /** What closes it is called, for a screen reader. */
  dismiss: string;
  /** The panel places itself in the screen. `close` takes what to do once it is gone. */
  render: (close: (then?: () => void) => void) => ReactNode;
  onShow?: (shown: boolean) => void;
};
/** Where the panel grows from, in the window. */
export type PullFrom = { x: number; y: number };

type Held = { panel: PullPanel; from: PullFrom; button?: RefObject<ViewInstance | null>; open: boolean };
type Layers = {
  progress: SharedValue<number>;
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
      progress, open, close,
      // Panels are made anew for each press, so what closes one says which it is.
      toggle: (next) => (shown.current?.open && shown.current.panel.dismiss === next.panel.dismiss ? close() : open(next)),
      ready: (next) => setHeld((now) => (now?.open ? now : { ...next, open: false })),
      drop: () => setHeld((now) => (now?.open ? now : null)),
    };
  }, [progress, reduced, gone]);
  return (
    <Host.Provider value={layers}>
      {/* TalkBack has no modal views: what is behind an open panel is taken out of its way. */}
      {Platform.OS === "android" ? <View style={{ flex: 1 }} importantForAccessibility={held?.open ? "no-hide-descendants" : "auto"}>{children}</View> : children}
      {held && <Layer held={held} progress={progress} close={layers.close} />}
    </Host.Provider>
  );
}

function Layer({ held, progress, close }: { held: Held; progress: SharedValue<number>; close: Layers["close"] }) {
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
  const grow = useAnimatedStyle(() => (reduced ? { opacity: progress.value }
    : { opacity: Math.min(1, progress.value * 3), transform: [{ scale: 0.12 + 0.88 * progress.value }] }), [reduced]);
  return (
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
          host.open({ panel: panel(), from: from.current, button });
        })}
      </View>
    </GestureDetector>
  );
}
