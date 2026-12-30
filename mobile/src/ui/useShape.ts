// The screen's shape for the app's layout (see shape.ts): the side rail,
// whether there is room for two panes, and the fold on a partly open iPhone Duo.
import { useMemo } from "react";
import { I18nManager, Platform, useWindowDimensions } from "react-native";
import { useSafeAreaFrame, useSafeAreaInsets } from "react-native-safe-area-context";
import { create } from "zustand";
import { Fold } from "../../modules/botkins-fold";
import { foldPages, pageMargins, safeRect } from "./duoLayout";
import { hasWideRoom, isTablet, type NativeFoldState, shapeOf, workRailReady } from "./shape";

// Named like a hook so the React Compiler treats it as one (see AGENTS.md).
const useFoldState = create<{ native: NativeFoldState | null }>(() => ({ native: null }));
// Hardware is known synchronously. Don't flash ordinary phone controls while the first pose loads.
function follow(): boolean {
  if (!Fold) return false;
  try {
    if (!Fold.available()) return false;
  } catch {
    return false;
  }
  let changed = false;
  Fold.addListener("changed", (native) => {
    changed = true;
    useFoldState.setState({ native });
  });
  void Fold.state().then((native) => {
    if (!changed) useFoldState.setState({ native });
  }, () => {});
  return true;
}

const foldingPhone = follow();

/** The tablet layout (isTablet in shape.ts): an iPad, an Android tablet or an opened foldable. */
export function useTablet(): boolean {
  const { width, height } = useWindowDimensions();
  return isTablet({ width, height, ios: Platform.OS === "ios", pad: Platform.OS === "ios" && Platform.isPad });
}

export function useShape() {
  const regular = useSafeAreaInsets();
  // Use the sides to clear the rounded mask, leaving the full height beside the Touch Bar.
  const corners = useSafeAreaInsets(foldingPhone ? { cornerAdaptation: "horizontal" } : undefined);
  const frame = useSafeAreaFrame();
  const window = useWindowDimensions();
  // React Native dimensions can arrive before (or after) the safe area. Its provider delivers
  // frame and insets together, including when a native tab gets a different bar from the stack.
  const { width, height } = foldingPhone && frame.width > 0 && frame.height > 0 ? frame : window;
  const native = useFoldState((state) => state.native);
  const tablet = isTablet({ width, height, ios: Platform.OS === "ios", pad: Platform.OS === "ios" && Platform.isPad });
  return useMemo(() => {
    const ios = Platform.OS === "ios" && !tablet;
    // Detect the rail from the ordinary insets. An enlarged corner is never a second rail.
    const base = shapeOf({ width, height, insets: regular, native, rtl: I18nManager.isRTL, ios });
    const duo = ios && (foldingPhone || !!base.rail || !!base.fold || native?.hinge != null);
    let insets = regular;
    if (duo) {
      const r = safeRect({ width, height, insets: corners, shape: base });
      insets = { left: r.x, right: Math.max(0, width - r.x - r.width), top: r.y, bottom: Math.max(0, height - r.y - r.height) };
    }
    const hasWorkRail = workRailReady(base.rail, regular, width, height, native);
    // A native fold sample and its matching safe area can arrive in separate frames.
    // Let a rail-owned roster wait briefly for the actual window rather than guessing a posture.
    const awaitingWorkRail = foldingPhone && !hasWorkRail &&
      (!native || !!base.stale || (!!native.edge && !!base.rail));
    const viewport = { width, height, insets };
    const box = { ...viewport, shape: base };
    const shape = { ...base, ...(foldPages(box) ? {} : { pose: "flat" as const, fold: null }),
      left: insets.left, right: insets.right, top: insets.top, viewport,
      wide: hasWideRoom(width - insets.left - insets.right, height),
      hasWorkRail, awaitingWorkRail, duo, margins: pageMargins(box) };
    const region = duo ? { ...shape.margins, viewport } : shape.margins;
    return { ...shape, region };
  }, [width, height, regular, corners, native, tablet]);
}
