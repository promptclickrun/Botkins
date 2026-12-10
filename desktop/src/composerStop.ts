/**
 * The composer's Stop button between the click and the reply ending. Adapted from T3 Code's
 * ComposerPrimaryActions (MIT, Copyright (c) 2026 T3 Tools Inc.; see THIRD-PARTY-NOTICES.txt).
 *
 * - "pending": Stop was pressed and the reply still runs. Stop is disabled ("Stopping") so a
 *   second press doesn't send a second stop.
 * - "timedOut": the reply ran on for STOP_PENDING_MAX_MS after Stop. Stop works again.
 * - "landed": the reply ended after a Stop. For STOP_LANDED_CLICK_GUARD_MS the button that takes
 *   Stop's place (Send or Live voice) ignores clicks, so a repeated Stop click can't start something.
 */
export type StopPhase = "pending" | "timedOut" | "landed" | null;

export const STOP_PENDING_MAX_MS = 10_000;
export const STOP_LANDED_CLICK_GUARD_MS = 500;

/** The phase once `busy` (a reply runs that Stop can end) is known. */
export function settleStopPhase(phase: StopPhase, busy: boolean): StopPhase {
  if ((phase === "pending" || phase === "timedOut") && !busy) return "landed";
  if (phase === "landed" && busy) return null;
  return phase;
}

/** Stop can't be pressed again while its first press is pending. */
export const stopDisabled = (phase: StopPhase) => phase === "pending";

/** The buttons in Stop's place ignore clicks just after a Stop landed. */
export const clicksGuarded = (phase: StopPhase) => phase === "landed";

/** The timer a phase runs, and the phase it moves to when the timer ends. */
export function stopPhaseTimer(phase: StopPhase): { ms: number; next: StopPhase } | null {
  if (phase === "pending") return { ms: STOP_PENDING_MAX_MS, next: "timedOut" };
  if (phase === "landed") return { ms: STOP_LANDED_CLICK_GUARD_MS, next: null };
  return null;
}
