import { createContext, useContext } from "react";
import type { Insets } from "./shape";

/** A pinned Space shortcut needs the floating dock even when the system has a rail. */
export const CustomDock = createContext(false);

/** Only the native tab navigator shares the Duo rail with the chat. */
export const NativeTabCount = createContext(0);

/** Modal portals do not inherit stack padding. Carry the window measurements and fold exclusions across that boundary. */
export const WindowRegion = createContext<{ marginRight?: number; marginBottom?: number; viewport?: { width: number; height: number; insets: Insets } }>({});
/** The side rail's width on each logical side (railEdges in edgeSwipe.ts), from EdgeSwipeHost: a swipe inside a page keeps clear of the edge zones past it. */
export const EdgeRail = createContext<{ leading: number; trailing: number }>({ leading: 0, trailing: 0 });
export function usePageInsets(insets: Insets): Insets {
  const { marginRight = 0, marginBottom = 0, viewport } = useContext(WindowRegion);
  insets = viewport?.insets ?? insets;
  return { ...insets, right: (insets.right ?? 0) + marginRight, bottom: Math.max(insets.bottom, marginBottom) };
}
