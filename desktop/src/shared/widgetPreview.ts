import type { HomeWidget, WidgetDraft, WidgetOptions } from "./homeWidgets";
import { artPalette, artReserve, artSvg, sceneForSize, type WidgetArt } from "./widgetArt.ts";
import { placedArtwork, widgetBoxes } from "./generated/widget-geometry.mjs";
import { drawingFace, readDrawing } from "./generated/widget-drawing.mjs";

export const widgetCapability = "home-widgets-v1";
export const widgetIconCapability = "widget-icons-v1";
export const widgetLayoutCapability = "widget-layouts-v1";
export const widgetNameLimit = 60;
export const widgetSizes = [
  { value: "small", label: "Small", width: 170, height: 170, lines: 3 },
  { value: "medium", label: "Medium", width: 360, height: 170, lines: 4 },
  { value: "large", label: "Large", width: 360, height: 360, lines: 9 },
  { value: "extraLarge", label: "Extra large", width: 740, height: 360, lines: 16 },
  { value: "tall", label: "Tall", width: 360, height: 740, lines: 16 },
] as const;
export const phoneSizes = widgetSizes.slice(0, 3);
export const tabletSizes = widgetSizes.slice(3);
export const widgetStyles = {
  coast: { label: "Coast", bg: "#152a46", fg: "#ffffff", accent: "#ffda91" },
  ink: { label: "Ink", bg: "#191919", fg: "#ffffff", accent: "#d9d9d9" },
  meadow: { label: "Meadow", bg: "#e1f1cf", fg: "#193317", accent: "#325225" },
  lilac: { label: "Lilac", bg: "#eee6fd", fg: "#2f2047", accent: "#604280" },
};
export const styleChoices = Object.keys(widgetStyles) as WidgetOptions["style"][];
export const coastHills = [
  ["#91bcca", "M12 118Q59 94 85 93T166 71v103H12Z"],
  ["#5083a4", "M0 136Q76 118 106 95T166 86v88H0Z"],
  ["#325774", "M0 142Q55 113 106 112T166 100v74H0Z"],
  ["#203753", "M0 162Q40 131 98 127T166 114v60H0Z"],
  ["#12263e", "M22 174Q53 149 111 146T166 129v45Z"],
] as const;
export const widgetCadences = [
  [0, "Off"], [30, "Every 30 minutes"], [60, "Hourly"], [180, "Every 3 hours"], [360, "Every 6 hours"], [1440, "Daily"],
] as const;
export const refreshNotice = "Each refresh runs this bot on your computer with its existing permissions. It uses your model allowance and may cost money.";
export const notesNotice = "Anyone who can see your Home Screen can read these notes.";
export const removalNotice = "This removes the saved widget and stops scheduled refreshes. Remove any copies from your Home Screen separately.";

// The host owns the contents and refresh instruction. Never send them back with the edits.
export function widgetOptions(widget: WidgetDraft): WidgetOptions {
  const { title, style, size, showNotes, showJoin, revision, everyMinutes } = widget;
  return { title, style, size: widget.tabletSize ?? size, showNotes, showJoin, revision, everyMinutes: revision > 0 && widget.source && widget.refresh ? everyMinutes : 0 };
}

// Check each received drawing once. Snapshots and renders pass the same object many times.
const checked = new WeakMap<object, ReturnType<typeof readDrawing>>();
/** The widget's drawing when this app can paint it, else undefined: draw `kind` and `items`. */
export function widgetDrawing(widget: Pick<HomeWidget, "drawing">) {
  const raw = widget.drawing as unknown;
  if (!raw || typeof raw !== "object") return undefined;
  if (!checked.has(raw)) checked.set(raw, readDrawing(raw));
  return checked.get(raw);
}

/** Out of date: the host said so, or a scheduled refresh is two periods late. */
export function widgetStale(widget: HomeWidget, now = Date.now()) {
  const { updatedAt, everyMinutes, revision } = widget;
  return !!widget.stale || (revision > 0 && (updatedAt <= 0 || (everyMinutes > 0 && now >= updatedAt + 120_000 * everyMinutes)));
}

