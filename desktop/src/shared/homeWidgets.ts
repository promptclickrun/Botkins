import type { WidgetArt } from "./widgetArt.ts";

export type WidgetItem = {
  label: string;
  detail?: string;
  value?: number;
  at?: number;
  until?: number;
  url?: string;
  aisle?: string;
};

export type WidgetIcon = {
  name: string;
  weight: "thin" | "light" | "regular" | "bold" | "fill" | "duotone";
  position: "left" | "right" | "ring";
  color?: string;
  size?: number;
};

export type WidgetOptions = {
  icon?: WidgetIcon | null;
  title: string;
  size: "small" | "medium" | "large";
  style: "coast" | "ink" | "meadow" | "lilac";
  showNotes: boolean;
  showJoin: boolean;
  everyMinutes: 0 | 30 | 60 | 180 | 360 | 1440;
  revision: number;
};

export type WidgetSave = WidgetOptions | { remove: true; revision: number };
export type WidgetReceipt = { id: string; title: string };
export type HomeWidget = WidgetOptions & {
  id: string;
  chatId: string;
  updatedAt: number;
  kind: "agenda" | "metric" | "score" | "list" | "groceries";
  items: WidgetItem[];
  source?: string;
  stale?: boolean;
  /** Custom artwork (widget-art.mjs). An app without it draws `style`. */
  art?: WidgetArt;
  /** Host-normalized glyph. Only `icon`, never paths, is sent back on save. */
  iconPaths?: { d: string; opacity?: number }[];
};

export type WidgetDraft = HomeWidget & { refresh?: string; readTool?: string };
