// Custom widget artwork as the chat previews draw it. The host checks and normalizes it
// (desktop/desktop/widget-art.mjs): colors are #rrggbb or #rrggbbaa and every path uses only
// absolute M, L, C, Q and Z. The phone draws the same scene natively (targets/widgets/WidgetArt.swift,
// modules/botkins-widgets WidgetArt.kt) with the same math as artLayout below.

export type ArtPaint = string | { colors: string[]; angle: number };
type Common = { fill?: ArtPaint; stroke?: ArtPaint; width?: number; opacity?: number; blur?: number };
export type ArtLayer = Common & (
  | { type: "rect"; x: number; y: number; w: number; h: number; r?: number }
  | { type: "circle"; cx: number; cy: number; r: number }
  | { type: "path"; d: string }
  | { type: "text"; text: string; x: number; y: number; size: number; weight?: "regular" | "bold" }
  | { type: "ring"; cx: number; cy: number; r: number; value?: number; max: number; bind?: "first"; track?: string }
);
export type WidgetArt = {
  palette?: { bg: string; fg: string; accent: string };
  background?: ArtPaint;
  box: [number, number];
  fit: "cover" | "contain";
  anchor: "center" | "left" | "right" | "top" | "bottom";
  reserve?: { side: "left" | "right" | "top" | "bottom"; fraction: number };
  layers: ArtLayer[];
};

/** Where the layer box lands in a widget of width w and height h: scale, then offset. */
export function artLayout(art: WidgetArt, w: number, h: number) {
  const [bw, bh] = art.box;
  const scale = art.fit === "contain" ? Math.min(w / bw, h / bh) : Math.max(w / bw, h / bh);
  const sw = bw * scale, sh = bh * scale;
  const x = art.anchor === "left" ? 0 : art.anchor === "right" ? w - sw : (w - sw) / 2;
  const y = art.anchor === "top" ? 0 : art.anchor === "bottom" ? h - sh : (h - sh) / 2;
  return { scale, x, y };
}

/** A gradient's ends in the shape's bounding box (0 to 1): 0° runs left to right, 90° top to bottom. */
export function gradientEnds(angle: number) {
  const r = (angle * Math.PI) / 180, c = Math.cos(r) / 2, s = Math.sin(r) / 2;
  return { x1: 0.5 - c, y1: 0.5 - s, x2: 0.5 + c, y2: 0.5 + s };
}

/** A ring's share, 0 to 1. A bound ring follows the widget's first item, so a refresh moves it. */
export function ringShare(layer: Extract<ArtLayer, { type: "ring" }>, first?: number) {
  const value = layer.bind === "first" ? first : layer.value;
  if (value == null || !Number.isFinite(value) || !(layer.max > 0)) return 0;
  return Math.min(1, Math.max(0, value / layer.max));
}

/** The ring's arc from 12 o'clock, clockwise, as SVG path data. Empty when the share is 0. */
export function ringArc(cx: number, cy: number, r: number, share: number) {
  if (share <= 0) return "";
  if (share >= 1) return `M ${cx} ${cy - r} A ${r} ${r} 0 1 1 ${cx - 0.01} ${cy - r}`;
  const a = share * 2 * Math.PI - Math.PI / 2;
  return `M ${cx} ${cy - r} A ${r} ${r} 0 ${share > 0.5 ? 1 : 0} 1 ${cx + r * Math.cos(a)} ${cy + r * Math.sin(a)}`;
}

/** The text colors with art: its own palette, else the stock style's. */
export function artPalette(art: WidgetArt | undefined, stock: { bg: string; fg: string; accent: string }) {
  return art?.palette ?? stock;
}

/** Padding that keeps text off the reserved side, in points, for a widget of width w and height h. */
export function artReserve(art: WidgetArt | undefined, w: number, h: number) {
  const pad = { left: 0, right: 0, top: 0, bottom: 0 };
  if (art?.reserve) pad[art.reserve.side] = Math.round(art.reserve.fraction * (art.reserve.side === "left" || art.reserve.side === "right" ? w : h));
  return pad;
}

