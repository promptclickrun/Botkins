// Generated avatars: a model describes a head as a few filled paths and two eye anchors. This module
// checks that untrusted drawing, builds the head's SVG itself (the model never supplies markup or
// draws eyes), and compiles it into the same pieces a downloaded face carries
// (avatars/scripts/pack.py): placement, eye anchors, colors, an eyeless Original picture and the
// custom-color layers that mobile/scripts/build-botkins.mjs and botkins-layers.py make for the kit.
//
// The drawing, strict JSON with no other keys:
//   { name, parts: [{ role: "shell" | "accent" | "paper", fill: "#rrggbb", d }], eyes: { left, right, y } }
// `d` uses only explicit uppercase M, L, C, Q and Z, absolute coordinates from 0 to 256, and closes
// every contour. Parts are drawn in order, bottom to top, in the kit's 256-unit box.
import { encodeWebp, rasterize, rasterReady } from "./avatar-raster.mjs";

export const AVATAR_LIMITS = Object.freeze({
  nameChars: 32,
  parts: 24,
  pathChars: 4000,
  totalPathChars: 24000,
  contoursPerPart: 16,
  segmentsPerPart: 160,
  totalSegments: 800,
  // Compiled images, base64 characters, so a result fits comfortably in one Link answer.
  imageChars: 400 * 1024,
  totalImageChars: 1200 * 1024,
});

const ROLES = ["shell", "accent", "paper"];
const LAYERS = [...ROLES, "shade", "rest"];
/** The eye color the kit's renderer gives every character in its own colors (customize.js, Original). */
export const KIT_INK = "#593515";
/** What the kit gives a role with no paths (botkins-layers.py): Terracotta's accent. */
const NO_ROLE_COLOR = "#788449";
const ORIGINAL_SIZE = 512; // build-botkins.mjs SIZE
const LAYER_SIZE = 384; // build-botkins.mjs LAYER_SIZE
const PREVIEW_SIZE = 256;
const CHECK_SIZE = 512;
const MIN_EYE_CONTRAST = 3;

export class AvatarDrawingError extends Error {
  constructor(message) {
    super(message);
    this.name = "AvatarDrawingError";
  }
}
const fail = (message) => { throw new AvatarDrawingError(message); };

const isPlain = (value) => value !== null && typeof value === "object" && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
function exactKeys(value, keys, where) {
  if (!isPlain(value)) fail(`${where} must be a JSON object.`);
  const own = Reflect.ownKeys(value);
  for (const key of own) if (typeof key !== "string" || !keys.includes(key)) fail(`${where} has an unknown key ${JSON.stringify(String(key)).slice(0, 40)}. Use only ${keys.join(", ")}.`);
  for (const key of keys) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc) fail(`${where} is missing "${key}".`);
    if (!("value" in desc)) fail(`${where}.${key} must be plain data.`);
  }
}

const NUMBER = /^(?:\d{1,3})(?:\.\d{1,3})?$/;
const format = (n) => String(Math.round(n * 1000) / 1000);
const ARITY = { M: 2, L: 2, Q: 4, C: 6 };

