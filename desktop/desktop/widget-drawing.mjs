// Paints a host-compiled widget drawing (#1120) as one standalone SVG document. Pure: the host
// renders it to PNG for the bot's review (resvg-wasm), and both chats draw it (desktop inline,
// phone through SvgXml). build-widget-icons.mjs mirrors this file to src/shared/generated/.
// Every value is re-checked before it is written, so a malformed drawing throws instead of
// reaching the markup. Text is always character data, never markup.
import { widgetBoxes } from "./widget-geometry.mjs";

export const drawingLimits = { layers: 160, imageBytes: 12 * 1024, imagePixels: 256, coord: 4000, pathSegments: 600 };
export const drawingFamilies = ["small", "medium", "large", "extraLarge", "tall"];
const required = ["small", "medium", "large"];
const LAYERS = ["rect", "circle", "path", "text", "image", "action"];
const WEIGHTS = [400, 500, 600, 700, 800, 900];
const DESIGNS = ["default", "rounded", "serif", "monospaced"];
const ALIGNS = ["leading", "center", "trailing"];
const TARGETS = ["chat", "usage"];
const MODES = ["light", "dark", "tinted"];
const HEX = /^#[0-9a-f]{6}$/i;
const PNG = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/;

function bad(path, message) { throw new Error(`Widget drawing ${path}: ${message}.`); }
const isObject = v => !!v && typeof v === "object" && !Array.isArray(v);
function finite(v, path, min = -drawingLimits.coord, max = drawingLimits.coord) {
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) bad(path, `expected a number from ${min} to ${max}`);
  return v;
}
const optional = (v, check) => v === undefined ? undefined : check(v);

function color(v, path) {
  if (typeof v === "string") {
    if (!HEX.test(v)) bad(path, "expected #rrggbb");
    return v.toLowerCase();
  }
  if (!isObject(v)) bad(path, "expected a color");
  return Object.fromEntries(MODES.map(mode => [mode, color(v[mode], `${path}.${mode}`)]));
}

function paint(v, path) {
  if (isObject(v) && v.colors !== undefined) {
    if (!Array.isArray(v.colors) || v.colors.length < 2 || v.colors.length > 4) bad(`${path}.colors`, "use 2 to 4 colors");
    return { colors: v.colors.map((c, i) => color(c, `${path}.colors[${i}]`)), angle: finite(v.angle, `${path}.angle`, -3600, 3600) };
  }
  return color(v, path);
}

// Normalized path data: absolute M, L, Q, C and Z only, space-separated (widget-art.mjs normalizePath).
const ARGS = { M: 2, L: 2, Q: 4, C: 6, Z: 0 };
function pathData(d, path) {
  if (typeof d !== "string" || !d.trim() || d.length > 24_000) bad(path, "expected path data");
  const tokens = d.trim().split(/[\s,]+/);
  const out = [];
  for (let i = 0; i < tokens.length;) {
    const cmd = tokens[i++];
    if (!Object.hasOwn(ARGS, cmd) || (!out.length && cmd !== "M")) bad(path, "use absolute M, L, Q, C and Z, starting with M");
    const args = [];
    for (let n = 0; n < ARGS[cmd]; n++) {
      const token = tokens[i++];
      if (token === undefined || !/^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(token)) bad(path, "has a malformed number");
      args.push(finite(Number(token), path));
    }
    out.push([cmd, ...args]);
    if (out.length > drawingLimits.pathSegments) bad(path, `use at most ${drawingLimits.pathSegments} segments`);
  }
  return out.map(([cmd, ...n]) => [cmd, ...n.map(num)].join(" ")).join(" ");
}

// Reads the first bytes of base64 without Buffer or atob, so the phone and the host agree.
function pngHeader(b64) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const bytes = [];
  for (let i = 0; i + 4 <= Math.min(b64.length, 32); i += 4) {
    const [a, b, c, d] = [...b64.slice(i, i + 4)].map(ch => alphabet.indexOf(ch));
    bytes.push((a << 2) | (b >> 4), ((b & 15) << 4) | (c >> 2), ((c & 3) << 6) | d);
  }
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 24 || sig.some((n, i) => bytes[i] !== n)) return undefined;
  const be = i => ((bytes[i] << 24) >>> 0) + (bytes[i + 1] << 16) + (bytes[i + 2] << 8) + bytes[i + 3];
  return { width: be(16), height: be(20) };
}

