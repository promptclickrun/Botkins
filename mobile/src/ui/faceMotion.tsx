// Whether something on the phone may animate right now (Face spec page 39, ENERGY.md): the app is in
// front, its page is the one on show, some of it is inside its scroller, no sheet, modal or page
// covers it, Reduce Motion is off and the person left Animations on. The rule is faceMayMove
// (desktop/src/shared/faceTokens.ts); the desktop's hook is desktop/src/face/useFaceMotion.ts.
//
// When `useFaceMotion` turns false, stop the timer, frame callback or animation itself: opacity 0
// still costs the work. When it turns true again, draw the current state and skip what was missed.
//
// Two things the phone can't tell by itself:
// - A scroller has to say it scrolled. Wrap it in `FaceViewport` and spread the handlers it gives you
//   (Page, Sheet, FacePage and FaceScroll do). Outside one, an element counts as on screen while its page is.
// - A part of a screen kept mounted out of view isn't a page. Put it in `Unseen` (cover.tsx). A modal
//   isn't either: the app's `Modal` (Modal.tsx) covers what is under it.
import { type ReactNode, type RefObject, useContext, useLayoutEffect, useRef, useState } from "react";
import { type StyleProp, View, type ViewInstance, type ViewStyle } from "react-native";
import { useAppActive } from "@/state/useAppActive";
import { faceMayMove } from "../../../desktop/src/shared/faceTokens";
import { useModalCovered, type Viewport, ViewportContext, type Watcher } from "./cover";
import { useMotion } from "./useMotion";
import { useOnShow } from "./useOnShow";

export { FaceCover, Unseen } from "./cover";

/* ------------------------------------------------------------------ viewport */

type Box = { x: number; y: number; w: number; h: number };

const overlaps = (a: Box, b: Box) => a.w > 0 && a.h > 0 && a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
const measure = (node: ViewInstance | null, then: (box: Box) => void) => node?.measureInWindow?.((x, y, w, h) => then({ x, y, w, h }));

/** The least time between two rounds of measuring while a list scrolls. */
const MEASURE_MS = 100;

export type FaceViewportHandlers = {
  onScroll: () => void;
  onContentSizeChange: () => void;
  scrollEventThrottle: number;
  /** Given with `frame`, for the scroller to say where it is. */
  onLayout?: () => void;
};

type FaceViewportProps = {
  style?: StyleProp<ViewStyle>;
  /** The scroller's own ref, when it is its own frame. No view is put around it (a native sheet lays out its own children). */
  frame?: RefObject<ViewInstance | null>;
  children: (handlers: FaceViewportHandlers) => ReactNode;
};

/**
 * The frame of a scroller, for the elements inside it that ask `useFaceMotion`. `children` gets the
 * handlers to spread on the ScrollView or list. It measures only the elements that are asking, at most
 * once every 100 ms while scrolling and once when the scroll settles, and does nothing at rest.
 */
export function FaceViewport({ style, frame: scroller, children }: FaceViewportProps) {
  const own = useRef<ViewInstance>(null);
  const frame = scroller ?? own;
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
      {scroller ? children({ ...state.handlers, onLayout: state.layout }) : (
        <View ref={own} collapsable={false} style={style} onLayout={state.layout}>{children(state.handlers)}</View>
      )}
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

/* ------------------------------------------------------------------ the hooks */

/**
 * True only while `ref`'s element may animate. The ref's view needs `collapsable={false}` on Android.
 * `enabled` false subscribes to nothing and answers false.
 */
export function useFaceMotion(ref: RefObject<ViewInstance | null>, enabled = true): boolean {
  // The setting, Reduce Motion, the app in front, the page on show and nothing over it.
  const allowed = useMotion(enabled);
  const intersecting = useIntersects(ref, allowed);
  return faceMayMove({ foreground: allowed, route: allowed, allowed, covered: false, intersecting });
}

/**
 * Whether `ref`'s element can be seen at all, whatever the motion settings say: for a page of its
 * own (HtmlFrame.tsx), which is told when it is hidden.
 */
export function useSeen(ref: RefObject<ViewInstance | null>, enabled = true): boolean {
  const onShow = useOnShow(enabled, true);
  const covered = useModalCovered(enabled);
  const front = useAppActive(enabled && onShow && !covered);
  const intersecting = useIntersects(ref, front);
  return front && intersecting;
}
