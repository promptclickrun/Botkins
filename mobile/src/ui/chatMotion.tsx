import { createContext, type ReactNode, useEffect } from "react";
import { Animated, Easing, useAnimatedValue } from "react-native";
import { type StoreApi, useStore } from "zustand";
import { useLoopLedger, useMotion } from "./useMotion";

// A single native pass drives the three dots, the interim arc and every live label in a feed.
// undefined is outside a feed (e.g. Activity). null is an explicitly still chat.
export const ChatPhase = createContext<Animated.Value | null | undefined>(undefined);
export const PASS_MS = 1_350;
export const REST_MS = 1_050;

export function useNativePass(enabled: boolean, owner: string) {
  const running = useMotion(enabled);
  const phase = useAnimatedValue(0, { useNativeDriver: true });
  useLoopLedger(owner, running, "sweep");
  useEffect(() => {
    if (!running) return;
    let stopped = false;
    let rest: ReturnType<typeof setTimeout> | undefined;
    const pass = Animated.timing(phase, {
      toValue: 1, duration: PASS_MS, easing: Easing.linear, useNativeDriver: true, isInteraction: false,
    });
    function play() {
      if (stopped) return;
      phase.setValue(0);
      pass.start(({ finished }) => {
        if (!stopped && finished) rest = setTimeout(play, REST_MS);
      });
    }
    play();
    return () => {
      stopped = true;
      clearTimeout(rest);
      pass.stop();
    };
  }, [phase, running]);
  return running ? phase : null;
}

export function ChatMotion({ active, inView, children }: { active: boolean; inView: StoreApi<boolean>; children: ReactNode }) {
  const visible = useStore(inView);
  const phase = useNativePass(active && visible, "ChatMotion");
  return <ChatPhase value={phase}>{children}</ChatPhase>;
}
