// What keeps the person from seeing a view, for anything that animates (useMotion.ts, faceMotion.tsx):
// a modal over it, and a part of a screen that is covered or kept mounted out of view. No React Native
// imports.
import { createContext, type ReactNode, type RefObject, useContext, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { ViewInstance } from "react-native";

/* ------------------------------------------------------------------ parts of a screen */

type Part = { hidden: boolean; covered: boolean };
const SEEN: Part = { hidden: false, covered: false };
const PartContext = createContext(SEEN);

/**
 * Says that a part of a screen can't be seen, to everything inside it. `hidden`: none of it shows (a
 * parked page), so what polls or streams for it stops too (useOnShow). `covered`: something lies over
 * it, so only what moves rests. It stays mounted either way, with its drafts and its scroll.
 */
export function Unseen({ hidden = false, covered = false, children }: { hidden?: boolean; covered?: boolean; children: ReactNode }) {
  const above = useContext(PartContext);
  const h = above.hidden || hidden;
  const c = above.covered || covered;
  const part = useMemo(() => ({ hidden: h, covered: c }), [h, c]);
  return <PartContext.Provider value={part}>{children}</PartContext.Provider>;
}

export const useUnseen = () => useContext(PartContext);

/* ------------------------------------------------------------------ scrollers */

export type Watcher = { ref: RefObject<ViewInstance | null>; seen: boolean; change: (seen: boolean) => void };
export type Viewport = { watch: (watcher: Watcher) => () => void };
/** The scroller around an element (faceMotion.tsx's FaceViewport). */
export const ViewportContext = createContext<Viewport | null>(null);

/* ------------------------------------------------------------------ modals */

/** Open modals, the top one last. Each is its own id after those of the modals it is inside. */
let open: readonly (readonly symbol[])[] = [];
const listeners = new Set<() => void>();
function setOpen(next: typeof open) {
  open = next;
  for (const listener of [...listeners]) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const skip = () => () => {};
const no = () => false;
const Inside = createContext<readonly symbol[]>([]);

/**
 * Around what a modal shows (ui/Modal.tsx does it). While `on`, only what is inside may animate, and
 * what hides or scrolls the page behind doesn't apply in here.
 */
export function FaceCover({ on = true, children }: { on?: boolean; children: ReactNode }) {
  const above = useContext(Inside);
  const part = useContext(PartContext);
  const viewport = useContext(ViewportContext);
  const [id] = useState(() => Symbol("cover"));
  const mine = useMemo(() => [...above, id], [above, id]);
  useLayoutEffect(() => {
    if (!on) return;
    // A modal inside this one that opened with it ran its effect first: this one goes under it.
    const inner = open.findIndex((modal) => modal.includes(id));
    setOpen(inner < 0 ? [...open, mine] : [...open.slice(0, inner), mine, ...open.slice(inner)]);
    return () => setOpen(open.filter((modal) => modal !== mine));
  }, [on, id, mine]);
  return (
    <Inside.Provider value={on ? mine : above}>
      <PartContext.Provider value={on ? SEEN : part}>
        <ViewportContext.Provider value={on ? null : viewport}>{children}</ViewportContext.Provider>
      </PartContext.Provider>
    </Inside.Provider>
  );
}

/** Whether a modal is open over this component. `enabled` false subscribes to nothing. */
export function useModalCovered(enabled = true): boolean {
  const own = useContext(Inside).at(-1);
  const get = () => open.length > 0 && open.at(-1)!.at(-1) !== own;
  return useSyncExternalStore(enabled ? subscribe : skip, enabled ? get : no, no);
}
