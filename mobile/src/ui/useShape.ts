// The screen's shape for the app's layout (see shape.ts): the side rail, the room for the tab bar,
// whether there is room for two panes, and the fold on a partly open iPhone Duo.
import { useContext, useMemo } from "react";
import { I18nManager, Platform, useWindowDimensions } from "react-native";
import { useSafeAreaFrame, useSafeAreaInsets } from "react-native-safe-area-context";
import { create } from "zustand";
import { Fold } from "../../modules/botkins-fold";
import { foldPages, pageMargins, safeRect } from "./duoLayout";
import { usePageRoot } from "./pageRoot";
import { CustomDock } from "./windowRegion";
import { hasWideRoom, IPAD_TAB_HEIGHT, iPadTabBottom, isTablet, type NativeFoldState, phoneDockMetrics, shapeOf, workRailReady } from "./shape";

/** Room above the safe area for native bars. The floating phone dock uses its own geometry. */
export const TAB_BAR_ROOM = Platform.select({ ios: 64, default: 80 });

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
  const page = usePageRoot();
  const customDock = useContext(CustomDock);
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
    const tabBar = tablet ? Math.max(0, IPAD_TAB_HEIGHT + iPadTabBottom(regular.bottom) - regular.bottom) : TAB_BAR_ROOM;
    const ios = Platform.OS === "ios" && !tablet;
    // Detect the rail from the ordinary insets. An enlarged corner is never a second rail.
    const base = shapeOf({ width, height, insets: regular, tabBar, native, rtl: I18nManager.isRTL, ios });
    const duo = ios && (foldingPhone || !!base.rail || !!base.fold || native?.hinge != null);
    let insets = regular;
    if (duo) {
      const r = safeRect({ width, height, insets: corners, shape: base });
      insets = { left: r.x, right: Math.max(0, width - r.x - r.width), top: r.y, bottom: Math.max(0, height - r.y - r.height) };
    }
    const viewport = { width, height, insets };
    const box = { ...viewport, shape: base };
    const shape = { ...base, ...(foldPages(box) ? {} : { pose: "flat" as const, fold: null }),
      left: insets.left, right: insets.right, top: insets.top, viewport,
      wide: hasWideRoom(width - insets.left - insets.right, height),
      hasWorkRail: workRailReady(base.rail, regular, width, height, native), duo, margins: pageMargins(box) };
    const region = duo ? { ...shape.margins, viewport } : shape.margins;
    // A transient missing rail must not swap the whole tab navigator out from under Threads.
    const phoneDock = customDock || (!tablet && !duo && !shape.rail && !(Platform.OS === "ios" && shape.wide));
    if (page) return { ...shape, region, phoneDock, tabRoom: 0 };
    return { ...shape, region, phoneDock, tabRoom: phoneDock ? phoneDockMetrics(width - (shape.margins.marginRight ?? 0), insets).tabRoom : shape.tabRoom };
  }, [width, height, regular, corners, native, page, tablet, customDock]);
}
