// Whether the chat's transcript meets the iPhone Duo's Touch Bar strip, so its scroll timeline can
// stand in that strip and leave the text the room.
import { type ComponentRef, useCallback, useEffect, useRef, useState } from "react";
import type { View } from "react-native";
import { useShape } from "@/ui/useShape";
import { type StripFrame, timelineStrip } from "./scrollTimelineModel";

export function useTimelineStrip(enabled: boolean) {
  const shape = useShape();
  const ref = useRef<ComponentRef<typeof View>>(null);
  const [frame, setFrame] = useState<StripFrame>();
  const measure = useCallback(() => ref.current?.measureInWindow((x, y, width, height) => setFrame(
    (held) => held && held.x === x && held.y === y && held.width === width && held.height === height ? held : { x, y, width, height },
  )), []);
  // A fold or a turn can move the chat without changing its size.
  useEffect(() => { measure(); }, [measure, shape]);
  return { ref, onLayout: measure, strip: enabled && frame ? timelineStrip(frame, shape) : null };
}