function image(src, path) {
  const match = typeof src === "string" ? PNG.exec(src) : null;
  if (!match) bad(path, "expected a data:image/png;base64 source");
  const b64 = match[1];
  const bytes = Math.floor(b64.length * 3 / 4) - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);
  if (b64.length % 4 || bytes > drawingLimits.imageBytes) bad(path, "use a PNG up to 12 KiB");
  const size = pngHeader(b64);
  if (!size || !size.width || !size.height || size.width > drawingLimits.imagePixels || size.height > drawingLimits.imagePixels) bad(path, "use a PNG up to 256 by 256 pixels");
  return src;
}

function words(v, path, max = 2000) {
  // Unpaired surrogates and controls never reach the markup: characters() replaces them.
  if (typeof v !== "string" || v.length > max) bad(path, `expected text up to ${max} characters`);
  return v;
}

function layer(raw, path, face) {
  if (!isObject(raw) || !LAYERS.includes(raw.type)) bad(`${path}.type`, `choose ${LAYERS.join(", ")}`);
  const out = { type: raw.type };
  for (const k of ["x", "y"]) out[k] = finite(raw[k], `${path}.${k}`);
  for (const k of ["w", "h"]) out[k] = finite(raw[k], `${path}.${k}`, 0);
  const rotation = optional(raw.rotation, v => finite(v, `${path}.rotation`, -3600, 3600));
  if (rotation) out.rotation = rotation;
  const opacity = optional(raw.opacity, v => finite(v, `${path}.opacity`, 0, 1));
  if (opacity !== undefined) out.opacity = opacity;
  if (raw.accent !== undefined) {
    if (typeof raw.accent !== "boolean") bad(`${path}.accent`, "expected true or false");
    if (raw.accent) out.accent = true;
  }
  if (raw.type !== "text" && raw.fill !== undefined) out.fill = paint(raw.fill, `${path}.fill`);
  switch (raw.type) {
    case "rect": {
      const r = optional(raw.radius, v => finite(v, `${path}.radius`, 0));
      if (r !== undefined) out.radius = r;
      break;
    }
    case "path":
      out.d = pathData(raw.d, `${path}.d`);
      if (raw.stroke !== undefined) out.stroke = color(raw.stroke, `${path}.stroke`);
      if (raw.strokeWidth !== undefined) out.strokeWidth = finite(raw.strokeWidth, `${path}.strokeWidth`, 0, 400);
      if (raw.symbol !== undefined) {
        if (typeof raw.symbol !== "string" || !/^[a-z0-9.]{1,80}$/.test(raw.symbol)) bad(`${path}.symbol`, "expected an SF Symbol name");
        out.symbol = raw.symbol;
      }
      break;
    case "text":
      out.text = words(raw.text, `${path}.text`, 400);
      out.fontSize = finite(raw.fontSize, `${path}.fontSize`, 1, 400);
      if (!WEIGHTS.includes(raw.weight)) bad(`${path}.weight`, `choose ${WEIGHTS.join(", ")}`);
      if (!DESIGNS.includes(raw.design)) bad(`${path}.design`, `choose ${DESIGNS.join(", ")}`);
      if (!ALIGNS.includes(raw.align)) bad(`${path}.align`, `choose ${ALIGNS.join(", ")}`);
      Object.assign(out, { weight: raw.weight, design: raw.design, align: raw.align, fill: color(raw.fill, `${path}.fill`) });
      if (raw.monospacedDigits !== undefined) {
        if (typeof raw.monospacedDigits !== "boolean") bad(`${path}.monospacedDigits`, "expected true or false");
        if (raw.monospacedDigits) out.monospacedDigits = true;
      }
      break;
    case "image":
      out.src = image(raw.src, `${path}.src`);
      out.label = words(raw.label, `${path}.label`, 200);
      break;
    case "action":
      if (!TARGETS.includes(raw.target)) bad(`${path}.target`, `choose ${TARGETS.join(", ")}`);
      out.target = raw.target;
      out.label = words(raw.label, `${path}.label`, 200);
      break;
  }
  if (out.type === "action" && (out.x < -1 || out.y < -1 || out.x + out.w > face.width + 1 || out.y + out.h > face.height + 1)) bad(path, "keep actions inside the face");
  return out;
}

/** The face, checked and copied with only the fields this version draws. Throws when malformed. */
export function checkFace(raw, path = "face") {
  if (!isObject(raw)) bad(path, "expected an object");
  const width = finite(raw.width, `${path}.width`, 1, 2000), height = finite(raw.height, `${path}.height`, 1, 2000);
  if (!Array.isArray(raw.layers) || raw.layers.length > drawingLimits.layers) bad(`${path}.layers`, `use up to ${drawingLimits.layers} layers`);
  const face = { width, height, background: paint(raw.background, `${path}.background`), layers: [] };
  face.layers = raw.layers.map((l, i) => layer(l, `${path}.layers[${i}]`, face));
  return face;
}

