import type { HomeWidget, WidgetIcon } from "../homeWidgets.ts";
import type { WidgetArt } from "../widgetArt.ts";
export const widgetBoxes: Record<HomeWidget["size"], [number, number]>;

export function artLayout(art: WidgetArt, w: number, h: number): { x: number; y: number; scale: number };
export function sceneForSize(art: WidgetArt | undefined, family: HomeWidget["size"]): WidgetArt | undefined;
export function placedArtwork(art: WidgetArt | undefined, icon: WidgetIcon, paths: NonNullable<HomeWidget["iconPaths"]>,
  family: HomeWidget["size"], accent: string): WidgetArt;