/**
 * The drawn face for a family and the canvas it fills, in points: the family's design box. An iPad
 * size without its own face centers the large one. Undefined when the legacy fields should show,
 * including while stale, so the drawing never presents old values as current.
 */
export function widgetCanvas(widget: HomeWidget, family: WidgetOptions["size"], now = Date.now()) {
  const drawing = widgetDrawing(widget);
  const face = drawingFace(drawing, family);
  if (!face || widgetStale(widget, now)) return undefined;
  const [width, height] = widgetBoxes[family] ?? widgetBoxes.medium;
  return { face, width, height };
}

export function widgetSettings(widget: WidgetDraft, options: WidgetOptions) {
  const connected = !!widget.source && !!widget.refresh;
  // A drawn layout brings its own colors, glyphs and text. Style, icon, notes and Join only
  // change the legacy drawing, so they are not offered.
  const drawn = !!widgetDrawing(widget);
  const cadence = widgetCadences.find(([minutes]) => minutes === options.everyMinutes)?.[1];
  return {
    connected,
    cadence,
    nameError: !options.title.trim() ? "Enter a name." : options.title.length > widgetNameLimit ? `Use up to ${widgetNameLimit} characters.` : undefined,
    needsConsent: options.everyMinutes !== 0 && (!widget.revision || widget.everyMinutes !== options.everyMinutes),
    drawn,
    notes: !drawn && widget.kind !== "score" && widget.kind !== "forecast" && (widget.items.some(item => !!item.detail) || connected),
    join: !drawn && widget.kind === "agenda" && (connected || widget.items.some(item => !!item.url)),
  };
}

function stamp(ms: number, now: number) {
  const date = new Date(ms);
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return date.toDateString() === new Date(now).toDateString() ? time : `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${time}`;
}

const weatherWords = { sun: "Sunny", "partly-cloudy": "Partly cloudy", cloud: "Cloudy", rain: "Rain", storm: "Storm", snow: "Snow", fog: "Fog", wind: "Windy" };

export function widgetPalette(widget: HomeWidget, options: WidgetOptions, dark = false) {
  const stock = widget.adaptive && options.style === "ink"
    ? dark ? { bg: "#16181c", fg: "#f5f7fa", accent: "#65dbca" } : { bg: "#ffffff", fg: "#17191d", accent: "#006c67" }
    : widgetStyles[options.style];
  return artPalette(sceneForSize(widget.art, options.size), stock);
}

// Select the scene and its reserve together, before placing a glyph. Never mutate editable layers.
export function widgetArtwork(widget: HomeWidget, options: WidgetOptions = widget): WidgetArt | undefined {
  const { icon, iconPaths, art } = widget;
  if (!icon || !iconPaths?.length) return sceneForSize(art, options.size);
  // A snapshot can outlive an appearance change. Its offline icon must contrast on both surfaces.
  const accent = widget.adaptive && options.style === "ink" ? "#008680" : widgetStyles[options.style].accent;
  return placedArtwork(art, icon, iconPaths, options.size, accent);
}

/** Plot signed samples in the available space. Keep the dot inside the plot, even on a flat run. */
export function chartPoints(values: number[], width: number, height: number, padding = 5) {
  const low = Math.min(...values), high = Math.max(...values);
  const dx = Math.min(width / 2, padding), dy = Math.min(height / 2, padding);
  return values.map((value, i) => ({
    x: values.length === 1 ? width / 2 : dx + (width - 2 * dx) * i / (values.length - 1),
    y: high === low ? height / 2 : dy + (height - 2 * dy) * (high - value) / (high - low),
  }));
}