/**
 * The drawing when this version can paint it, checked and copied, else undefined: show the
 * legacy fields instead. A newer version or one malformed face falls back as a whole.
 */
export function readDrawing(raw) {
  if (!isObject(raw) || raw.version !== 1 || !isObject(raw.faces)) return undefined;
  try {
    const faces = {};
    for (const family of drawingFamilies) {
      const face = raw.faces[family];
      if (face === undefined && !required.includes(family)) continue;
      const checked = checkFace(face, `faces.${family}`);
      const [w, h] = widgetBoxes[family];
      if (checked.width !== w || checked.height !== h) bad(`faces.${family}`, `use the ${w} by ${h} design box`);
      faces[family] = checked;
    }
    return { version: 1, faces };
  } catch {
    return undefined;
  }
}

/** The face for a family. An iPad size without its own face shows the large one, centered. */
export function drawingFace(drawing, family) {
  const faces = drawing?.faces;
  if (!faces) return undefined;
  return faces[family] ?? (family === "extraLarge" || family === "tall" ? faces.large : faces.medium);
}

/** One color for a mode. A plain color is the same in every mode. */
export function modeColor(c, mode = "light") {
  return typeof c === "string" ? c : c[MODES.includes(mode) ? mode : "light"];
}

/** A paint's first color: what a client paints behind the drawing while it loads. */
export function paintColor(p, mode = "light") {
  return modeColor(isObject(p) && Array.isArray(p.colors) ? p.colors[0] : p, mode);
}

/** The words a person would read on the face, in order, for an accessibility label. */
export function drawingWords(face) {
  return (face?.layers ?? []).flatMap(l => l.type === "text" ? [l.text] : l.type === "image" && l.label ? [l.label] : []);
}

const num = n => {
  const r = Math.round(n * 1000) / 1000;
  return Object.is(r, -0) ? 0 : r;
};

// A line box centered in the layer, as SwiftUI and Compose center one line: half of the font's
// ascent plus descent below the middle. Open Sans: (2189 − 600) / 2048 / 2. Lora: (1006 − 274) / 1000 / 2.
const BASELINE = { default: 0.388, rounded: 0.388, serif: 0.366, monospaced: 0.36 };
// SvgXml uses only the first family, so each list starts with the face the host measured.
// Both apps bundle Open Sans and Lora under these names; resvg loads them from src/fonts.
function families(design, platform) {
  switch (design) {
    case "serif": return "Lora, Georgia, 'Times New Roman', serif";
    case "monospaced": return platform === "android" ? "monospace" : "Menlo, Consolas, 'DejaVu Sans Mono', 'Liberation Mono', monospace";
    default: return "'Open Sans', -apple-system, system-ui, 'Segoe UI', sans-serif";
  }
}

// Character data the browser, SvgXml (which decodes no entities) and resvg all read literally.
// XML cannot carry C0 controls, lone surrogates or U+FFFE/FFFF at all.
function characters(text) {
  const clean = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd")
    .replace(/[\t\n\r]/g, " ");
  return /[&<>\]]/.test(clean) ? `<![CDATA[${clean.replaceAll("]]>", "]]]]><![CDATA[>")}]]>` : clean;
}

/**
 * The face as a complete SVG document. `mode` picks each color's variant. `width` and `height`
 * size the canvas (default: the design box); the face is fitted uniformly and centered, and the
 * background fills the whole canvas. `idPrefix` keeps gradient ids unique when several drawings
 * share one document. `platform: "android"` names a family Android resolves for monospaced text.
 * `fluid` writes width and height as 100% for a document inlined in a box that sizes it; the
 * viewBox keeps the same drawing. `transparent` leaves out the background for the host's
 * artwork coverage mask.
 */
