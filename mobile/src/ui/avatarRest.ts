import type { AvatarState } from "@/state/hooks";

export const avatarMotion = {
  idle: "rest",
  waiting: "rest",
  "needs-input": "rest",
  pending: "rest",
  /** A bot that has gone quiet is still: no breathing pass and no blink (Face spec page 38). */
  sleeping: "still",
  thinking: "loop",
  planning: "loop",
  browsing: "loop",
  coding: "loop",
  working: "loop",
  retrying: "loop",
  talking: "loop",
  listening: "loop",
  completed: "once",
  happy: "once",
  error: "once",
  like: "once",
  love: "once",
  laugh: "once",
  sad: "once",
  wave: "once",
} as const satisfies Record<AvatarState, "still" | "rest" | "loop" | "once">;

/** The phone's setting and its accessibility preference both override a caller's motion request. */
export function avatarCanMove(enabled: boolean, reducedMotion: boolean, requested: boolean) {
  return enabled && !reducedMotion && requested;
}

// When resting faces breathe and blink: the same clock as the desktop's.
export { avatarBeat, nextPass, REST_BEAT_MS, REST_LATE_MS, REST_SPREAD_MS, schedulePasses, scheduleRestPasses } from "../../../desktop/src/shared/avatarRest";
