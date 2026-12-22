import type { ReactNode } from "react";
import { Platform } from "react-native";
import { ScrollViewMarker } from "react-native-screens/experimental";

const NO_EDGES = { top: "hidden", bottom: "hidden", left: "hidden", right: "hidden" } as const;

/**
 * A scroll view without the shade iOS lays over its edges, for a page that draws its own fade (the
 * chat) or has none: on Face Home it put a dark band behind the clock in dark mode.
 */
export function EdgeFree({ children }: { children: ReactNode & {} }) {
  if (Platform.OS !== "ios") return children;
  return <ScrollViewMarker style={{ flex: 1 }} scrollEdgeEffects={NO_EDGES}>{children}</ScrollViewMarker>;
}
