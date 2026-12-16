// Custom artwork for a saved Home Screen widget (render_widget `art`). A bot describes a vector
// scene as data: a palette, a background and up to 48 layers (rect, circle, path, text, ring).
// The host checks every field and rewrites each path into five absolute commands (M L C Q Z), so
// the phone renderers (targets/widgets/WidgetArt.swift, botkins-widgets WidgetArt.kt) and the chat
// previews (src/shared/widgetArt.ts) parse one small grammar and draw the same picture. Nothing in
// it runs code or loads a URL. Older apps ignore `art` and draw the widget's stock style.
import { widgetBoxes as boxes } from "./widget-geometry.mjs";

export const ART_LIMITS = { layers: 48, segments: 600, pathSegments: 300, path: 6000, bytes: 12_288, glyph: 8, box: 2000, minBox: 64, coord: 4000, blur: 24, radius: 4000 };
const HEX = /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/i;
const SOLID = /^#[0-9a-f]{6}$/i;
const SIDES = ["left", "right", "top", "bottom"];
const ANCHORS = ["center", ...SIDES];
const LAYER_KEYS = {
  rect: ["x", "y", "w", "h", "r"],
  circle: ["cx", "cy", "r"],
  path: ["d"],
  text: ["text", "x", "y", "size", "weight"],
  ring: ["cx", "cy", "r", "value", "max", "bind", "track"],
};
const COMMON = ["type", "fill", "stroke", "width", "opacity", "blur"];

function fail(message) {
  throw new Error(`Widget art: ${message}`);
}

const round = (n) => Math.round(n * 100) / 100;

function num(value, field, min = -ART_LIMITS.coord, max = ART_LIMITS.coord) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) fail(`${field} must be a number from ${min} to ${max}.`);
  return round(value);
}

function color(value, field, solid = false) {
  if (typeof value !== "string" || !(solid ? SOLID : HEX).test(value)) fail(`${field} must be a ${solid ? "#rrggbb" : "#rrggbb or #rrggbbaa"} color.`);
  return value.toLowerCase();
}

/** A color, or a linear gradient of 2 to 4 colors across the shape's bounds (0° left to right, 90° top to bottom). */
function paint(value, field) {
  if (typeof value === "string") return color(value, field);
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => k !== "colors" && k !== "angle"))
    fail(`${field} must be a color or { colors, angle }.`);
  if (!Array.isArray(value.colors) || value.colors.length < 2 || value.colors.length > 4) fail(`${field} gradient needs 2 to 4 colors.`);
  return { colors: value.colors.map((c, i) => color(c, `${field}.colors[${i}]`)), angle: value.angle == null ? 90 : num(value.angle, `${field}.angle`, 0, 360) };
}

// Reads SVG path data (every command, relative or absolute) one token at a time, so arc flags
// written without separators ("a5 5 0 0110 10") read as the single digits SVG says they are.
function scanner(d, field) {
  let pos = 0;
  const space = () => { while (pos < d.length && /[\s,]/.test(d[pos])) pos++; };
  return {
    done() { space(); return pos >= d.length; },
    command() {
      space();
      if (/[MmLlHhVvCcSsQqTtAaZz]/.test(d[pos] ?? "")) return d[pos++];
      if (pos < d.length && !/[-+.\d]/.test(d[pos])) fail(`${field} has an unknown character.`);
      return null;
    },
    number() {
      space();
      const m = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/.exec(d.slice(pos, pos + 64));
      if (!m) fail(`${field} has a command with missing numbers.`);
      pos += m[0].length;
      const n = Number(m[0]);
      if (!Number.isFinite(n)) fail(`${field} goes out of range.`);
      return n;
    },
    flag() {
      space();
      if (d[pos] !== "0" && d[pos] !== "1") fail(`${field} arc flags must be 0 or 1.`);
      return Number(d[pos++]);
    },
  };
}

