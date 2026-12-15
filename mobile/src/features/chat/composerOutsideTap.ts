import type { GestureResponderEvent } from "react-native";

type Field = { isFocused(): boolean; blur(): void };
type Touch = Pick<GestureResponderEvent["nativeEvent"], "pageX" | "pageY" | "timestamp"> & { touches: readonly unknown[] };

// Observe taps without becoming the responder. The composer cancels in capture,
// before its buttons or suggestions can handle the same touch.
export function composerOutsideTap(input: { readonly current: Field | null }) {
  let start: { x: number; y: number; at: number; field: Field } | null = null;
  const cancel = () => { start = null; };
  const moved = (e: Touch) => start && Math.abs(e.pageX - start.x) + Math.abs(e.pageY - start.y) >= 12;
  return {
    cancel,
    chat: {
      onTouchStartCapture({ nativeEvent: e }: { nativeEvent: Touch }) {
        const field = input.current;
        start = e.touches.length === 1 && field?.isFocused()
          ? { x: e.pageX, y: e.pageY, at: e.timestamp, field } : null;
      },
      onTouchMoveCapture({ nativeEvent: e }: { nativeEvent: Touch }) {
        if (moved(e)) cancel();
      },
      onTouchCancelCapture: cancel,
      onTouchEndCapture({ nativeEvent: e }: { nativeEvent: Touch }) {
        const tap = start;
        const dismiss = tap && !moved(e) && e.timestamp - tap.at < 400;
        cancel();
        if (dismiss && tap.field === input.current && tap.field.isFocused()) tap.field.blur();
      },
    },
  };
}
