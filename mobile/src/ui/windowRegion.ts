import { createContext, useContext } from "react";
import type { Insets } from "./shape";

/** Modal portals do not inherit stack padding. Carry only fold exclusions across that boundary. */
export const WindowRegion = createContext<{ marginRight?: number; marginBottom?: number }>({});
export function usePageInsets(insets: Insets): Insets {
  const { marginRight = 0, marginBottom = 0 } = useContext(WindowRegion);
  return { ...insets, right: (insets.right ?? 0) + marginRight, bottom: Math.max(insets.bottom, marginBottom) };
}