// artSvg re-checks every value it writes, so even unchecked art can't inject markup into the document.
const esc = (s: string) => s.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]|[\ufffe\uffff]/g, "")
  .replace(/[&<>"']/g, (c: string) => `&#${c.charCodeAt(0)};`);
const COLOR = /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/i;
const D = /^[MLCQZ0-9 .eE+-]*$/;
const num = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? +n.toFixed(4) : 0);
const hex = (c: unknown) => (typeof c === "string" && COLOR.test(c) ? c : "#000000");
// A #rrggbbaa color as SVG attributes, so every renderer reads it the same way.
function solid(raw: string, prefix: string) {
  const color = hex(raw);
  const alpha = prefix === "stop-color" ? "stop-opacity" : `${prefix}-opacity`;
  return color.length === 9 ? `${prefix}="${color.slice(0, 7)}" ${alpha}="${(parseInt(color.slice(7), 16) / 255).toFixed(3)}"` : `${prefix}="${color}"`;
}

/**
 * The scene as one self-contained SVG document of width w and height h. It holds only shapes the
 * host checked: no script, no links and no images. `first` is the widget's first item value, for bound rings.
 */
export function artSvg(art: WidgetArt, w: number, h: number, first?: number) {
  const { scale, x, y } = artLayout(art, w, h);
  const defs: string[] = [];
  let n = 0;
  const paint = (value: ArtPaint | undefined, prefix: "fill" | "stroke") => {
    if (value == null) return `${prefix}="none"`;
    if (typeof value === "string") return solid(value, prefix);
    const id = `g${n++}`;
    const { x1, y1, x2, y2 } = gradientEnds(num(value.angle));
    const stops = value.colors.map((c, i) => `<stop offset="${i / (value.colors.length - 1)}" ${solid(c, "stop-color")}/>`).join("");
    defs.push(`<linearGradient id="${id}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}">${stops}</linearGradient>`);
    return `${prefix}="url(#${id})"`;
  };
  const extra = (l: ArtLayer) => {
    let out = "";
    if (l.opacity != null) out += ` opacity="${num(l.opacity)}"`;
    if (l.blur) {
      const id = `b${n++}`;
      defs.push(`<filter id="${id}" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="${num(l.blur)}"/></filter>`);
      out += ` filter="url(#${id})"`;
    }
    return out;
  };
  const stroke = (l: ArtLayer) => l.stroke != null ? ` ${paint(l.stroke, "stroke")} stroke-width="${num(l.width ?? 1)}" stroke-linecap="round" stroke-linejoin="round"` : "";
  const shapes = art.layers.map(l => {
    switch (l.type) {
      case "rect": return `<rect x="${num(l.x)}" y="${num(l.y)}" width="${num(l.w)}" height="${num(l.h)}" rx="${num(l.r ?? 0)}" ${paint(l.fill, "fill")}${stroke(l)}${extra(l)}/>`;
      case "circle": return `<circle cx="${num(l.cx)}" cy="${num(l.cy)}" r="${num(l.r)}" ${paint(l.fill, "fill")}${stroke(l)}${extra(l)}/>`;
      case "path": return D.test(l.d) ? `<path d="${l.d}" ${paint(l.fill, "fill")}${stroke(l)}${extra(l)}/>` : "";
      case "text": return `<text x="${num(l.x)}" y="${num(l.y)}" font-size="${num(l.size)}" font-weight="${l.weight === "bold" ? 700 : 400}" text-anchor="middle" dominant-baseline="central" font-family="-apple-system, system-ui, sans-serif" ${solid(typeof l.fill === "string" ? l.fill : art.palette?.fg ?? "#ffffff", "fill")}${extra(l)}>${esc(l.text)}</text>`;
      case "ring": {
        const [cx, cy, r] = [num(l.cx), num(l.cy), num(l.r)];
        const arc = ringArc(cx, cy, r, ringShare(l, first));
        const width = num(l.width ?? 1);
        return `<g${extra(l)}>${l.track ? `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" ${solid(l.track, "stroke")} stroke-width="${width}"/>` : ""}` +
          (arc ? `<path d="${arc}" fill="none" ${paint(l.stroke ?? l.fill, "stroke")} stroke-width="${width}" stroke-linecap="round"/>` : "") + "</g>";
      }
    }
  }).join("");
  const background = art.background ?? art.palette?.bg;
  const bg = background == null ? "" : `<rect width="${num(w)}" height="${num(h)}" ${paint(background, "fill")}/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${num(w)}" height="${num(h)}" viewBox="0 0 ${num(w)} ${num(h)}">` +
    `<defs>${defs.join("")}</defs>${bg}<g transform="translate(${num(x)} ${num(y)}) scale(${num(scale)})">${shapes}</g></svg>`;
}