function arc(x1, y1, rx, ry, phi, large, sweep, x2, y2) {
  // SVG arc to cubic Béziers (SVG 1.1 implementation notes, F.6.5).
  if (x1 === x2 && y1 === y2) return [];
  rx = Math.min(Math.abs(rx), ART_LIMITS.radius); ry = Math.min(Math.abs(ry), ART_LIMITS.radius);
  if (!rx || !ry) return [["L", x2, y2]];
  const r = (phi * Math.PI) / 180, cos = Math.cos(r), sin = Math.sin(r);
  const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
  const px = cos * dx + sin * dy, py = -sin * dx + cos * dy;
  const lambda = (px * px) / (rx * rx) + (py * py) / (ry * ry);
  if (lambda > 1) { rx *= Math.sqrt(lambda); ry *= Math.sqrt(lambda); }
  const sign = large === sweep ? -1 : 1;
  const top = rx * rx * ry * ry - rx * rx * py * py - ry * ry * px * px;
  const co = sign * Math.sqrt(Math.max(0, top / (rx * rx * py * py + ry * ry * px * px)));
  const cxp = (co * rx * py) / ry, cyp = (-co * ry * px) / rx;
  const cx = cos * cxp - sin * cyp + (x1 + x2) / 2, cy = sin * cxp + cos * cyp + (y1 + y2) / 2;
  const angle = (ux, uy, vx, vy) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const t1 = angle(1, 0, (px - cxp) / rx, (py - cyp) / ry);
  let dt = angle((px - cxp) / rx, (py - cyp) / ry, (-px - cxp) / rx, (-py - cyp) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  if (sweep && dt < 0) dt += 2 * Math.PI;
  const n = Math.ceil(Math.abs(dt) / (Math.PI / 2));
  // Degenerate geometry (tiny radii against a long chord) can leave no usable angle: draw a line.
  if (!Number.isFinite(n) || n < 1 || n > 4 || ![cx, cy, t1, dt].every(Number.isFinite)) return [["L", x2, y2]];
  const step = dt / n, k = (4 / 3) * Math.tan(step / 4);
  const point = (t) => [cx + rx * Math.cos(t) * cos - ry * Math.sin(t) * sin, cy + rx * Math.cos(t) * sin + ry * Math.sin(t) * cos];
  const deriv = (t) => [-rx * Math.sin(t) * cos - ry * Math.cos(t) * sin, -rx * Math.sin(t) * sin + ry * Math.cos(t) * cos];
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = t1 + i * step, b = a + step;
    const [ax, ay] = point(a), [bx, by] = point(b), [dax, day] = deriv(a), [dbx, dby] = deriv(b);
    out.push(["C", ax + k * dax, ay + k * day, bx - k * dbx, by - k * dby, bx, by]);
  }
  return out;
}

export function normalizePath(d, field = "path d") {
  if (typeof d !== "string" || !d.trim() || d.length > ART_LIMITS.path) fail(`${field} must be SVG path data up to ${ART_LIMITS.path} characters.`);
  const read = scanner(d, field);
  const out = [];
  let cmd = "", x = 0, y = 0, sx = 0, sy = 0, cx = 0, cy = 0, qx = 0, qy = 0, last = "";
  const take = (n) => Array.from({ length: n }, () => read.number());
  while (!read.done()) {
    const next = read.command();
    if (next) cmd = next;
    else if (!cmd || cmd === "Z" || cmd === "z") fail(`${field} must start with M.`);
    if (!out.length && cmd !== "M" && cmd !== "m") fail(`${field} must start with M.`);
    const rel = cmd === cmd.toLowerCase();
    const ox = rel ? x : 0, oy = rel ? y : 0;
    switch (cmd.toUpperCase()) {
      case "M": {
        const [a, b] = take(2);
        x = ox + a; y = oy + b; sx = x; sy = y;
        out.push(["M", x, y]);
        cmd = rel ? "l" : "L";
        last = "M";
        break;
      }
      case "L": { const [a, b] = take(2); x = ox + a; y = oy + b; out.push(["L", x, y]); last = ""; break; }
      case "H": { const [a] = take(1); x = (rel ? x : 0) + a; out.push(["L", x, y]); last = ""; break; }
      case "V": { const [b] = take(1); y = (rel ? y : 0) + b; out.push(["L", x, y]); last = ""; break; }
      case "C": {
        const [a, b, c, e, f, g] = take(6);
        out.push(["C", ox + a, oy + b, ox + c, oy + e, ox + f, oy + g]);
        cx = ox + c; cy = oy + e; x = ox + f; y = oy + g;
        last = "C";
        break;
      }
      case "S": {
        const [c, e, f, g] = take(4);
        const [a, b] = last === "C" ? [2 * x - cx, 2 * y - cy] : [x, y];
        out.push(["C", a, b, ox + c, oy + e, ox + f, oy + g]);
        cx = ox + c; cy = oy + e; x = ox + f; y = oy + g;
        last = "C";
        break;
      }
      case "Q": {
        const [a, b, f, g] = take(4);
        out.push(["Q", ox + a, oy + b, ox + f, oy + g]);
        qx = ox + a; qy = oy + b; x = ox + f; y = oy + g;
        last = "Q";
        break;
      }
      case "T": {
        const [f, g] = take(2);
        [qx, qy] = last === "Q" ? [2 * x - qx, 2 * y - qy] : [x, y];
        out.push(["Q", qx, qy, ox + f, oy + g]);
        x = ox + f; y = oy + g;
        last = "Q";
        break;
      }
      case "A": {
        const [rx, ry, phi] = take(3);
        const large = read.flag(), sweep = read.flag();
        const [f, g] = take(2);
        out.push(...arc(x, y, rx, ry, phi, large, sweep, ox + f, oy + g));
        x = ox + f; y = oy + g;
        last = "";
        break;
      }
      case "Z": out.push(["Z"]); x = sx; y = sy; cmd = ""; last = ""; break;
      default: fail(`${field} has an unknown command.`);
    }
    if (out.length > ART_LIMITS.pathSegments) fail(`${field} has more than ${ART_LIMITS.pathSegments} segments.`);
  }
  for (const seg of out) for (const n of seg.slice(1)) if (!Number.isFinite(n) || Math.abs(n) > ART_LIMITS.coord) fail(`${field} goes out of range.`);
  return { d: out.map(([c, ...n]) => [c, ...n.map(round)].join(" ")).join(" "), segments: out.length };
}

