// The screen's shape for the app's layout (see shape.ts): the side rail, the room for the tab bar,
// whether there is room for two panes, and the fold on a partly open iPhone Duo.
import { useMemo } from "react";
import { I18nManager, Platform, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { create } from "zustand";
import { Fold } from "../../modules/botkins-fold";
import { foldPages, pageMargins } from "./duoLayout";
import { usePageRoot } from "./pageRoot";
import { IPAD_TAB_HEIGHT, iPadTabBottom, isTablet, type NativeFoldState, phoneDockMetrics, shapeOf } from "./shape";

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
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const native = useFoldState((state) => state.native);
  const tablet = useTablet();
  // A tab's root shown as a pushed page has no tab bar to clear (see pageRoot.tsx).
  const page = usePageRoot();
  return useMemo(() => {
    const tabBar = tablet ? Math.max(0, IPAD_TAB_HEIGHT + iPadTabBottom(insets.bottom) - insets.bottom) : TAB_BAR_ROOM;
    const ios = Platform.OS === "ios" && !tablet;
    const base = shapeOf({ width, height, insets, tabBar, native, rtl: I18nManager.isRTL, ios });
    // The inner portrait screen has no vertical bar. Don't treat iPads or ordinary notches as hinges.
    const box = { width, height, insets, shape: base };
    const shape = { ...base, ...(foldPages(box) ? {} : { pose: "flat" as const, fold: null }),
      // PageRoot clears layout insets, not the system's ability to host Touch Bar actions.
      hasWorkRail: !!base.rail, duo: ios && (foldingPhone || !!base.rail || !!base.fold || native?.hinge != null),
      margins: pageMargins(box), top: insets.top };
    // A transient missing rail must not swap the whole tab navigator out from under Threads.
    const phoneDock = !tablet && !shape.duo && !shape.rail && !(Platform.OS === "ios" && shape.wide);
    if (page) return { ...shape, phoneDock, rail: null, left: 0, right: 0, tabRoom: 0, margins: {} as typeof shape.margins };
    return { ...shape, phoneDock, tabRoom: phoneDock ? phoneDockMetrics(width, insets).tabRoom : shape.tabRoom };
  }, [width, height, insets, native, page, tablet]);
}
