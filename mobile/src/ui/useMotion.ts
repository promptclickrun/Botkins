// One answer to "may this move now?" for every continuous animation on the phone (battery review,
// 2026-12-05). It is true only when Settings › Appearance › Animations is on, Reduce Motion is off,
// the screen this component is on can be seen, and the app is in front. A loop that reads it stops
// when any of the four changes, and a component that never asks (enabled false) subscribes to nothing.
//
// The rule for what may loop at all: a status mark that shows for as long as a bot works (a dot, a
// todo in progress, "Waiting on you") is drawn still, whatever this says. Only a loader for a short
// wait, a bot's face and a control's own decoration may move, and only while this is true.
// tests/motion.test.ts checks that every infinite loop under src reads this hook.
import { useEffect } from "react";
import { type ResourceHandle, trackResource } from "@/state/ledger";
import { usePrefs } from "@/state/prefs";
import { useAppActive } from "@/state/useAppActive";
import { useReducedMotion } from "./BotAvatar";
import { motionAllowed } from "./motion";
import { useOnShow } from "./useOnShow";

/** Whether a continuous animation in this component may run now. `enabled` false: it never asks. */
export function useMotion(enabled = true): boolean {
  const setting = usePrefs((prefs) => prefs.avatarAnimations);
  const reduced = useReducedMotion();
  const wanted = motionAllowed({ enabled, setting, reduced, shown: true, active: true });
  const shown = useOnShow(wanted);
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