function progressData({ kind, items, goal, shape }: HomeWidget) {
  const value = items[0]?.value;
  if (kind !== "progress" || goal == null || !(goal > 0) || value == null || !Number.isFinite(value)) return;
  const share = Math.max(0, Math.min(1, value / goal));
  const reached = value >= goal;
  const count = Math.min(40, Math.ceil(goal));
  const done = reached ? count : Math.min(count - 1, Math.floor((value * count) / goal));
  return { goal: goal.toLocaleString(), share, shape: shape ?? "ring", reached, count, done,
    percent: `${reached ? 100 : Math.min(99, Math.round(share * 100))}%`, remaining: Math.max(0, goal - value).toLocaleString() };
}

export function widgetSample(widget: WidgetDraft, options: WidgetOptions, now = Date.now(), dark = false) {
  const size = widgetSizes.find(s => s.value === options.size) ?? widgetSizes[1];
  const { kind, items, updatedAt } = widget;
  const art = widgetArtwork(widget, options);
  // Custom art brings its own colors; the style stays what an older app draws instead.
  const palette = widgetPalette(widget, options, dark);
  const small = size.value === "small";
  const extraLarge = size.value === "extraLarge", tall = size.value === "tall";
  const large = size.value === "large" || extraLarge || tall;
  const stale = widgetStale(widget, now);
  const agenda = kind === "agenda";
  const forecast = kind === "forecast";
  const numeric = kind === "metric" || kind === "progress";
  const list = kind === "list" || kind === "groceries";
  let visible = items;
  if (agenda) {
    visible = items.filter(({ at, until }) => !stale && at != null && (until ?? at) >= at && (until ?? at) > now)
      .sort((a, b) => a.at! - b.at!);
  } else if (kind === "groceries") {
    visible = [...items].sort((a, b) => (a.aisle ?? "").localeCompare(b.aisle ?? "", undefined, { numeric: true }));
  }
  const limit = list ? size.lines : kind === "score" ? 2 : small ? 1 :
    agenda ? (tall ? 11 : extraLarge ? 8 : large ? 5 : 3) : forecast ? (tall ? 10 : extraLarge ? 8 : large ? 6 : 4) : 1;
  const rows = visible.slice(0, limit).map((item, i) => ({
    label: item.label,
    value: (item.value ?? (forecast ? item.high : undefined))?.toLocaleString(),
    high: item.high?.toLocaleString(), low: item.low?.toLocaleString(), condition: item.condition,
    weather: item.condition && weatherWords[item.condition],
    time: agenda && item.at != null ? stamp(item.at, now) : undefined,
    duration: agenda && item.at != null && item.until != null && item.until > item.at ? `${Math.ceil((item.until - item.at) / 60000)} min` : undefined,
    when: agenda && item.at != null ? stamp(item.at, now) + (!small && item.until != null && item.until > item.at ? ` to ${stamp(item.until, item.at)}` : "") : undefined,
    aisle: kind === "groceries" && item.aisle !== visible[i - 1]?.aisle ? item.aisle : undefined,
    detail: options.showNotes && (numeric || (!small && (list || (agenda && !i)))) ? item.detail : undefined,
  }));
  const trend = numeric && !small ? items.slice(1).flatMap(item => item.value == null ? [] : [item.value]).slice(large ? -39 : -14) : [];
  return {
    size, palette, rows, list, small, large, tall, extraLarge, trend, total: visible.length, unit: widget.unit ?? "", progress: progressData(widget),
    coast: !art && agenda && options.style === "coast" && !small,
    art: art ? { svg: artSvg(art, size.width, size.height, items[0]?.value), reserve: artReserve(art, size.width, size.height) } : undefined,
    empty: agenda ? (stale ? "Open Botkins to refresh" : "No upcoming events") : numeric || forecast ? "No data yet" : "No items",
    join: agenda && !small && options.showJoin && /^https:\/\/[^\s/@?#]+(?:[/?#]|$)/i.test(visible[0]?.url ?? ""),
    updated: kind === "score" ? "" : [stale && "Out of date", updatedAt > 0 && `Updated ${stamp(updatedAt, now)}`, !small && widget.source].filter(Boolean).join(" · "),
  };
}
