// A gesture is seven 120 ms steps. Phase zero is the still frame, including the 1.56 s rest.
export const RIPPLE_PHASES = [0, 1, 2, 3, 4, 5, 6, 7];

/** Lift in points for a zero-based dot. Neighbouring dots overlap for one step. */
export function rippleLift(phase: number, dot: number): number {
  const distance = Math.abs(phase - 2 * (dot + 1));
  return distance === 0 ? 5 : distance === 1 ? 2 : 0;
}

/** One clock for all three dots. The visible bubble owns it, never the turn or the text stream. */
export function startRipple(paint: (phase: number) => void): () => void {
  let phase = 0;
  let timer: ReturnType<typeof setTimeout>;
  const advance = () => {
    phase = (phase + 1) % RIPPLE_PHASES.length;
    timer = setTimeout(advance, phase === 0 ? 1560 : 120);
    paint(phase);
  };
  advance();
  return () => {
    clearTimeout(timer);
    if (phase !== 0) paint(0);
  };
}
