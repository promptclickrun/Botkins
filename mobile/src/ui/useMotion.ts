// One answer to "may this move now?" for every continuous animation on the phone (battery review,
// 2026-12-05). It is true only when Settings › Appearance › Animations is on, Reduce Motion is off,
// the app is in front, and this view can be seen with nothing over it: no page, sheet or modal. A
// loop that reads it stops when any of them changes, and a component that never asks (enabled false)
// subscribes to nothing.
//
// The live chat marks loop without a rest and the live text sweeps then rests, both on native
// drivers (chatMotion.tsx). Neither needs a JS frame loop.
// tests/motion.test.ts checks that every infinite loop under src reads this hook.
import { useEffect } from "react";
import { type ResourceHandle, trackResource } from "@/state/ledger";
import { usePrefs } from "@/state/prefs";
import { useAppActive } from "@/state/useAppActive";
import { useModalCovered } from "./cover";
import { motionAllowed } from "./motion";
import { useReducedMotion } from "./reducedMotion";
import { useOnShow } from "./useOnShow";

/**
 * Whether a continuous animation in this component may run now. `enabled` false: it never asks. Use
 * `useFaceMotion` (faceMotion.tsx) to rest off screen in a scroller too.
 *
 * `movesWhenCovered` gives the reason this one carries on under a sheet or a modal. That is only
 * right for a short, one-off transition that belongs to the cover itself, or that would play again
 * when the cover closes (ENERGY.md). A loop never qualifies.
 */
export function useMotion(enabled = true, { movesWhenCovered }: { movesWhenCovered?: string } = {}): boolean {
  const setting = usePrefs((prefs) => prefs.avatarAnimations);
  const reduced = useReducedMotion();
  const wanted = motionAllowed({ enabled, setting, reduced, shown: true, active: true });
  const rests = movesWhenCovered === undefined;
  const onShow = useOnShow(wanted, rests);
  const covered = useModalCovered(wanted && rests);
  const shown = onShow && !covered;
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
