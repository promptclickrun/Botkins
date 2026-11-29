// Main's chat owns the moving face so it can finish returning after the call has ended.
import { createContext, useContext, useLayoutEffect, useRef, useState, type ComponentRef, type ReactNode, type RefObject } from "react";
import { Animated, Easing, View, useAnimatedValue } from "react-native";
import type { Bot } from "@/link/types";
import { BotAvatar, useReducedMotion } from "@/ui/BotAvatar";
import { AvatarMelt, useMeltTexture } from "./AvatarMelt";
import { useLiveCall } from "./liveCall";
import type { Flight, Spot } from "./meltGeometry";

type Place = "home" | "dock";
type NativeView = ComponentRef<typeof View>;
type Anchor = RefObject<NativeView | null>;
const Faces = createContext<{ home: Anchor; dock: Anchor; visible: Place | "moving" } | null>(null);

function center(anchor: Anchor): Spot | null {
  const box = anchor.current?.getBoundingClientRect();
  if (!box || box.width <= 0 || box.height <= 0) return null;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, size: box.width };
}

/** The real faces retain their layout and touch targets while the overlay carries their artwork. */
export function VoiceAvatarAnchor({ place, size, children }: { place?: Place; size: number; children: ReactNode }) {
  const faces = useContext(Faces);
  if (!faces || !place) return children;
  return (
    <View ref={faces[place]} collapsable={false} style={{ width: size, height: size, opacity: faces.visible === place ? 1 : 0 }}>
      {faces.visible === place || faces.visible === "moving" ? children : null}
    </View>
  );
}

/** An empty chat already has a portrait in its greeting. Clear it from the flight path. */
export function GreetingPortrait({ children }: { children: ReactNode }) {
  const faces = useContext(Faces);
  return faces && faces.visible !== "home" ? null : children;
}

export function VoiceAvatarTransition({ bot, chatId, children }: { bot: Bot; chatId: string; children: ReactNode }) {
  const active = useLiveCall(s => s.call?.chatId === chatId && s.call.botId === bot.id && !s.call.typing);
  const reduced = useReducedMotion();
  const texture = useMeltTexture(bot, !reduced);
  const fade = reduced || !texture;
  const stage = useRef<NativeView>(null);
  const home = useRef<NativeView>(null);
  const dock = useRef<NativeView>(null);
  const lastDock = useRef<Spot | null>(null);
  const progress = useAnimatedValue(0);
  const [position, setPosition] = useState<Place | Flight>("home");
  const visible = typeof position === "string" ? position : "moving";

  // Capture the current dock before a call ends or the keyboard replaces it. Its position
  // may have changed during the call (rotation, a request, or a longer status line).
  useLayoutEffect(() => useLiveCall.subscribe(() => {
    const spot = center(dock);
    if (spot) lastDock.current = spot;
  }), []);

  useLayoutEffect(() => {
    if (!active && !lastDock.current) {
      progress.setValue(0);
      setPosition("home");
      return;
    }
    const target = active ? 1 : 0;
    const place = active ? "dock" : "home";
    let frame = 0;
    let run: Animated.CompositeAnimation | undefined;
    let cancelled = false;
    const settle = () => {
      setPosition(place);
      if (!active) lastDock.current = null;
    };
    // The dock mounts with the call. Give the native views a layout pass before measuring.
    const start = (tries: number) => {
      const origin = stage.current?.getBoundingClientRect();
      const from = center(home);
      const to = active ? center(dock) : lastDock.current;
      if (to) lastDock.current = to;
      if (!origin || !from || !to) {
        if (tries > 0) frame = requestAnimationFrame(() => start(tries - 1));
        else {
          progress.setValue(target);
          settle();
        }
        return;
      }
      setPosition({
        home: { ...from, x: from.x - origin.x, y: from.y - origin.y },
        dock: { ...to, x: to.x - origin.x, y: to.y - origin.y },
      });
      run = Animated.timing(progress, {
        toValue: target,
        duration: fade ? 220 : 960,
        easing: fade ? Easing.inOut(Easing.cubic) : Easing.linear,
        useNativeDriver: true,
      });
      run.start(({ finished }) => {
        if (finished && !cancelled) settle();
      });
    };
    start(3);
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      run?.stop();
    };
  }, [active, progress, fade]);

  let overlay: ReactNode = null;
  if (typeof position !== "string" && texture) {
    overlay = <AvatarMelt texture={texture} flight={position} progress={progress} />;
  } else if (typeof position !== "string") {
    const { home: source, dock: destination } = position;
    const size = destination.size;
    // With Reduce Motion the face changes places while completely transparent.
    const mix = (from: number, to: number) => progress.interpolate({
      inputRange: [0, 0.45, 0.55, 1], outputRange: [from, from, to, to],
    });
    overlay = (
      <Animated.View
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{
          position: "absolute", left: 0, top: 0, width: size, height: size,
          opacity: progress.interpolate({ inputRange: [0, 0.45, 0.55, 1], outputRange: [1, 0, 0, 1] }),
          transform: [
            { translateX: mix(source.x - size / 2, destination.x - size / 2) },
            { translateY: mix(source.y - size / 2, destination.y - size / 2) },
            { scale: mix(source.size / size, 1) },
          ],
        }}
      >
        <BotAvatar bot={bot} size={size} animated={false} badge={false} />
      </Animated.View>
    );
  }
  return (
    <Faces.Provider value={{ home, dock, visible }}>
      <View ref={stage} collapsable={false} style={{ flex: 1 }}>
        {children}
        {overlay}
      </View>
    </Faces.Provider>
  );
}
