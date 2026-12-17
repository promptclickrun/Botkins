// The screen's shape for the app's layout (see shape.ts): the side rail, the room for the tab bar,
// whether there is room for two panes, and the fold on a partly open iPhone Duo.
import { useMemo } from "react";
import { I18nManager, Platform, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { create } from "zustand";
import { Fold } from "../../modules/botkins-fold";
import { usePageRoot } from "./pageRoot";
import { IPAD_TAB_HEIGHT, iPadTabBottom, isTablet, type NativeFoldState, shapeOf } from "./shape";

/**
 * The room a bottom tab bar takes over the bottom inset, which callers add themselves. Android's is
 * Material 3's navigation bar (80dp); with edge-to-edge it pads itself by the same inset.
 */
export const TAB_BAR_ROOM = Platform.select({ ios: 64, default: 80 });

// Named like a hook so the React Compiler treats it as one (see AGENTS.md).
const useFoldState = create<{ native: NativeFoldState | null }>(() => ({ native: null }));
let following = false;
function follow() {
  if (following || !Fold) return;
  following = true;
  try {
    if (!Fold.available()) return;
  } catch {
    return;
  }
  Fold.addListener("changed", (native) => useFoldState.setState({ native }));
  void Fold.state().then((native) => useFoldState.setState({ native }), () => {});
}

follow();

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
    const shape = shapeOf({ width, height, insets, tabBar, native, rtl: I18nManager.isRTL, ios: Platform.OS === "ios" && !tablet });
    const phoneDock = !tablet && !shape.rail && !(Platform.OS === "ios" && shape.wide);
    return page ? { ...shape, phoneDock, rail: null, left: 0, right: 0, tabRoom: 0 } : { ...shape, phoneDock };
  }, [width, height, insets, native, page, tablet]);
}
