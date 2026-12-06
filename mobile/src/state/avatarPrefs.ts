// On, as the desktop app is: only the agent you are with moves (its page, its chat, live voice), and
// only while that screen is shown and the app is in front (owner, 2026-11-24). Since the battery
// review (2026-12-05) the same switch holds every continuous animation on the phone (src/ui/useMotion.ts):
// faces, loaders, the working marks (stepped, src/ui/WorkMarks.tsx) and decorations.
export const DEFAULT_AVATAR_ANIMATIONS = true;
export const ANIMATIONS_TITLE = "Animations";
export const ANIMATIONS_ON = "Avatars, loaders and working marks move. May use more battery.";
export const ANIMATIONS_OFF = "Everything holds still.";

/** The Appearance row's subtitle for the switch's state. */
export function animationsSubtitle(on: boolean): string {
  return on ? ANIMATIONS_ON : ANIMATIONS_OFF;
}

/** A saved choice is kept; a phone that never chose gets the default. */
export function readAvatarAnimations(value: unknown): boolean {
  return typeof value === "boolean" ? value : DEFAULT_AVATAR_ANIMATIONS;
}
