import type { WidgetArt } from "./widgetArt.ts";

export type WidgetItem = {
  label: string;
  low?: number;
  high?: number;
  condition?: "sun" | "partly-cloudy" | "cloud" | "rain" | "storm" | "snow" | "fog" | "wind";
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

/** A color for every appearance: '#rrggbb', or one per mode ("tinted" is the iOS accented look). */
export type DrawingColor = string | { light: string; dark: string; tinted: string };
/** 2 to 4 colors, 0° left to right, 90° top to bottom. */
export type DrawingPaint = DrawingColor | { colors: DrawingColor[]; angle: number };
type DrawingBox = { x: number; y: number; w: number; h: number; rotation?: number; opacity?: number; accent?: boolean; fill?: DrawingPaint };
/** One painted primitive in the face's design box (widget-drawing.mjs). Coordinates are absolute, top-left. */
export type DrawingLayer = DrawingBox & (
  | { type: "rect"; radius?: number }
  | { type: "circle" }
  | { type: "path"; d: string; stroke?: DrawingColor; strokeWidth?: number; symbol?: string }
  | { type: "text"; text: string; fontSize: number; weight: 400 | 500 | 600 | 700 | 800 | 900;
      design: "default" | "rounded" | "serif" | "monospaced"; monospacedDigits?: boolean; align: "leading" | "center" | "trailing"; fill: DrawingColor }
  | { type: "image"; src: string; label: string }
  | { type: "action"; target: "chat" | "usage"; label: string }
);
export type DrawingFace = { width: number; height: number; background: DrawingPaint; layers: DrawingLayer[] };
/** The host's resolved drawing of a checked layout. A client that can't read it shows `items`. */
export type WidgetDrawing = {
  version: 1;
  faces: { small: DrawingFace; medium: DrawingFace; large: DrawingFace; extraLarge?: DrawingFace; tall?: DrawingFace };
};

export type WidgetOptions = {
  icon?: WidgetIcon | null;
  title: string;
  size: "small" | "medium" | "large" | "extraLarge" | "tall";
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
  kind: "agenda" | "metric" | "score" | "list" | "groceries" | "forecast" | "progress";
  adaptive?: boolean;
  tabletSize?: "extraLarge" | "tall";
  unit?: string;
  goal?: number;
  shape?: "bar" | "ring" | "marks";
  items: WidgetItem[];
  source?: string;
  stale?: boolean;
  /** Custom artwork (widget-art.mjs). An app without it draws `style`. */
  art?: WidgetArt;
  /** Host-normalized glyph. Only `icon`, never paths, is sent back on save. */
  iconPaths?: { d: string; opacity?: number }[];
  /** A checked layout as drawn (#1120). `kind` and `items` stay its readable fallback. */
  drawing?: WidgetDrawing;
};

export type WidgetDraft = HomeWidget & { refresh?: string; readTool?: string };
