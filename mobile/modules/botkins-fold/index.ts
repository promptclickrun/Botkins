// iPhone Duo layout in window points. Only active divisions and camera occlusions affect layout.
// The native half is ios/BotkinsFoldModule.swift; a build without it, Android, or an iPhone before
// iOS 27.1 has `Fold === null` (or reports no hinge), and the layout falls back to the safe area.
import { type EventSubscription, requireOptionalNativeModule } from "expo-modules-core";

export type FoldRect = { x: number; y: number; width: number; height: number };
export type FoldRegion = {
  kind: "division" | "occlusion";
  active: boolean;
  /** UIKit includes these margins in frame. Never expand the rectangle twice. */
  frame: FoldRect;
  margins: { top: number; left: number; bottom: number; right: number };
};
export type NativeFold = {
  /** Legacy field. Current builds report "partial" while a division is active, otherwise null. */
  hinge: "unknown" | "closed" | "partial" | "open" | null;
  /** Only older builds include a hinge angle. */
  angle?: number;
  /** Which edge holds the vertical bar (the side rail), when there is one. */
  edge: "leading" | "trailing" | null;
  /** The band the fold takes on the inner display, in window points. */
  fold: FoldRect | null;
  /** Absent on builds that report only the legacy fold. */
  window?: Pick<FoldRect, "width" | "height">;
  regions?: FoldRegion[];
};

type Native = {
  hasWorkBar?(): boolean;
  hasWorkMenus?(): boolean;
  available(): boolean;
  state(): Promise<NativeFold>;
  addListener(name: "changed", listener: (state: NativeFold) => void): EventSubscription;
};

export const Fold = requireOptionalNativeModule<Native>("BotkinsFold");
