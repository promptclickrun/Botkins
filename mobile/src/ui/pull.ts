// Where a pulled panel goes (PullPanel.tsx). No React Native imports, so tests/pull-panel.test.ts runs it.

/** The finger's travel for a whole panel, the share of it that opens on release, and the speeds that decide sooner. */
export const PULL = { travel: 220, commit: 0.35, flick: 700, back: 300 } as const;

export function pullProgress(translationY: number): number {
  "worklet";
  return Math.min(1, Math.max(0, translationY / PULL.travel));
}

/** Let go: open past the commit point or on a flick down, and back to the button when pushed back up. */
export function pullOpens(progress: number, velocityY: number): boolean {
  "worklet";
  return velocityY > -PULL.back && (progress >= PULL.commit || velocityY > PULL.flick);
}