export function drawingSvg(face, mode = "light", { width, height, idPrefix = "wd", platform, fluid = false, transparent = false } = {}) {
  face = checkFace(face);
  if (!MODES.includes(mode)) mode = "light";
  const W = finite(width ?? face.width, "width", 1, 4000), H = finite(height ?? face.height, "height", 1, 4000);
  const prefix = String(idPrefix).replace(/[^A-Za-z0-9_-]/g, "") || "wd";
  const scale = Math.min(W / face.width, H / face.height);
  const tx = (W - face.width * scale) / 2, ty = (H - face.height * scale) / 2;
  const defs = [];
  const fill = (p, attr, box) => {
    if (p === undefined) return `${attr}="none"`;
    if (!isObject(p) || !Array.isArray(p.colors)) return `${attr}="${modeColor(p, mode)}"`;
    // Ends as fractions of the layer box, like gradientEnds in widgetArt.ts and the native apps.
    const r = p.angle * Math.PI / 180, c = Math.cos(r) / 2, s = Math.sin(r) / 2;
    const id = `${prefix}g${defs.length}`;
    const stops = p.colors.map((col, i) => `<stop offset="${num(i / (p.colors.length - 1))}" stop-color="${modeColor(col, mode)}"/>`).join("");
    defs.push(`<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${num(box.x + box.w * (0.5 - c))}" y1="${num(box.y + box.h * (0.5 - s))}" ` +
      `x2="${num(box.x + box.w * (0.5 + c))}" y2="${num(box.y + box.h * (0.5 + s))}">${stops}</linearGradient>`);
    return `${attr}="url(#${id})"`;
  };
  const common = (l, cx, cy) => (l.opacity !== undefined && l.opacity < 1 ? ` opacity="${num(l.opacity)}"` : "") +
    (l.rotation ? ` transform="rotate(${num(l.rotation)} ${num(cx)} ${num(cy)})"` : "");
  const shapes = face.layers.map(l => {
    const cx = l.x + l.w / 2, cy = l.y + l.h / 2;
    switch (l.type) {
      case "rect": {
        const r = Math.min(l.radius ?? 0, l.w / 2, l.h / 2);
        return `<rect x="${num(l.x)}" y="${num(l.y)}" width="${num(l.w)}" height="${num(l.h)}"${r > 0 ? ` rx="${num(r)}" ry="${num(r)}"` : ""} ${fill(l.fill, "fill", l)}${common(l, cx, cy)}/>`;
      }
      case "circle":
        return `<circle cx="${num(cx)}" cy="${num(cy)}" r="${num(Math.min(l.w, l.h) / 2)}" ${fill(l.fill, "fill", l)}${common(l, cx, cy)}/>`;
      case "path": {
        const stroke = l.stroke !== undefined ? ` stroke="${modeColor(l.stroke, mode)}" stroke-width="${num(l.strokeWidth ?? 1)}" stroke-linecap="round" stroke-linejoin="round"` : "";
        const turn = l.rotation ? ` rotate(${num(l.rotation)} ${num(l.w / 2)} ${num(l.h / 2)})` : "";
        const opacity = l.opacity !== undefined && l.opacity < 1 ? ` opacity="${num(l.opacity)}"` : "";
        return `<path transform="translate(${num(l.x)} ${num(l.y)})${turn}" d="${l.d}" ${fill(l.fill, "fill", { x: 0, y: 0, w: l.w, h: l.h })}${stroke}${opacity}/>`;
      }
      case "text": {
        const x = l.align === "center" ? cx : l.align === "trailing" ? l.x + l.w : l.x;
        const anchor = l.align === "center" ? "middle" : l.align === "trailing" ? "end" : "start";
        const digits = l.monospacedDigits ? ` font-feature-settings="'tnum'" style="font-variant-numeric:tabular-nums"` : "";
        return `<text x="${num(x)}" y="${num(cy + l.fontSize * BASELINE[l.design])}" font-family="${families(l.design, platform)}" font-size="${num(l.fontSize)}" ` +
          `font-weight="${l.weight}" text-anchor="${anchor}" fill="${modeColor(l.fill, mode)}"${digits}${common(l, cx, cy)}>${characters(l.text)}</text>`;
      }
      case "image":
        return `<image x="${num(l.x)}" y="${num(l.y)}" width="${num(l.w)}" height="${num(l.h)}" preserveAspectRatio="xMidYMid meet" href="${l.src}"${common(l, cx, cy)}/>`;
      default:
        return ""; // An action is a tap target. Links are not live in a drawing.
    }
  }).join("");
  const background = fill(transparent ? undefined : face.background, "fill", { x: 0, y: 0, w: W, h: H });
  const size = fluid ? `width="100%" height="100%"` : `width="${num(W)}" height="${num(H)}"`;
  return `<svg xmlns="http://www.w3.org/2000/svg" ${size} viewBox="0 0 ${num(W)} ${num(H)}">` +
    `${defs.length ? `<defs>${defs.join("")}</defs>` : ""}<rect x="0" y="0" width="${num(W)}" height="${num(H)}" ${background}/>` +
    `<g transform="translate(${num(tx)} ${num(ty)}) scale(${num(scale)})">${shapes}</g></svg>`;
}