/** Parses one part's `d` and returns it in canonical form with its segment and contour counts. */
function parsePath(d, where) {
  if (typeof d !== "string") fail(`${where}.d must be a string.`);
  if (d.length > AVATAR_LIMITS.pathChars) fail(`${where}.d is longer than ${AVATAR_LIMITS.pathChars} characters. Use fewer points.`);
  const bad = /[^MLCQZ0-9., \n]/.exec(d);
  if (bad) fail(`${where}.d contains ${JSON.stringify(bad[0])}. Use only absolute M, L, C, Q and Z with plain numbers from 0 to 256.`);
  // Commands and numbers. A comma may only sit between two numbers.
  const tokens = [];
  const lexer = /[ \n]*(?:([MLCQZ])|(\d{1,3}(?:\.\d{1,3})?)(?![\d.])(?:[ \n]*,(?=[ \n]*\d))?)/y;
  while (lexer.lastIndex < d.length && !/^[ \n]*$/.test(d.slice(lexer.lastIndex))) {
    const at = lexer.lastIndex;
    const match = lexer.exec(d);
    if (!match) fail(`${where}.d has ${JSON.stringify(d.slice(at, at + 12).trim())}. Write numbers like 12 or 12.5, separated by a space or one comma.`);
    tokens.push(match[1] ?? match[2]);
  }
  const out = [];
  let i = 0, segments = 0, contours = 0, open = false, drawn = 0, curved = false;
  const number = () => {
    const token = tokens[i++];
    if (token === undefined || !NUMBER.test(token)) fail(`${where}.d needs a number from 0 to 256 at ${JSON.stringify(token ?? "the end")}.`);
    const value = Number(token);
    if (value > 256) fail(`${where}.d has ${token}, outside 0 to 256.`);
    return value;
  };
  while (i < tokens.length) {
    const command = tokens[i++];
    if (!/^[MLCQZ]$/.test(command)) fail(`${where}.d needs a command (M, L, C, Q or Z) before ${JSON.stringify(command)}. Repeat the command letter for each segment.`);
    if (command === "M") {
      if (open) fail(`${where}.d starts a new contour before closing the last one with Z.`);
      open = true;
      drawn = 0;
      curved = false;
      contours++;
    } else if (!open) {
      fail(`${where}.d must start each contour with M${command === "Z" ? "" : ` before ${command}`}.`);
    } else if (command === "Z") {
      if (!curved && drawn < 2) fail(`${where}.d closes a contour that encloses no area.`);
      open = false;
    } else {
      drawn++;
      if (command !== "L") curved = true;
      if (++segments > AVATAR_LIMITS.segmentsPerPart) fail(`${where}.d has more than ${AVATAR_LIMITS.segmentsPerPart} segments. Use fewer points.`);
    }
    const values = Array.from({ length: ARITY[command] ?? 0 }, number);
    out.push(command + values.map(format).join(" "));
  }
  if (!contours) fail(`${where}.d is empty.`);
  if (open) fail(`${where}.d must close every contour with Z.`);
  if (contours > AVATAR_LIMITS.contoursPerPart) fail(`${where}.d has more than ${AVATAR_LIMITS.contoursPerPart} contours.`);
  return { d: out.join(""), segments };
}

function coordinate(value, where, min, max) {
  if (typeof value !== "number" || !Number.isFinite(value)) fail(`${where} must be a number.`);
  if (value < min || value > max) fail(`${where} must be from ${min} to ${max}.`);
  return Math.round(value * 100) / 100;
}

/**
 * Checks an untrusted drawing and answers it normalized: names trimmed, colors lowercase, paths in
 * canonical form. Throws an AvatarDrawingError that says what to change.
 */
