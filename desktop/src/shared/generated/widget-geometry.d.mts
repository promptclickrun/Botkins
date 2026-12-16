import type { HomeWidget, WidgetIcon } from "../homeWidgets.ts";
import type { WidgetArt } from "../widgetArt.ts";

export function artLayout(art: WidgetArt, w: number, h: number): { x: number; y: number; scale: number };
export function placedArtwork(art: WidgetArt | undefined, icon: WidgetIcon, paths: NonNullable<HomeWidget["iconPaths"]>,
  family: HomeWidget["size"], accent: string): WidgetArt;
