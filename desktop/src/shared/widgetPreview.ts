import type { HomeWidget, WidgetDraft, WidgetOptions } from "./homeWidgets";
import { artLayout, artPalette, artReserve, artSvg, type ArtLayer, type WidgetArt } from "./widgetArt.ts";

export const widgetCapability = "home-widgets-v1";
export const widgetIconCapability = "widget-icons-v1";
export const widgetNameLimit = 60;
export const widgetSizes = [
  { value: "small", label: "Small", width: 170, height: 170, lines: 3 },
  { value: "medium", label: "Medium", width: 360, height: 170, lines: 4 },
  { value: "large", label: "Large", width: 360, height: 360, lines: 9 },
] as const;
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
  return { title, style, size, showNotes, showJoin, revision, everyMinutes: revision > 0 && widget.source && widget.refresh ? everyMinutes : 0 };
}

export function widgetSettings(widget: WidgetDraft, options: WidgetOptions) {
  const connected = !!widget.source && !!widget.refresh;
  const cadence = widgetCadences.find(([minutes]) => minutes === options.everyMinutes)?.[1];
  return {
    connected,
    cadence,
    nameError: !options.title.trim() ? "Enter a name." : options.title.length > widgetNameLimit ? `Use up to ${widgetNameLimit} characters.` : undefined,
    needsConsent: options.everyMinutes !== 0 && (!widget.revision || widget.everyMinutes !== options.everyMinutes),
    notes: widget.kind !== "score" && (widget.items.some(item => !!item.detail) || connected),
    join: widget.kind === "agenda" && (connected || widget.items.some(item => !!item.url)),
  };
}

function stamp(ms: number, now: number) {
  const date = new Date(ms);
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return date.toDateString() === new Date(now).toDateString() ? time : `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${time}`;
}

// The chat preview and both native snapshots use the same drawing. Leave the original art
// untouched so changing or clearing an icon never accumulates paths on top of the last one.
export function widgetArtwork(widget: HomeWidget, options: WidgetOptions = widget): WidgetArt | undefined {
  const { icon, iconPaths, art } = widget;
  if (!icon || !iconPaths?.length) return art;
  const w = options.size === "small" ? 160 : 340;
  const h = options.size === "large" ? 340 : 160;
  const side = icon.position === "left" ? "left" : "right";
  const ring = icon.position === "ring" && art?.layers.find(l => l.type === "ring");
  // A wide cover scene crops the ring into the text column on a square widget. Keep the
  // full drawing anchored to its reserved edge when fitting it to another family.
  const scene: WidgetArt = ring && art ? { ...art, fit: "contain", anchor: art.reserve?.side ?? art.anchor }
    : art ?? { box: [w, h], anchor: side, fit: "contain", layers: [] };
  const { x, y, scale } = artLayout(scene, w, h);
  const width = Math.min(icon.size ?? 64, w * 0.25);
  const inset = width / 2 + 10;
  const cx = ring ? ring.cx : ((side === "left" ? inset : w - inset) - x) / scale;
  const cy = ring ? ring.cy : (h / 2 - y) / scale;
  const size = ring ? Math.min((icon.size ?? 48) / scale, ring.r * 1.2) : width / scale;
  const fill = icon.color ?? artPalette(art, widgetStyles[options.style]).accent;
  // All commands are absolute MLQCZ. Each pair of numbers is an x/y point in a 256-unit square.
  const paths = iconPaths.map(({ d, opacity }): ArtLayer => {
    let i = 0;
    const path = d.split(" ").map(token => {
      const n = Number(token);
      if (!Number.isFinite(n)) return token;
      return Math.round(((i++ % 2 ? cy : cx) + (n - 128) * size / 256) * 100) / 100;
    }).join(" ");
    return { type: "path", d: path, fill, opacity };
  });
  const reserve: WidgetArt["reserve"] = ring ? scene.reserve ?? {
    side: x + cx * scale < w / 2 ? "left" : "right", fraction: 0.4,
  } : { side, fraction: Math.max((width + 14) / w, scene.reserve?.side === side ? scene.reserve.fraction : 0) };
  return { ...scene, reserve, layers: [...scene.layers, ...paths] };
}

export function widgetSample(widget: WidgetDraft, options: WidgetOptions, now = Date.now()) {
  const size = widgetSizes.find(s => s.value === options.size)!;
  const { kind, items, updatedAt } = widget;
  const art = widgetArtwork(widget, options);
  // Custom art brings its own colors; the style stays what an older app draws instead.
  const palette = artPalette(art, widgetStyles[options.style]);
  const small = size.value === "small";
  const stale = widget.stale || (widget.revision > 0 && (updatedAt <= 0 || (widget.everyMinutes > 0 && now >= updatedAt + 120_000 * widget.everyMinutes)));
  const agenda = kind === "agenda";
  const list = kind === "list" || kind === "groceries";
  let visible = items;
  if (agenda) {
    visible = items.filter(({ at, until }) => !stale && at != null && (until ?? at) >= at && (until ?? at) > now)
      .sort((a, b) => a.at! - b.at!);
  } else if (kind === "groceries") {
    visible = [...items].sort((a, b) => (a.aisle ?? "").localeCompare(b.aisle ?? ""));
  }
  const limit = list ? size.lines : kind === "score" ? 2 : agenda && size.value === "large" ? 3 : 1;
  const rows = visible.slice(0, limit).map((item, i) => ({
    label: item.label,
    value: item.value?.toLocaleString(),
    when: agenda && item.at != null ? stamp(item.at, now) + (!small && item.until != null && item.until > item.at ? ` to ${stamp(item.until, item.at)}` : "") : undefined,
    aisle: kind === "groceries" && item.aisle !== visible[i - 1]?.aisle ? item.aisle : undefined,
    detail: options.showNotes && (kind === "metric" || (!small && (list || (agenda && !i)))) ? item.detail : undefined,
  }));
  const trend = kind === "metric" ? items.slice(1).flatMap(item => item.value == null ? [] : [Math.abs(item.value)]).slice(small ? -7 : -14) : [];
  const peak = Math.max(0, ...trend);
  return {
    size, palette, rows, list, small,
    coast: !art && agenda && options.style === "coast" && !small,
    art: art ? { svg: artSvg(art, size.width, size.height, items[0]?.value), reserve: artReserve(art, size.width, size.height) } : undefined,
    bars: peak ? trend.map(value => value / peak) : [],
    empty: agenda ? (stale ? "Open Botkins to refresh" : "No upcoming events") : kind === "metric" ? "No data yet" : "No items",
    join: agenda && !small && options.showJoin && /^https:\/\/[^\s/@?#]+(?:[/?#]|$)/i.test(visible[0]?.url ?? ""),
    updated: kind === "score" ? "" : [stale && "Out of date", updatedAt > 0 && `Updated ${stamp(updatedAt, now)}`].filter(Boolean).join(" · "),
  };
}
