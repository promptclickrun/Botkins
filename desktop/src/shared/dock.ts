// The dock's choices and their words, the same on the computer (Settings › Dock) and the phone
// (Settings › the computer's page). What a computer accepts is desktop/dock.mjs. Pure: no React, DOM
// or native APIs.

export type DockStyle = "droplet" | "composer" | "roster";
export type DockPlace = "top" | "left" | "right" | "bottom-left" | "bottom-right";
export type DockSetting = {
  enabled: boolean;
  style: DockStyle;
  place: DockPlace;
  /** How far along its edge it stands, 0 to 1. */
  along: number;
  /** Where the droplet was put by hand, as shares of the screen, or null while it follows `place`. */
  spot: { x: number; y: number } | null;
  display: string | null;
};

/** A computer that can show a dock says so with this capability: a Mac or a Windows PC running the desktop app. */
export const DOCK_CAPABILITY = "dock-v1";

export const DOCK_STYLES: readonly { value: DockStyle; label: string; help: string }[] = [
  { value: "droplet", label: "Droplet", help: "One small drop of glass you can put anywhere" },
  { value: "composer", label: "Composer", help: "Your primary bot, always ready for a message" },
  { value: "roster", label: "Roster", help: "Every bot, and what each is doing" },
];

export const DOCK_PLACES: readonly { value: DockPlace; label: string }[] = [
  { value: "top", label: "Top" },
  { value: "left", label: "Left side" },
  { value: "right", label: "Right side" },
  { value: "bottom-left", label: "Bottom left" },
  { value: "bottom-right", label: "Bottom right" },
];

/** What dragging does for a style, in one line under the places. */
export const dockDragHelp = (style: DockStyle): string =>
  style === "droplet" ? "Drag the droplet to any spot on the screen. Choosing a place here moves it back." : "Drag the dock along the top or a side, or into a bottom corner.";

/** Where it is now, for a row that opens the choices. */
export function dockWhere(dock: Pick<DockSetting, "enabled" | "style" | "place" | "spot">): string {
  if (!dock.enabled) return "Off";
  const style = DOCK_STYLES.find((one) => one.value === dock.style)?.label ?? "";
  const place = dock.style === "droplet" && dock.spot ? "Where you put it" : (DOCK_PLACES.find((one) => one.value === dock.place)?.label ?? "");
  return style + " · " + place;
}
