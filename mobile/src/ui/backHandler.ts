// Unified back handler for Android hardware/predictive back and iOS VoiceOver accessibilityEscape.
// On Android with enableOnBackInvokedCallback=true, the BackHandler listener attaches ONLY while
// an overlay, route guard or tab return is active so native predictive back stays intact.
import { router } from "expo-router";
import { useEffect, useId, useRef } from "react";
import { BackHandler, Platform } from "react-native";
import { type BackLayerKind, createBackRegistry } from "./backPriority";

export const backRegistry = createBackRegistry();

/**
 * Registers an active overlay or route back guard in the unified dismissal order:
 * pane (drawer/side pane) -> sheet (modal/sheet) -> route (screen guard) -> tab root or stack pop.
 */
export function useBackLayer(kind: BackLayerKind, onBack: () => boolean | void, active: boolean = true) {
  const id = useId();
  const handlerRef = useRef(onBack);
  handlerRef.current = onBack;

  useEffect(() => {
    if (!active) {
      backRegistry.unregister(id);
      return;
    }
    backRegistry.register(id, kind, () => handlerRef.current());
    return () => {
      backRegistry.unregister(id);
    };
  }, [id, kind, active]);
}

/**
 * Dispatches back through the single unified order (pane -> sheet -> route -> tab -> pop).
 * Used by VoiceOver two-finger scrub (onAccessibilityEscape) and the root Android BackHandler.
 */
export function triggerAccessibilityEscape(): boolean {
  return backRegistry.dispatch(() => {
    if (router.canGoBack()) {
      router.back();
      return true;
    }
    return false;
  });
}

/**
 * Mounts ONE Android BackHandler at the app root, attached only while at least one overlay or
 * custom route or tab handler is active. When none are active, Android's native predictive back runs untouched.
 */
export function useRootBackHandler() {
  useEffect(() => {
    if (Platform.OS !== "android") return;
    let subscription: { remove: () => void } | null = null;

    const sync = () => {
      const needed = backRegistry.hasActive();
      if (needed && !subscription) {
        subscription = BackHandler.addEventListener("hardwareBackPress", () => backRegistry.dispatch());
      } else if (!needed && subscription) {
        subscription.remove();
        subscription = null;
      }
    };

    sync();
    const unsubscribe = backRegistry.subscribe(sync);
    return () => {
      unsubscribe();
      subscription?.remove();
      subscription = null;
    };
  }, []);
}
