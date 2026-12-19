import { afterConnection } from "@/state/firstRun";
import { router } from "expo-router";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { LinkError } from "@/link/client";
import type { PairTarget } from "@/link/pairing";
import { pairWith } from "@/state/link";
import { startPath, usePrefs } from "@/state/prefs";
import { askPersonName } from "./askName";
import { showToast } from "@/state/store";
import { haptic } from "@/ui";

/**
 * Asks "Your name", then pairs with a computer and lands on Home. `error` is what to tell the person
 * when it fails. Closing "Your name" sends nothing.
 */
export function usePairing() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  // Native scan, keyboard and press events can all arrive before busy renders.
  const phase = useRef<"idle" | "left" | { controller: AbortController; navigating: boolean }>("idle");
  const ready = useCallback(() => phase.current === "idle", []);
  const leave = useCallback(() => {
    if (phase.current === "left") return false;
    if (phase.current !== "idle") phase.current.controller.abort();
    phase.current = "left";
    return true;
  }, []);
  const close = useCallback(() => {
    if (typeof phase.current === "object" && phase.current.navigating) return;
    if (!leave()) return;
    if (router.canGoBack()) router.back();
    else router.replace("/");
  }, [leave]);
  useLayoutEffect(() => {
    phase.current = "idle";
    return () => { leave(); };
  }, [leave]);
  async function start(target: PairTarget) {
    if (!ready()) return false;
    const attempt = { controller: new AbortController(), navigating: false };
    const { signal } = attempt.controller;
    phase.current = attempt;
    setBusy(true);
    setError(null);
    setErrorCode(null);
    try {
      const person = await askPersonName(signal);
      if (!person || signal.aborted) return false;
      const pairing = await pairWith(target, person);
      if (signal.aborted) return false;
      attempt.navigating = true;
      haptic.success();
      showToast("Paired with " + pairing.name, "success");
      await afterConnection(startPath(usePrefs.getState()));
      if (!signal.aborted) phase.current = "left";
      return true;
    } catch (reason) {
      if (signal.aborted) return false;
      haptic.warn();
      setError(reason instanceof LinkError ? reason.message : "Pairing didn't work. Try again.");
      setErrorCode(reason instanceof LinkError ? reason.code : null);
      return false;
    } finally {
      if (phase.current === attempt) {
        phase.current = "idle";
        setBusy(false);
      }
    }
  }
  return { busy, error, errorCode, start, ready, leave, close, clear: () => setError(null) };
}
