// The working marks' motion, as plain timing (no React Native imports, so tests/work-steps.test.ts
// runs it). Like the shimmer (shimmerSteps.ts), a mark moves in a few jumps of a native value and then
// rests with no updates at all: no frame loop, no React render (battery review, 2026-12-05; the owner
// chose these stepped marks over still ones).
//
// Breath: a live dot dims and comes back in four steps, a quarter second apart, then rests two seconds.
// Turn: the todo under way turns once in eight 45° jumps, then rests a second.

export type StepPlan = { values: readonly number[]; stepMs: number; restMs: number };

export const BREATH: StepPlan = { values: [0.7, 0.45, 0.7, 1], stepMs: 250, restMs: 2_000 };
export const TURN: StepPlan = { values: [45, 90, 135, 180, 225, 270, 315, 360], stepMs: 125, restMs: 1_000 };
/** The island chip's spinner: eight rays turn one ray at a time, eight steps in 0.8 s, then a short rest. */
export const SPIN: StepPlan = { values: [45, 90, 135, 180, 225, 270, 315, 360], stepMs: 100, restMs: 1_200 };

/** Updates a second on average over one cycle: the cost of a plan. */
export function updatesPerSecond({ values, stepMs, restMs }: StepPlan): number {
  return values.length / ((values.length * stepMs + restMs) / 1000);
}

/**
 * Sets each value in turn, `stepMs` apart, then waits `restMs` after the last and starts over, until
 * the returned stop is called. The value starts at rest: the first step comes after a rest, so marks
 * that appear together don't all move at once with the first frame.
 */
export function startSteps(value: { setValue(value: number): void }, { values, stepMs, restMs }: StepPlan): () => void {
  let step = -1;
  let timer: ReturnType<typeof setTimeout>;
  const advance = () => {
    step = (step + 1) % values.length;
    value.setValue(values[step]);
    timer = setTimeout(advance, step === values.length - 1 ? restMs + stepMs : stepMs);
  };
  timer = setTimeout(advance, restMs);
  return () => clearTimeout(timer);
}
