import { createContext, type ReactNode, useEffect } from "react";
import { Animated, Easing, useAnimatedValue } from "react-native";
import { type StoreApi, useStore } from "zustand";
import { useLoopLedger, useMotion } from "./useMotion";

// A live feed has two native clocks. ChatPhase is a pass and then a rest, for every live label's
// sweep. ChatLoop never pauses, for the typing dots and the marks beside them.
// undefined is outside a feed (e.g. Activity). null is an explicitly still chat.
export const ChatPhase = createContext<Animated.Value | null | undefined>(undefined);
export const ChatLoop = createContext<Animated.Value | null>(null);
/** The dots can be seen, whether or not they may move (Reduce Motion). */
export const ChatSeen = createContext(false);
export const PASS_MS = 1_350;
export const REST_MS = 1_050;
export const LOOP_MS = 1_200;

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

/** A native loop with no rest and no JS wakeups. `running` must already answer useMotion. */
function useNativeLoop(running: boolean, owner: string) {
  const phase = useAnimatedValue(0, { useNativeDriver: true });
  useLoopLedger(owner, running);
  useEffect(() => {
    if (!running) return;
    phase.setValue(0);
    const loop = Animated.loop(Animated.timing(phase, {
      toValue: 1, duration: LOOP_MS, easing: Easing.linear, useNativeDriver: true, isInteraction: false,
    }));
    loop.start();
    return () => loop.stop();
  }, [phase, running]);
  return running ? phase : null;
}

export function ChatMotion({ active, inView, children }: { active: boolean; inView: StoreApi<boolean>; children: ReactNode }) {
  const visible = useStore(inView);
  const phase = useNativePass(active && visible, "ChatMotion");
  const loop = useNativeLoop(phase !== null, "ChatMotion");
  return <ChatSeen value={active && visible}><ChatLoop value={loop}><ChatPhase value={phase}>{children}</ChatPhase></ChatLoop></ChatSeen>;
}
