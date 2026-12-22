import { type ReactNode, useMemo } from "react";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";

/**
 * For a page, `on` when it opened inside a sheet, which already stands clear of the status bar. It is
 * there either way, so a page isn't built again when that changes.
 */
export function BelowStatusBar({ on, children }: { on: boolean; children: ReactNode }) {
  const insets = useSafeAreaInsets();
  return <SafeAreaInsetsContext.Provider value={useMemo(() => (on ? { ...insets, top: 0 } : insets), [on, insets])}>{children}</SafeAreaInsetsContext.Provider>;
}
