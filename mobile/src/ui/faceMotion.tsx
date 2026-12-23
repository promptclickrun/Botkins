// Whether something on the phone may animate right now (Face spec page 39, ENERGY.md): the app is in
// front, its page is the one on show, some of it is inside its scroller, no sheet or modal covers it,
// Reduce Motion is off and the person left Animations on. The rule is faceMayMove
// (desktop/src/shared/faceTokens.ts); the desktop's hook is desktop/src/face/useFaceMotion.ts.
//
// When `useFaceMotion` turns false, stop the timer, frame callback or animation itself: opacity 0
// still costs the work. When it turns true again, draw the current state and skip what was missed.
//
// Two things the phone can't tell by itself:
// - A scroller has to say it scrolled. Wrap it in `FaceViewport` and spread the handlers it gives you.
//   Outside one, an element counts as on screen while its page is.
// - A React Native `Modal` isn't a page. Wrap what it shows in `FaceCover`, and everything outside it
//   rests until it closes.
import { createContext, type ReactNode, type RefObject, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { type StyleProp, View, type ViewInstance, type ViewStyle } from "react-native";
import { faceMayMove } from "../../../desktop/src/shared/faceTokens";
import { useMotion } from "./useMotion";

/* ------------------------------------------------------------------ covers */

/** Open modals, the newest last. */
let covers: readonly symbol[] = [];
const coverListeners = new Set<() => void>();
function setCovers(next: readonly symbol[]) {
  covers = next;
  for (const listener of [...coverListeners]) listener();
}
const subscribeCovers = (listener: () => void) => {
  coverListeners.add(listener);
  return () => void coverListeners.delete(listener);
};
const Cover = createContext<symbol | undefined>(undefined);

/** Put this inside a `Modal`, around what it shows. While `on`, only what is inside may animate. */
export function FaceCover({ on = true, children }: { on?: boolean; children: ReactNode }) {
  const [id] = useState(() => Symbol("cover"));
  useLayoutEffect(() => {
    if (!on) return;
    setCovers([...covers, id]);
    return () => setCovers(covers.filter((open) => open !== id));
  }, [on, id]);
  return <Cover.Provider value={id}>{children}</Cover.Provider>;
}

/** Whether a modal is open over this component. */
export function useCovered(): boolean {
  const own = useContext(Cover);
  const get = () => covers.length > 0 && covers.at(-1) !== own;
  return useSyncExternalStore(subscribeCovers, get, get);
}

/* ------------------------------------------------------------------ viewport */

type Box = { x: number; y: number; w: number; h: number };
type Watcher = { ref: RefObject<ViewInstance | null>; seen: boolean; change: (seen: boolean) => void };
type Viewport = { watch: (watcher: Watcher) => () => void };
const ViewportContext = createContext<Viewport | null>(null);

const overlaps = (a: Box, b: Box) => a.w > 0 && a.h > 0 && a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
const measure = (node: ViewInstance | null, then: (box: Box) => void) => node?.measureInWindow((x, y, w, h) => then({ x, y, w, h }));

/** The least time between two rounds of measuring while a list scrolls. */
const MEASURE_MS = 100;

export type FaceViewportHandlers = {
  onScroll: () => void;
  onContentSizeChange: () => void;
  scrollEventThrottle: number;
};

/**
 * The frame of a scroller, for the elements inside it that ask `useFaceMotion`. `children` gets the
 * handlers to spread on the ScrollView or list. It measures only the elements that are asking, at most
 * once every 100 ms while scrolling and once when the scroll settles, and does nothing at rest.
 */
export function FaceViewport({ style, children }: { style?: StyleProp<ViewStyle>; children: (handlers: FaceViewportHandlers) => ReactNode }) {
  const frame = useRef<ViewInstance>(null);
  const [state] = useState(() => {
    const watchers = new Set<Watcher>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last = 0;
    const check = (only?: Watcher) => {
      if (!only) last = Date.now();
      if (!watchers.size) return;
      measure(frame.current, (view) => {
        for (const watcher of only ? [only] : [...watchers]) {
          measure(watcher.ref.current, (box) => {
            const seen = overlaps(box, view);
            if (!watchers.has(watcher) || seen === watcher.seen) return;
            watcher.seen = seen;
            watcher.change(seen);
          });
        }
      });
    };
    const scrolled = () => {
      if (timer || !watchers.size) return;
      timer = setTimeout(() => {
        timer = undefined;
        check();
      }, Math.max(16, MEASURE_MS - (Date.now() - last)));
    };
    return {
      stop: () => clearTimeout(timer),
      layout: () => check(),
      handlers: { onScroll: scrolled, onContentSizeChange: scrolled, scrollEventThrottle: 32 } satisfies FaceViewportHandlers,
      viewport: {
        watch(watcher) {
          watchers.add(watcher);
          check(watcher);
          return () => void watchers.delete(watcher);
        },
      } satisfies Viewport,
    };
  });
  // The frame's own ref is attached after the effects of the elements inside it, so look once more.
  useLayoutEffect(() => {
    state.layout();
    return state.stop;
  }, [state]);
  return (
    <ViewportContext.Provider value={state.viewport}>
      <View ref={frame} collapsable={false} style={style} onLayout={state.layout}>{children(state.handlers)}</View>
    </ViewportContext.Provider>
  );
}

/** Whether some of the element is inside its scroller. True outside a `FaceViewport`. */
function useIntersects(ref: RefObject<ViewInstance | null>, enabled: boolean): boolean {
  const viewport = useContext(ViewportContext);
  const [seen, setSeen] = useState(false);
  useLayoutEffect(() => {
    if (!viewport || !enabled) return;
    const stop = viewport.watch({ ref, seen: false, change: setSeen });
    return () => {
      stop();
      setSeen(false);
    };
  }, [viewport, enabled, ref]);
  return !viewport || seen;
}

/* ------------------------------------------------------------------ the hook */

/**
 * True only while `ref`'s element may animate. The ref's view needs `collapsable={false}` on Android.
 * `enabled` false subscribes to nothing and answers false.
 */
export function useFaceMotion(ref: RefObject<ViewInstance | null>, enabled = true): boolean {
  // The setting, Reduce Motion, the app in front and the page on show with no sheet over it.
  const allowed = useMotion(enabled, true);
  const covered = useCovered();
  const intersecting = useIntersects(ref, allowed && !covered);
  return faceMayMove({ foreground: allowed, route: allowed, allowed, covered, intersecting });
}
