// One answer to "may this move now?" for every continuous animation on the phone (battery review,
// 2026-12-05). It is true only when Settings › Appearance › Animations is on, Reduce Motion is off,
// the screen this component is on can be seen, and the app is in front. A loop that reads it stops
// when any of the four changes, and a component that never asks (enabled false) subscribes to nothing.
//
// The live chat marks loop without a rest and the live text sweeps then rests, both on native
// drivers (chatMotion.tsx). Neither needs a JS frame loop.
// tests/motion.test.ts checks that every infinite loop under src reads this hook.
import { useEffect } from "react";
import { type ResourceHandle, trackResource } from "@/state/ledger";
import { usePrefs } from "@/state/prefs";
import { useAppActive } from "@/state/useAppActive";
import { useReducedMotion } from "./BotAvatar";
import { motionAllowed } from "./motion";
import { useOnShow } from "./useOnShow";

/**
 * Whether a continuous animation in this component may run now. `enabled` false: it never asks. With
 * `sheetsCover` it also rests under a sheet. Use `useFaceMotion` (faceMotion.tsx) to rest off screen too.
 */
export function useMotion(enabled = true, sheetsCover = false): boolean {
  const setting = usePrefs((prefs) => prefs.avatarAnimations);
  const reduced = useReducedMotion();
  const wanted = motionAllowed({ enabled, setting, reduced, shown: true, active: true });
  const shown = useOnShow(wanted, sheetsCover);
  const active = useAppActive(wanted && shown);
  return motionAllowed({ enabled, setting, reduced, shown, active });
}

/** Counts a running loop in the dev resource ledger, so a working chat can be checked for strays. */
export function useLoopLedger(owner: string, running: boolean, reason = "loop") {
  useEffect(() => {
    if (!running) return;
    const entry: ResourceHandle = trackResource("animation", owner, reason);
    return () => entry.release();
  }, [owner, running, reason]);
}