export function validateAvatarDrawing(value) {
  exactKeys(value, ["name", "parts", "eyes"], "The drawing");
  const { name: rawName, parts: rawParts, eyes: rawEyes } = value;
  if (typeof rawName !== "string") fail("The drawing's name must be a string.");
  const name = rawName.normalize("NFC").replace(/\s+/g, " ").trim();
  if (!name || [...name].length > AVATAR_LIMITS.nameChars) fail(`The drawing's name must be 1 to ${AVATAR_LIMITS.nameChars} characters.`);
  if (!/^[\p{L}\p{N}][\p{L}\p{N}' -]*$/u.test(name)) fail("The drawing's name may use only letters, numbers, spaces, hyphens and apostrophes.");

  if (!Array.isArray(rawParts) || Object.getPrototypeOf(rawParts) !== Array.prototype) fail("The drawing's parts must be a list.");
  if (rawParts.length < 2 || rawParts.length > AVATAR_LIMITS.parts) fail(`The drawing needs 2 to ${AVATAR_LIMITS.parts} parts.`);
  let chars = 0, segments = 0;
  const parts = [];
  for (let n = 0; n < rawParts.length; n++) {
    const where = `parts[${n}]`;
    if (!Object.hasOwn(rawParts, n)) fail(`${where} is missing.`);
    const part = rawParts[n];
    exactKeys(part, ["role", "fill", "d"], where);
    if (!ROLES.includes(part.role)) fail(`${where}.role must be "shell", "accent" or "paper".`);
    if (typeof part.fill !== "string" || !/^#[0-9a-fA-F]{6}$/.test(part.fill)) fail(`${where}.fill must be a color like "#c47758".`);
    if (typeof part.d === "string") chars += part.d.length;
    if (chars > AVATAR_LIMITS.totalPathChars) fail(`The drawing's paths are longer than ${AVATAR_LIMITS.totalPathChars} characters in all. Use fewer points.`);
    const path = parsePath(part.d, where);
    segments += path.segments;
    if (segments > AVATAR_LIMITS.totalSegments) fail(`The drawing has more than ${AVATAR_LIMITS.totalSegments} segments in all. Use fewer points.`);
    parts.push({ role: part.role, fill: part.fill.toLowerCase(), d: path.d });
  }
  for (const role of ["shell", "paper"]) if (!parts.some((part) => part.role === role)) fail(`The drawing needs at least one "${role}" part.`);

  exactKeys(rawEyes, ["left", "right", "y"], "The drawing's eyes");
  const eyes = {
    left: coordinate(rawEyes.left, "eyes.left", 12, 244),
    right: coordinate(rawEyes.right, "eyes.right", 12, 244),
    y: coordinate(rawEyes.y, "eyes.y", 24, 222),
  };
  const gap = eyes.right - eyes.left;
  if (gap < 22 || gap > 120) fail("eyes.right must be 22 to 120 units to the right of eyes.left.");
  return { name, parts, eyes };
}

// The kit's tint, taken apart (build-botkins.mjs `shading`).
function shading(hex, role) {
  const [r, g, b] = rgbOf(hex);
  const value = (Math.max(r, g, b) + Math.min(r, g, b)) / 510;
  const pivot = role === "paper" ? 0.86 : 0.49;
  const shade = value < pivot;
  return { shade, amount: shade ? value / pivot : (value - pivot) / (1 - pivot) };
}
const rgbOf = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const byte = (unit) => Math.max(0, Math.min(255, Math.round(unit * 255)));
const hexOf = (rgb) => "#" + rgb.map((c) => byte(c).toString(16).padStart(2, "0")).join("");
const channel = (role, unit) => hexOf(ROLES.map((other) => (other === role ? unit : 0)));
/** The coded pictures (build-botkins.mjs CODES): each part's color in each, by role and own color. */
const CODES = {
  weights: (role, color) => channel(role, ((s) => (s.shade ? s.amount : 1 - s.amount))(shading(color, role))),
  cover: (role) => channel(role, 1),
  white: (role, color) => ((s) => (s.shade ? "#000000" : hexOf([s.amount, s.amount, s.amount])))(shading(color, role)),
  rest: () => "#000000",
  own: (role, color) => color,
};

const PLACEMENT = { tx: 0, ty: 0, scale: 1 };
const svgOpen = (size) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="${size}" height="${size}">`;
const pathTags = (parts, paint = (part) => part.fill) => parts.map((part) => `<path data-role="${part.role}" fill="${paint(part)}" d="${part.d}"/>`);

/** The kit's open eyes (customize.js `render`, Oval), in the head's own units. */
function eyeLayer({ left, right, y }, ink) {
  const ellipse = (x) => `<ellipse cx="${format(x)}" cy="${format(y)}" rx="8.5" ry="17"/>`;
  return `<g data-layer="eyes" data-anchors="${format(left)},${format(right)},${format(y)}" fill="${ink}">${ellipse(left)}${ellipse(right)}</g>`;
}

/** The head's SVG as the kit and the installed renderers read it (avatars/sources/bloubs/*.svg). */
function headSvg(drawing, ink) {
  const { tx, ty, scale } = PLACEMENT;
  return `${svgOpen(256)}<title>${drawing.name}</title>\n<g transform="translate(${tx} ${ty}) scale(${scale})">\n${pathTags(drawing.parts).map((tag) => "  " + tag + "\n").join("")}  ${eyeLayer(drawing.eyes, ink)}\n</g></svg>`;
}

const body = (drawing, size, paint) => `${svgOpen(size)}${pathTags(drawing.parts, paint).join("")}</svg>`;

// Each eye in every eye style the app may draw (mobile/src/ui/BotAvatar.tsx eyeMarks).
function eyeMarks({ left, right, y }) {
  const eye = (x, first) => [
    `<ellipse cx="${x}" cy="${y}" rx="8.5" ry="17"/>`,
    first ? `<ellipse cx="${x}" cy="${y - 3}" rx="8.5" ry="17"/>` : "",
    `<path d="M${x - 9} ${y + 3}q9 -11 18 0" stroke="#fff" stroke-width="5.5" stroke-linecap="round" fill="none"/>`,
    `<path d="M${x - 9} ${y + 3}q9 7 18 0" stroke="#fff" stroke-width="5.5" stroke-linecap="round" fill="none"/>`,
  ].join("");
  return { "left eye": eye(left, true), "right eye": eye(right, false) };
}

const linear = (c) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const luminance = ([r, g, b]) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

/**
 * Every pixel an eye may cover, in any eye style, must show the faceplate (paper) that is left
 * visible after all parts are drawn, and that faceplate must be light enough for the kit's ink.
 */
function checkFace(drawing, ink) {
  const visiblePaper = rasterize(body(drawing, CHECK_SIZE, (part) => (part.role === "paper" ? "#ffffff" : "#000000"))).pixels;
  const colors = rasterize(body(drawing, CHECK_SIZE)).pixels;
  const inkRgb = rgbOf(ink);
  for (const [name, marks] of Object.entries(eyeMarks(drawing.eyes))) {
    const mask = rasterize(`${svgOpen(CHECK_SIZE)}<g fill="#fff">${marks}</g></svg>`).pixels;
    let off = 0, covered = 0, worst = Infinity;
    for (let k = 0; k < mask.length; k += 4) {
      if (mask[k + 3] < 128) continue;
      covered++;
      // White over black: red is how much visible paper there is, alpha how much of anything.
      if (visiblePaper[k] < 230 || visiblePaper[k + 3] < 250) { off++; continue; }
      const a = colors[k + 3] / 255;
      worst = Math.min(worst, contrast([0, 1, 2].map((c) => colors[k + c] / a), inkRgb));
    }
    if (!covered) fail(`The ${name} would not be visible. Place the eyes inside the drawing.`);
    if (off) fail(`The faceplate (a visible "paper" part) must cover the ${name}: 20 units above and 17 below eyes.y, 9 to each side. Move the eyes or enlarge the paper, and keep shell and accent parts off it.`);
    if (worst < MIN_EYE_CONTRAST) fail(`The faceplate under the ${name} is too dark for the eyes (contrast ${worst.toFixed(2)}:1, at least ${MIN_EYE_CONTRAST}:1 needed). Use a lighter "paper" fill.`);
  }
}

// Quality checks for new drawings only. Generous on purpose: organic and lopsided heads pass, and
// only a head that is clearly too small, cut off, off-center, without a shell, with a faceplate
// that melts into the shell, or with eyes crammed or pushed to one side is sent back.
const QUALITY = Object.freeze({
  size: 256,
  minSpan: 140, // the head's longer side, in units (the kit's heads span about 210 to 230)
  minArea: 0.12, // of the canvas (the kit's heads cover 31 to 45%)
  maxEdge: 8, // units of the outline allowed on the canvas's outermost line, per side
  maxOffset: { x: 32, y: 36 }, // of the head's box center from the canvas center
  minShell: 0.1, // of the head's visible area
  minShellContrast: 1.2, // shell against faceplate, unless their colors differ enough anyway
  minShellDistance: 48, // RGB distance that counts as different enough
  minGap: 0.2, // eye gap, as a share of the faceplate's width at eye level
  maxGap: 0.75,
  minBalance: 0.35, // the narrower side margin as a share of the wider one
  maxImbalance: 24, // units of difference always allowed between the side margins
  eyeBand: [0.2, 0.88], // eye height within the head's box, top to bottom
});
const ROLE_CODES = { shell: "#ff0000", accent: "#00ff00", paper: "#0000ff" };

/** Measures the drawn head on one role-coded and one colored raster. */
function measureQuality(drawing) {
  const S = QUALITY.size;
  const roles = rasterize(body(drawing, S, (part) => ROLE_CODES[part.role])).pixels;
  const colors = rasterize(body(drawing, S)).pixels;
  let x0 = S, x1 = -1, y0 = S, y1 = -1, area = 0;
  const edge = { left: 0, right: 0, top: 0, bottom: 0 };
  const sum = { shell: [0, 0, 0, 0], paper: [0, 0, 0, 0] };
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const k = (y * S + x) * 4;
    if (roles[k + 3] < 128) continue;
    area++;
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    if (x === 0) edge.left++;
    if (x === S - 1) edge.right++;
    if (y === 0) edge.top++;
    if (y === S - 1) edge.bottom++;
    if (roles[k + 3] < 250) continue;
    const role = roles[k] > 200 ? "shell" : roles[k + 2] > 200 ? "paper" : null;
    if (!role) continue;
    for (let c = 0; c < 3; c++) sum[role][c] += colors[k + c];
    sum[role][3]++;
  }
  const mean = (s) => (s[3] ? s.slice(0, 3).map((v) => v / s[3]) : null);
  // The faceplate on the eyes' row: from the left eye leftward and the right eye rightward, as far
  // as visible paper runs, so a separate paper patch elsewhere on the row does not count.
  const row = Math.min(S - 1, Math.round(drawing.eyes.y));
  const paperAt = (x) => x >= 0 && x < S && roles[(row * S + x) * 4 + 2] > 200 && roles[(row * S + x) * 4 + 3] > 250;
  let pl = Math.round(drawing.eyes.left), pr = Math.round(drawing.eyes.right);
  const plate = paperAt(pl) && paperAt(pr);
  while (paperAt(pl - 1)) pl--;
  while (paperAt(pr + 1)) pr++;
  return { box: area ? [x0, y0, x1 + 1, y1 + 1] : null, area: area / (S * S), edge, shell: sum.shell[3] / Math.max(area, 1), shellColor: mean(sum.shell), paperColor: mean(sum.paper), plate: plate ? [pl, pr + 1] : null };
}

/** Throws a fixable AvatarDrawingError when a new head is badly framed, has no clear shell, or misplaced eyes. */
function checkQuality(drawing) {
  const q = QUALITY, m = measureQuality(drawing);
  if (!m.box) fail("The drawing is empty. Draw a head that fills most of the 256-unit box.");
  const [x0, y0, x1, y1] = m.box;
  const side = Object.entries(m.edge).find(([, n]) => n > q.maxEdge)?.[0];
  if (side) fail(`The head is cut off at the ${side} edge. Keep the whole outline inside the box, a few units from each edge.`);
  if (Math.max(x1 - x0, y1 - y0) < q.minSpan || m.area < q.minArea) fail(`The head is too small (${x1 - x0} by ${y1 - y0} units). Make it span about 200 of the 256 units.`);
  const dx = (x0 + x1) / 2 - 128, dy = (y0 + y1) / 2 - 128;
  if (Math.abs(dx) > q.maxOffset.x || Math.abs(dy) > q.maxOffset.y) fail(`The head is off-center (its middle is ${Math.round(Math.abs(dx) > q.maxOffset.x ? Math.abs(dx) : Math.abs(dy))} units ${Math.abs(dx) > q.maxOffset.x ? (dx < 0 ? "left" : "right") : dy < 0 ? "up" : "down"}). Center it near 128, 128.`);
  if (m.shell < q.minShell || !m.shellColor) fail(`Too little shell shows (${Math.round(m.shell * 100)}% of the head). Leave a visible "shell" around the faceplate.`);
  if (m.paperColor) {
    const ratio = contrast(m.shellColor, m.paperColor);
    const distance = Math.hypot(...m.shellColor.map((c, i) => c - m.paperColor[i]));
    if (ratio < q.minShellContrast && distance < q.minShellDistance) fail(`The faceplate blends into the shell (contrast ${ratio.toFixed(2)}:1). Make the "shell" clearly darker or a different color than the "paper".`);
  }
  const { left, right, y } = drawing.eyes;
  const height = (y - y0) / Math.max(1, y1 - y0);
  if (height < q.eyeBand[0] || height > q.eyeBand[1]) fail(`The eyes sit too ${height < q.eyeBand[0] ? "high" : "low"} on the head. Put eyes.y in the middle of the faceplate, around the middle of the head.`);
  if (m.plate) {
    const [pl, pr] = m.plate, width = pr - pl, gap = (right - left) / width;
    if (gap < q.minGap) fail(`The eyes are too close together for the faceplate (${Math.round(right - left)} of ${width} units). Spread them to about 40% of its width.`);
    if (gap > q.maxGap) fail(`The eyes are too far apart for the faceplate (${Math.round(right - left)} of ${width} units). Bring them to about 40% of its width.`);
    const ml = left - pl, mr = pr - right;
    if (Math.min(ml, mr) < q.minBalance * Math.max(ml, mr) && Math.abs(ml - mr) > q.maxImbalance) fail(`The eyes are off to the ${ml < mr ? "left" : "right"} of the faceplate (${Math.round(ml)} units of faceplate to the left, ${Math.round(mr)} to the right). Center them on the faceplate.`);
  }
}

const premul = (pixels, n, c) => pixels[n * 4 + c] / 255;
const safe = (num, den) => (den > 1e-4 ? num / den : 0);
const clip = (x, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));

/** botkins-layers.py for one head: the five layers as straight RGBA, and the fitted own colors. */
function splitLayers(pics, count) {
  const planes = Object.fromEntries(LAYERS.map((layer) => [layer, new Uint8Array(count * 4)]));
  const peak = Object.fromEntries(LAYERS.map((layer) => [layer, 0]));
  const fit = ROLES.map(() => ({ num: [0, 0, 0], den: 0, sample: -1 }));
  const put = (layer, n, rgb, alpha) => {
    const plane = planes[layer];
    for (let c = 0; c < 3; c++) plane[n * 4 + c] = byte(clip(rgb[c]));
    plane[n * 4 + 3] = byte(clip(alpha));
    peak[layer] = Math.max(peak[layer], alpha);
  };
  for (let n = 0; n < count; n++) {
    const A = [0, 1, 2].map((c) => premul(pics.weights, n, c));
    const M = [0, 1, 2].map((c) => premul(pics.cover, n, c));
    const W = premul(pics.white, n, 0);
    const alpha = premul(pics.weights, n, 3);
    const roles = clip(M[0] + M[1] + M[2]);
    const mRest = clip(alpha - roles);
    const d = 1 - mRest;
    const sa = clip(safe(roles - A[0] - A[1] - A[2], d));
    const sc = Math.max(0, safe(W, d));
    const den = d * (1 - sa);
    const B = A.map((a) => clip(safe(a, den)));
    const xPaper = B[2];
    const xAccent = clip(safe(B[1], 1 - xPaper));
    const xShell = clip(safe(B[0], 1 - B[2] - B[1]));
    put("shell", n, [1, 1, 1], xShell);
    put("accent", n, [1, 1, 1], xAccent);
    put("paper", n, [1, 1, 1], xPaper);
    const gray = clip(safe(sc, sa));
    put("shade", n, [gray, gray, gray], sa);
    put("rest", n, [0, 1, 2].map((c) => safe(premul(pics.rest, n, c), mRest)), mRest);
    for (let r = 0; r < 3; r++) {
      if (M[r] <= 0.99) continue;
      const k = A[r] / M[r], off = W / M[r], f = fit[r];
      if (f.sample < 0) f.sample = n;
      f.den += k * k;
      for (let c = 0; c < 3; c++) f.num[c] += k * (premul(pics.own, n, c) / M[r] - off);
    }
  }
  // Black and white live entirely in shade. Check coverage, not tint, and keep both phone masks.
  if (fit[0].sample < 0) fail("The drawing must have a visible shell around the faceplate.");
  const kept = LAYERS.filter(layer => layer === "shade" || layer === "shell" || layer === "paper" || peak[layer] > 0.5 / 255);
  const own = fit.map(f => {
    if (f.sample < 0) return NO_ROLE_COLOR;
    if (!f.den) return hexOf([0, 1, 2].map(c => premul(pics.own, f.sample, c)));
    return hexOf(f.num.map((v) => v / Math.max(f.den, 1e-4)));
  });
  return { planes, kept, own };
}

/** Straight RGBA from resvg's premultiplied pixels. */
function unpremultiply(pixels) {
  const out = new Uint8Array(pixels.length);
  for (let k = 0; k < pixels.length; k += 4) {
    const a = pixels[k + 3];
    if (!a) continue;
    for (let c = 0; c < 3; c++) out[k + c] = Math.min(255, Math.round((pixels[k + c] * 255) / a));
    out[k + 3] = a;
  }
  return out;
}

function bounded(images) {
  let total = 0;
  for (const [name, data] of Object.entries(images)) {
    if (data.length > AVATAR_LIMITS.imageChars) fail(`The drawing's ${name} image is too detailed to send. Use fewer, simpler parts.`);
    total += data.length;
  }
  if (total > AVATAR_LIMITS.totalImageChars) fail("The drawing's images are too detailed to send. Use fewer, simpler parts.");
}

/**
 * Validates and compiles a drawing. `preview` is a PNG with the kit's eyes; `original` and `layers`
 * are lossless WebP without eyes, the way downloaded faces carry them. All images are plain base64.
 * Set `checkQuality` for a newly generated drawing to also refuse poor framing, a hidden or
 * indistinct shell and misplaced eyes. Saved drawings compile without it, exactly as before.
 */
export async function compileAvatarDrawing(value, { checkQuality: quality = false } = {}) {
  const drawing = validateAvatarDrawing(value);
  await rasterReady();
  const ink = KIT_INK;
  checkFace(drawing, ink);
  if (quality) checkQuality(drawing);
  const source = headSvg(drawing, ink);
  const preview = rasterize(source.replace('width="256" height="256"', `width="${PREVIEW_SIZE}" height="${PREVIEW_SIZE}"`), true).toString("base64");
  const originalPixels = rasterize(body(drawing, ORIGINAL_SIZE)).pixels;
  const original = (await encodeWebp(unpremultiply(originalPixels), ORIGINAL_SIZE, ORIGINAL_SIZE)).toString("base64");
  const pics = Object.fromEntries(Object.entries(CODES).map(([code, paint]) => [code, rasterize(body(drawing, LAYER_SIZE, (part) => paint(part.role, part.fill))).pixels]));
  const { planes, kept, own } = splitLayers(pics, LAYER_SIZE * LAYER_SIZE);
  const layers = {};
  for (const layer of kept) layers[layer] = (await encodeWebp(planes[layer], LAYER_SIZE, LAYER_SIZE)).toString("base64");
  bounded({ preview, original, ...layers });
  const shell = drawing.parts.find((part) => part.role === "shell").fill;
  return {
    drawing,
    source,
    geometry: { ...PLACEMENT, ...drawing.eyes },
    colors: { shell, ink, own: [...own, ink] },
    preview,
    original,
    layers,
  };
}
