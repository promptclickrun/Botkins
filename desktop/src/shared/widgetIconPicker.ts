import type { WidgetDraft, WidgetIcon, WidgetOptions } from "./homeWidgets.ts";
import { widgetPalette, widgetSizes } from "./widgetPreview.ts";

export type IconSelection = { icon: WidgetIcon | null; iconPaths?: WidgetDraft["iconPaths"] };
export type IconPickerProps = {
  widget: WidgetDraft;
  options: WidgetOptions;
  cancel: () => void;
  done: (selection: IconSelection) => void;
};
export type IconCatalog = typeof import("./widgetIconCatalog.ts");
export const weights = ["thin", "light", "regular", "bold", "fill", "duotone"] as const;
export const placements = { left: "Left", right: "Right", ring: "In ring" } as const;
export function iconSizes(current?: number) {
  const sizes = [24, 36, 48, 64, 80, 96];
  if (current && !sizes.includes(current)) sizes.push(current);
  return ["Auto", ...sizes.sort((a, b) => a - b).map(String)];
}
export const clearIconNotice = "Remove this icon from the widget?";

export function iconLabel(name: string) {
  return name ? name[0].toUpperCase() + name.slice(1).replaceAll("-", " ") : "No icon";
}

export function iconPlacements(widget: WidgetDraft): WidgetIcon["position"][] {
  const art = widget.art;
  const ring = [art, ...widgetSizes.map(({ value }) => art?.[value])].some(scene => scene?.layers.some(layer => layer.type === "ring"));
  return ring ? ["ring", "left", "right"] : ["right", "left"];
}

export function initialIcon(widget: WidgetDraft): WidgetIcon {
  return widget.icon ?? { name: "", position: iconPlacements(widget)[0], weight: "duotone" };
}

export function selectIcon(catalog: IconCatalog, icon: WidgetIcon): IconSelection {
  return icon.name ? { icon, iconPaths: catalog.iconPaths(icon.name, icon.weight) } : { icon: null };
}

// Only the sheet needs the catalog. Ordinary previews use the selected paths on the card.
export function loadIconCatalog(ready: (catalog: IconCatalog) => void, failed: (message: string) => void) {
  let active = true;
  void import("./widgetIconCatalog.ts").then(catalog => { if (active) ready(catalog); }, () => {
    if (active) failed("Couldn't open the icon library. Close the picker and try again.");
  });
  return () => { active = false; };
}

export function iconSwatches(widget: WidgetDraft, options: WidgetOptions, luminance: (hex: string) => number) {
  const { bg, accent } = widgetPalette(widget, options);
  const dark = luminance(bg) < 0.18;
  return [
    { label: "Automatic", fill: accent, color: undefined },
    ...[
      ["Violet", "#6842a5", "#dcc3ff"], ["Blue", "#1f5780", "#a1d6ff"], ["Green", "#156750", "#8de6c2"],
      ["Rust", "#984122", "#ffbb97"], ["Rose", "#a6315c", "#ffb5cd"],
    ].map(([label, day, night]) => {
      const color = dark ? night : day;
      return { label, fill: color, color };
    }),
  ];
}

// Omission preserves an icon even on an older client. Null is an explicit removal.
export function editedWidgetOptions(draft: WidgetOptions, choice?: IconSelection): WidgetOptions {
  return { ...draft, title: draft.title.trim(), ...(choice && { icon: choice.icon }) };
}
