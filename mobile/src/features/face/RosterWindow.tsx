// One scrolling part of Face Home. Only the bands on screen and one screen either side are mounted, in
// the roster's order and keyed by bot, so a hundred bots cost what six do. While a screen reader is on
// every band is there, for its lists and its rotor, but only the near ones hold a drawing.
//
// During a flight (FaceFlight.tsx) the bands beside the pressed one are pushed off the page by it.
import { type ReactNode, type Ref, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, I18nManager, ScrollView, type ScrollViewInstance, type StyleProp, type ViewStyle } from "react-native";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { FaceViewport } from "@/ui";
import { EdgeFree } from "@/ui/EdgeFree";
import type { Rect } from "@/ui/shape";
import { away, useFlight, useFlightReveal } from "./FaceFlight";
import { exitOf, overlaps, windowOf } from "./flightPath";

let reading = false;
let subscription: { remove(): void } | undefined;
const listeners = new Set<() => void>();
function heard(on: boolean) {
  if (on === reading) return;
  reading = on;
  for (const listener of [...listeners]) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!subscription) {
    subscription = AccessibilityInfo.addEventListener("screenReaderChanged", heard);
    void AccessibilityInfo.isScreenReaderEnabled().then(heard, () => {});
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    subscription?.remove();
    subscription = undefined;
  };
}
export const useScreenReader = () => useSyncExternalStore(subscribe, () => reading, () => false);

/** `paint` is in the part's own points, from its physical left whatever the text's direction. */
export type RosterCell = { id: string; paint: Rect };
export type RosterWindowProps<C extends RosterCell> = {
  /** Where the part is in the window, and how tall what it holds is. It scrolls when that is more. */
  frame: Rect;
  height: number;
  /** In the roster's order. */
  cells: readonly C[];
  /** Draws one band, filling its cell. `near` is false for one that is only there to be read out. */
  render: (cell: C, near: boolean) => ReactNode;
  /** Places the frame in the page. */
  style?: StyleProp<ViewStyle>;
  /** Every scroll position, for a caller that keeps it. */
  onOffset?: (y: number) => void;
  ref?: Ref<RosterHandle>;
};
export type RosterHandle = {
  scrollTo: (y: number) => void;
  /** Asks again which bands are on screen, after they moved with no scroll. */
  check: () => void;
};

export function RosterWindow<C extends RosterCell>({ frame, height, cells, render, style, onOffset, ref }: RosterWindowProps<C>) {
  const scroll = useRef<ScrollViewInstance>(null);
  const offset = useRef(0);
  const scrolls = height > frame.height + 1;
  const reader = useScreenReader();
  const flight = useFlight();
  const [range, setRange] = useState(() => windowOf(cells, 0, frame.height));
  const look = () => setRange((old) => {
    const next = windowOf(cells, offset.current, frame.height);
    return old.first === next.first && old.last === next.last ? old : next;
  });
  // New bots, a fold or larger type: the same place in the new arrangement.
  useLayoutEffect(() => {
    offset.current = Math.max(0, Math.min(offset.current, height - frame.height));
    look();
  }, [cells, height, frame.height]);
  const to = (y: number) => {
    offset.current = Math.max(0, Math.min(y, height - frame.height));
    scroll.current?.scrollTo({ y: offset.current, animated: false });
    onOffset?.(offset.current);
    look();
  };
  const check = useRef(() => {});
  useImperativeHandle(ref, () => ({ scrollTo: to, check: () => check.current() }));
  const latest = useRef(to);
  useEffect(() => { latest.current = to; });
  useFlightReveal((id) => {
    const cell = cells.find((item) => item.id === id);
    if (!cell || !scrolls) return false;
    const { y, height: tall } = cell.paint;
    if (y >= offset.current - 1 && y + tall <= offset.current + frame.height + 1) return false;
    latest.current(y - (frame.height - tall) / 2);
    return true;
  });
  // Only the page the band grows over makes way. The other side of a fold stays as it is.
  const page = flight && overlaps(frame, flight.page) ? flight.page : null;
  return (
    <FaceViewport style={style}>
      {(handlers) => {
        check.current = handlers.onScroll;
        return (
        <EdgeFree>
        <ScrollView ref={scroll} style={{ flex: 1 }} contentContainerStyle={{ height: Math.max(height, frame.height) }}
          scrollEnabled={scrolls} bounces={scrolls} showsVerticalScrollIndicator={false} contentInsetAdjustmentBehavior="never"
          {...handlers}
          onScroll={(event) => {
            offset.current = event.nativeEvent.contentOffset.y;
            handlers.onScroll();
            onOffset?.(offset.current);
            look();
          }}>
          {cells.map((cell, i) => {
            const near = i >= range.first && i <= range.last;
            if (!near && !reader) return null;
            const { paint } = cell;
            const exit = flight && page && near && cell.id !== flight.bot.id
              ? exitOf({ ...paint, x: paint.x + frame.x, y: paint.y + frame.y - offset.current }, flight.band, page) : null;
            return <Cell key={cell.id} paint={paint} width={frame.width} x={exit?.x ?? 0} y={exit?.y ?? 0}>{render(cell, near)}</Cell>;
          })}
        </ScrollView>
        </EdgeFree>
        );
      }}
    </FaceViewport>
  );
}

function Cell({ paint, width, x, y, children }: { paint: Rect; width: number; x: number; y: number; children: ReactNode }) {
  const leaving = useAnimatedStyle(() => ({ transform: [{ translateX: x * away.value }, { translateY: y * away.value }] }), [x, y]);
  // `left` is mirrored in right-to-left text, and `paint` is not.
  const left = I18nManager.isRTL ? width - paint.x - paint.width : paint.x;
  return <Animated.View style={[{ position: "absolute", left, top: paint.y, width: paint.width, height: paint.height }, leaving]}>{children}</Animated.View>;
}
