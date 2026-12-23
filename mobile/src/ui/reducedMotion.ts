// The phone's Reduce Motion, for everything that moves.
import { useSyncExternalStore } from "react";
import { AccessibilityInfo } from "react-native";

/** Shared Reduce Motion subscription: one native listener across every mounted avatar and indicator. */
let reducedMotionValue = true;
let reducedMotionSub: { remove(): void } | null = null;
let reducedMotionPending = false;
const reducedMotionListeners = new Set<() => void>();

function notifyReducedMotion(value: boolean) {
  if (reducedMotionValue === value) return;
  reducedMotionValue = value;
  for (const listener of reducedMotionListeners) listener();
}

function subscribeReducedMotion(listener: () => void) {
  reducedMotionListeners.add(listener);
  if (!reducedMotionSub) {
    let acceptInitial = true;
    reducedMotionSub = AccessibilityInfo.addEventListener("reduceMotionChanged", (value) => {
      acceptInitial = false;
      notifyReducedMotion(value);
    });
    if (!reducedMotionPending) {
      reducedMotionPending = true;
      void AccessibilityInfo.isReduceMotionEnabled().then(
        (value) => {
          reducedMotionPending = false;
          if (acceptInitial && reducedMotionListeners.size > 0) notifyReducedMotion(value);
        },
        () => {
          reducedMotionPending = false;
        },
      );
    }
  }
  return () => {
    reducedMotionListeners.delete(listener);
    if (reducedMotionListeners.size === 0 && reducedMotionSub) {
      reducedMotionSub.remove();
      reducedMotionSub = null;
    }
  };
}

/** Hold still until the phone answers, and follow changes while any avatar or dot is mounted. */
export function useReducedMotion() {
  return useSyncExternalStore(subscribeReducedMotion, () => reducedMotionValue, () => true);
}
