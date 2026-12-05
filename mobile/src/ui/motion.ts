// The plain rule behind useMotion (no React Native imports, so tests/motion.test.ts runs it).

export type MotionInputs = {
  /** The component wants to move at all (it is on screen and has something to show). */
  enabled: boolean;
  /** Settings › Appearance › Animations, saved as prefs.avatarAnimations. */
  setting: boolean;
  /** The phone's Reduce Motion. */
  reduced: boolean;
  /** The screen this component is on can be seen. */
  shown: boolean;
  /** The app is in front. */
  active: boolean;
};

export function motionAllowed({ enabled, setting, reduced, shown, active }: MotionInputs): boolean {
  return enabled && setting && !reduced && shown && active;
}