function layer(raw, index, kind) {
  const field = `layers[${index}]`;
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !LAYER_KEYS[raw.type]) fail(`${field}.type must be rect, circle, path, text or ring.`);
  const allowed = new Set([...COMMON, ...LAYER_KEYS[raw.type]]);
  const extra = Object.keys(raw).find(k => !allowed.has(k));
  if (extra) fail(`${field} has an unknown field "${extra}".`);
  const out = { type: raw.type };
  let segments = 1;
  switch (raw.type) {
    case "rect":
      out.x = num(raw.x, `${field}.x`); out.y = num(raw.y, `${field}.y`);
      out.w = num(raw.w, `${field}.w`, 0); out.h = num(raw.h, `${field}.h`, 0);
      if (raw.r != null) out.r = num(raw.r, `${field}.r`, 0);
      break;
    case "circle":
      out.cx = num(raw.cx, `${field}.cx`); out.cy = num(raw.cy, `${field}.cy`); out.r = num(raw.r, `${field}.r`, 0);
      break;
    case "path": {
      const path = normalizePath(raw.d, `${field}.d`);
      out.d = path.d;
      segments = path.segments;
      break;
    }
    case "text": {
      const text = typeof raw.text === "string" ? raw.text.trim() : "";
      if (!text || !text.isWellFormed() || /[\ufffe\uffff]/.test(text) || [...text].length > ART_LIMITS.glyph || /[\p{Cc}\p{Cf}]/u.test(text.replace(/\u200d|\ufe0f/g, ""))) fail(`${field}.text must be 1 to ${ART_LIMITS.glyph} visible characters, such as an emoji.`);
      out.text = text;
      out.x = num(raw.x, `${field}.x`); out.y = num(raw.y, `${field}.y`); out.size = num(raw.size, `${field}.size`, 1, 1000);
      if (raw.weight != null) {
        if (!["regular", "bold"].includes(raw.weight)) fail(`${field}.weight must be regular or bold.`);
        out.weight = raw.weight;
      }
      break;
    }
    case "ring":
      out.cx = num(raw.cx, `${field}.cx`); out.cy = num(raw.cy, `${field}.cy`); out.r = num(raw.r, `${field}.r`, 0);
      out.max = raw.max == null ? 100 : num(raw.max, `${field}.max`, 0.01, Number.MAX_SAFE_INTEGER);
      if (raw.bind != null) {
        if (raw.bind !== "first") fail(`${field}.bind must be "first" (the first item's value).`);
        if (kind !== "metric" && kind !== "list") fail(`${field}.bind needs a metric or list widget.`);
        out.bind = "first";
      }
      if (raw.value != null) out.value = num(raw.value, `${field}.value`, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
      if (out.bind == null && out.value == null) fail(`${field} needs a value or bind "first".`);
      if (raw.track != null) out.track = color(raw.track, `${field}.track`);
      if (raw.fill == null && raw.stroke == null) fail(`${field} needs a fill for its arc.`);
      break;
  }
  if (raw.fill != null) out.fill = paint(raw.fill, `${field}.fill`);
  if (raw.stroke != null) out.stroke = paint(raw.stroke, `${field}.stroke`);
  if (raw.width != null) out.width = num(raw.width, `${field}.width`, 0, 500);
  if (raw.opacity != null) out.opacity = num(raw.opacity, `${field}.opacity`, 0, 1);
  if (raw.blur != null) out.blur = num(raw.blur, `${field}.blur`, 0, ART_LIMITS.blur);
  if (raw.type === "ring" && out.width == null) out.width = round(Math.max(1, out.r * 0.18));
  if (raw.type !== "text" && raw.type !== "ring" && out.fill == null && out.stroke == null) fail(`${field} needs a fill or a stroke.`);
  if (raw.type === "text" && out.fill != null && typeof out.fill !== "string") fail(`${field}.fill must be one color.`);
  return { layer: out, segments };
}

