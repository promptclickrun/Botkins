// Whether an element may animate right now (Face spec page 39): true only while its window is in
// front, some of it is on screen, no modal or inert parent covers it, Reduce Motion is off and the
// person left animations on. When it turns false, stop the timer, frame loop or animation itself;
// hiding it with opacity still costs the work. When it turns true again, draw the current state and
// skip whatever would have played meanwhile. The phone's is mobile/src/ui/faceMotion.tsx.
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useAvatarAnimations } from "../Avatar";
import { observeVisibleAnimation } from "../visibleAnimation";

/** The same answer without React. `change` hears every turn, starting with false. Returns what stops it. */
export function observeFaceMotion(element: HTMLElement | SVGElement, change: (moves: boolean) => void): () => void {
  let last: boolean | undefined;
  const stop = observeVisibleAnimation(element, (state) => {
    const moves = state === "running";
    if (moves === last) return;
    last = moves;
    change(moves);
  });
  return () => stop?.();
}

/** `enabled` false subscribes to nothing and answers false. */
export function useFaceMotion(ref: RefObject<HTMLElement | SVGElement | null>, enabled = true): boolean {
  const wanted = useAvatarAnimations() && enabled;
  const [moves, setMoves] = useState(false);
  const watched = useRef<{ element: Element; stop: () => void } | null>(null);
  // Runs on every commit, because a ref can move to another element without telling anyone.
  useLayoutEffect(() => {
    const element = wanted ? ref.current : null;
    if (watched.current?.element === (element ?? undefined)) return;
    watched.current?.stop();
    watched.current = null;
    if (element) watched.current = { element, stop: observeFaceMotion(element, setMoves) };
    else setMoves(false);
  });
  useLayoutEffect(() => () => {
    watched.current?.stop();
    watched.current = null;
  }, []);
  return wanted && moves;
}
