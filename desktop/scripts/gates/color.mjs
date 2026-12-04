// Color math for the contrast gate (scripts/check-contrast.mjs): parsing CSS colors, sRGB to and
// from OKLab and OKLCH, CSS `color-mix()` the way the browser does it (premultiplied alpha, the
// shorter hue arc for OKLCH), compositing a see-through color over its background, and WCAG 2
// contrast. Colors are { r, g, b, a } with sRGB channels and alpha from 0 to 1.

const clamp01 = (x) => Math.min(1, Math.max(0, x));

export const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
export const linearToSrgb = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

/** sRGB (0 to 1) to OKLab [L, a, b]. */
export function srgbToOklab({ r, g, b }) {
  const [lr, lg, lb] = [r, g, b].map(srgbToLinear);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** OKLab [L, a, b] to sRGB (0 to 1), clipped into the gamut. */
export function oklabToSrgb([L, A, B]) {
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  const lin = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  const [r, g, b] = lin.map((c) => linearToSrgb(clamp01(c)));
  return { r, g, b };
}

const oklabToOklch = ([L, a, b]) => {
  const C = Math.hypot(a, b);
  const H = C < 1e-6 ? NaN : ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
  return [L, C, H];
};
const oklchToOklab = ([L, C, H]) => {
  const h = Number.isNaN(H) ? 0 : (H * Math.PI) / 180;
  return [L, C * Math.cos(h), C * Math.sin(h)];
};

const NAMED = { transparent: { r: 0, g: 0, b: 0, a: 0 }, black: { r: 0, g: 0, b: 0, a: 1 }, white: { r: 1, g: 1, b: 1, a: 1 } };

/** Splits `text` on top-level `sep` (a comma, or " " for whitespace), keeping parentheses whole. */
export function splitTop(text, sep = ",") {
  const parts = [];
  let depth = 0;
  let cur = "";
  for (const ch of text) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (depth === 0 && (sep === " " ? /\s/.test(ch) : ch === sep)) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

const num = (s, scale = 1) => (s.endsWith("%") ? (parseFloat(s) / 100) * scale : parseFloat(s));

function parseFunctionArgs(body) {
  const [main, alpha] = body.split("/").map((s) => s.trim());
  const parts = main.includes(",") ? main.split(",").map((s) => s.trim()) : splitTop(main, " ");
  const a = alpha !== undefined ? num(alpha) : parts.length === 4 ? num(parts.pop()) : 1;
  return { parts, a };
}

/**
 * A CSS color as { r, g, b, a }. Reads hex, rgb()/rgba(), oklab(), oklch(), `transparent`,
 * `black`, `white`, `var()` and `color-mix()`. `lookup(name)` resolves `var(--name)` to a CSS
 * string or undefined. Throws on what it can't read.
 */
export function parseColor(input, lookup = () => undefined, depth = 0) {
  if (depth > 32) throw new Error(`var() cycle at ${input}`);
  const text = String(input).trim();
  const lower = text.toLowerCase();
  const v = /^var\(\s*(--[\w-]+)\s*(?:,\s*(.+))?\)$/s.exec(text);
  if (v) {
    const value = lookup(v[1]) ?? v[2];
    if (value === undefined) throw new Error(`unknown ${v[1]}`);
    return parseColor(value, lookup, depth + 1);
  }
  if (NAMED[lower]) return { ...NAMED[lower] };
  if (text.startsWith("#")) {
    let hex = text.slice(1);
    if (hex.length === 3 || hex.length === 4) hex = [...hex].map((c) => c + c).join("");
    if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(hex)) throw new Error(`bad hex ${text}`);
    const ch = (i) => parseInt(hex.slice(i, i + 2), 16) / 255;
    return { r: ch(0), g: ch(2), b: ch(4), a: hex.length === 8 ? ch(6) : 1 };
  }
  const fn = /^([a-z-]+)\((.*)\)$/is.exec(text);
  if (!fn) throw new Error(`can't read color ${text}`);
  const name = fn[1].toLowerCase();
  const body = fn[2];
  if (name === "color-mix") return colorMix(body, lookup, depth);
  const { parts, a } = parseFunctionArgs(body);
  if (name === "rgb" || name === "rgba") {
    const [r, g, b] = parts.map((p) => num(p, 255) / 255);
    return { r, g, b, a };
  }
  if (name === "oklab") return { ...oklabToSrgb([num(parts[0]), num(parts[1], 0.4), num(parts[2], 0.4)]), a };
  if (name === "oklch") {
    const H = parts[2] === "none" ? NaN : parseFloat(parts[2]);
    return { ...oklabToSrgb(oklchToOklab([num(parts[0]), num(parts[1], 0.4), H])), a };
  }
  throw new Error(`can't read color ${text}`);
}

/** `color-mix(in <space>, <c1> [p1], <c2> [p2])`, per CSS Color 5. */
function colorMix(body, lookup, depth) {
  const [head, ...rest] = splitTop(body, ",");
  const space = /^in\s+([a-z-]+)(?:\s+(?:shorter|longer)\s+hue)?$/i.exec(head.trim());
  if (!space || rest.length !== 2) throw new Error(`can't read color-mix(${body})`);
  const items = rest.map((item) => {
    const tokens = splitTop(item, " ");
    const pct = tokens.find((t) => /^-?[\d.]+%$/.test(t));
    const color = tokens.filter((t) => t !== pct).join(" ");
    return { color: parseColor(color, lookup, depth + 1), p: pct === undefined ? undefined : parseFloat(pct) / 100 };
  });
  let [p1, p2] = [items[0].p, items[1].p];
  if (p1 === undefined && p2 === undefined) [p1, p2] = [0.5, 0.5];
  else if (p1 === undefined) p1 = 1 - p2;
  else if (p2 === undefined) p2 = 1 - p1;
  const sum = p1 + p2;
  if (sum <= 0) throw new Error(`color-mix percentages add to zero: ${body}`);
  return mixColors(items[0].color, items[1].color, p2 / sum, space[1].toLowerCase(), Math.min(1, sum));
}

/**
 * `c1` and `c2` mixed with `t` (0 to 1) of `c2` in `space` ("srgb", "srgb-linear", "oklab",
 * "oklch"), with premultiplied alpha and the shorter hue arc, as `color-mix()` does it.
 */
export function mixColors(c1, c2, t, space = "oklab", alphaMult = 1) {
  const to = {
    srgb: (c) => [c.r, c.g, c.b],
    "srgb-linear": (c) => [c.r, c.g, c.b].map(srgbToLinear),
    oklab: (c) => srgbToOklab(c),
    oklch: (c) => oklabToOklch(srgbToOklab(c)),
  }[space];
  if (!to) throw new Error(`color-mix space ${space} is not supported`);
  const x = to(c1);
  const y = to(c2);
  const hue = space === "oklch" ? 2 : -1;
  if (hue >= 0) {
    // A missing (powerless) hue takes the other color's.
    if (Number.isNaN(x[2])) x[2] = Number.isNaN(y[2]) ? 0 : y[2];
    if (Number.isNaN(y[2])) y[2] = x[2];
    const d = y[2] - x[2];
    if (d > 180) x[2] += 360;
    else if (d < -180) y[2] += 360;
  }
  const a = c1.a * (1 - t) + c2.a * t;
  const out = x.map((xi, i) => {
    if (i === hue) return xi * (1 - t) + y[i] * t;
    const premul = xi * c1.a * (1 - t) + y[i] * c2.a * t;
    return a === 0 ? 0 : premul / a;
  });
  if (hue >= 0) out[2] = ((out[2] % 360) + 360) % 360;
  const back = {
    srgb: ([r, g, b]) => ({ r, g, b }),
    "srgb-linear": (lin) => {
      const [r, g, b] = lin.map((c) => linearToSrgb(clamp01(c)));
      return { r, g, b };
    },
    oklab: oklabToSrgb,
    oklch: (lch) => oklabToSrgb(oklchToOklab(lch)),
  }[space](out);
  return { r: clamp01(back.r), g: clamp01(back.g), b: clamp01(back.b), a: a * alphaMult };
}

/** A see-through color drawn over an opaque one, as the screen shows it. */
export function over(fg, bg) {
  const a = fg.a;
  return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a), a: 1 };
}

export function relativeLuminance({ r, g, b }) {
  const [R, G, B] = [r, g, b].map(srgbToLinear);
  return 0.2126 * R + 0.7152 * G + 0.0722 * B;
}

/** WCAG 2 contrast ratio, 1 to 21. A see-through `fg` is drawn over `bg` first. */
export function contrastRatio(fg, bg) {
  const shown = fg.a < 1 ? over(fg, bg) : fg;
  const [hi, lo] = [relativeLuminance(shown), relativeLuminance(bg)].sort((p, q) => q - p);
  return (hi + 0.05) / (lo + 0.05);
}

export const toHex = ({ r, g, b, a = 1 }) =>
  "#" + [r, g, b, ...(a < 1 ? [a] : [])].map((c) => Math.round(clamp01(c) * 255).toString(16).padStart(2, "0")).join("");
