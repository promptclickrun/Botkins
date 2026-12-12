// Measured scroll bounds for sortable lists, including rows inset from the screen edges.
import { useState } from "react";
import type { LayoutChangeEvent } from "react-native";
import type Animated from "react-native-reanimated";
import { useAnimatedRef, useAnimatedScrollHandler, useSharedValue } from "react-native-reanimated";
import type { BoardScroll } from "@/features/home/BotBoard";

export function useSortScroll(across = false) {
  const ref = useAnimatedRef<Animated.ScrollView>();
  const offset = useSharedValue(0);
  const max = useSharedValue(0);
  const edges = useSharedValue({ top: 0, bottom: 0 });
  const viewport = useSharedValue(0);
  const content = useSharedValue(0);
  const [dragging, setDragging] = useState(false);
  const scroll: BoardScroll = { ref, offset, max, edges };
  const onScroll = useAnimatedScrollHandler({
    onScroll: (event) => {
      offset.value = across ? event.contentOffset.x : event.contentOffset.y;
    },
  });
  const onLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    viewport.value = across ? width : height;
    max.value = Math.max(0, content.value - viewport.value);
    ref.current?.getNativeScrollRef()?.measureInWindow((x, y, w, h) => {
      edges.value = across ? { top: x, bottom: x + w } : { top: y, bottom: y + h };
    });
  };
  const onContentSizeChange = (width: number, height: number) => {
    content.value = across ? width : height;
    max.value = Math.max(0, content.value - viewport.value);
  };
  return { scroll, onDragging: setDragging, scrollProps: {
    ref, onLayout, onScroll, onContentSizeChange, scrollEnabled: !dragging, scrollEventThrottle: 16,
    contentInsetAdjustmentBehavior: "never" as const,
  } };
}
