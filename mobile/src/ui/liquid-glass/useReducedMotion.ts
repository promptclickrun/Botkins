import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";

let reducedKnown: boolean | undefined;

/** Subscribes to the OS Reduce Motion accessibility preference. */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(reducedKnown ?? false);

  useEffect(() => {
    let active = true;
    const sub = AccessibilityInfo.addEventListener?.("reduceMotionChanged", (value) => {
      reducedKnown = value;
      if (active) setReduced(value);
    });
    void AccessibilityInfo.isReduceMotionEnabled?.().then(
      (value) => {
        reducedKnown = value;
        if (active) setReduced(value);
      },
      () => {},
    );
    return () => {
      active = false;
      sub?.remove?.();
    };
  }, []);

  return reduced;
}