function scene(raw, kind, budget, family) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("art must be an object.");
  const extra = Object.keys(raw).find(k => !["palette", "background", "box", "fit", "anchor", "reserve", "layers"].includes(k));
  if (extra) fail(`unknown field "${extra}".`);
  const art = {};
  if (raw.palette != null) {
    const p = raw.palette;
    if (!p || typeof p !== "object" || Object.keys(p).some(k => !["bg", "fg", "accent"].includes(k))) fail("palette takes bg, fg and accent.");
    art.palette = { bg: color(p.bg, "palette.bg", true), fg: color(p.fg, "palette.fg", true), accent: color(p.accent ?? p.fg, "palette.accent", true) };
    if (contrast(art.palette.fg, art.palette.bg) < 4.5) fail("palette.fg needs a contrast of at least 4.5:1 against palette.bg.");
  }
  if (raw.background != null) art.background = paint(raw.background, "background");
  const box = raw.box ?? boxes[family ?? "medium"];
  if (!Array.isArray(box) || box.length !== 2) fail("box must be [width, height].");
  art.box = [num(box[0], "box[0]", ART_LIMITS.minBox, ART_LIMITS.box), num(box[1], "box[1]", ART_LIMITS.minBox, ART_LIMITS.box)];
  art.fit = raw.fit ?? (family ? "contain" : "cover");
  if (!["cover", "contain"].includes(art.fit)) fail("fit must be cover or contain.");
  art.anchor = raw.anchor ?? "center";
  if (!ANCHORS.includes(art.anchor)) fail("anchor must be center, left, right, top or bottom.");
  if (raw.reserve != null) {
    const r = raw.reserve;
    if (!r || typeof r !== "object" || !SIDES.includes(r.side) || Object.keys(r).some(k => k !== "side" && k !== "fraction")) fail("reserve takes side (left, right, top, bottom) and fraction.");
    art.reserve = { side: r.side, fraction: r.fraction == null ? 0.4 : num(r.fraction, "reserve.fraction", 0, 0.6) };
  }
  const layers = raw.layers ?? [];
  if (!Array.isArray(layers) || layers.length > ART_LIMITS.layers) fail(`layers must be a list of at most ${ART_LIMITS.layers}.`);
  budget.layers += layers.length;
  if (budget.layers > ART_LIMITS.layers) fail(`use at most ${ART_LIMITS.layers} layers across sizes.`);
  art.layers = layers.map((l, i) => {
    const { layer: out, segments } = layer(l, i, kind);
    budget.segments += segments;
    if (out.blur) budget.blurs++;
    return out;
  });
  if (budget.blurs > 8) fail("blur at most 8 layers.");
  if (budget.segments > ART_LIMITS.segments) fail(`use at most ${ART_LIMITS.segments} path segments in all.`);
  if (family && !art.palette && !art.background && !art.layers.length) fail(`the ${family} scene is empty.`);
  return art;
}

/** A family replaces the entire base scene, including its reserve. One budget covers the whole payload. */
export function normalizeArt(raw, kind) {
  if (raw == null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) fail("art must be an object.");
  const { small, medium, large, extraLarge, tall, ...base } = raw;
  const budget = { layers: 0, segments: 0, blurs: 0 };
  const art = scene(base, kind, budget);
  for (const [family, variant] of Object.entries({ small, medium, large, extraLarge, tall })) {
    if (variant !== undefined) art[family] = scene(variant, kind, budget, family);
  }
  if (!art.palette && !art.background && !art.layers.length && !Object.keys(boxes).some(size => art[size]))
    fail("give a palette, a background or at least one layer.");
  if (Buffer.byteLength(JSON.stringify(art)) > ART_LIMITS.bytes) fail(`keep the art under ${ART_LIMITS.bytes / 1024} KB.`);
  return art;
}

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map(i => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}

/** The stock style an app without art support shows instead: dark art gets ink, light art lilac. */
export function fallbackStyle(art) {
  const bg = art?.palette?.bg ?? (typeof art?.background === "string" ? art.background : art?.background?.colors[0]);
  return bg ? (luminance(bg.slice(0, 7)) < 0.18 ? "ink" : "lilac") : "ink";
}
