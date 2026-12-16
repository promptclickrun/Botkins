// Lower charts, progress and icons to the same small path vocabulary as widget
// artwork. A new composition needs no new native branch for the subject matter.
import { normalizePath } from './widget-art.mjs';
import { phosphorCatalog } from './widget-icon-catalog.mjs';
import { choice, fail, number, object } from './widget-bindings.mjs';
import { inflateSync, crc32 } from 'node:zlib';

export const modes = ['light', 'dark', 'tinted'];
export function color(value, path) {
  function solid(c) {
    if (typeof c !== 'string' || !/^#[a-f\d]{6}$/i.test(c)) fail(path, 'use a #rrggbb color or {light, dark, tinted} colors');
  }
  if (typeof value === 'string') solid(value);
  else {
    object(value, path, modes);
    for (const mode of modes) solid(value[mode]);
  }
  return value;
}
export function paint(value, path) {
  if (!Array.isArray(value?.colors)) return color(value, path);
  object(value, path, ['colors', 'angle']);
  if (value.colors.length < 2 || value.colors.length > 4) fail(path, 'use two to four gradient colors');
  return { colors: value.colors.map(c => color(c, path)), angle: number(value.angle ?? 90, `${path}.angle`, 0, 360) };
}

const round = n => Math.round(n * 100) / 100;
function scaled(d, w, h, unit) {
  let i = 0;
  return d.split(' ').map(t => Number.isFinite(Number(t)) ? round(Number(t) / unit * (i++ % 2 ? h : w)) : t).join(' ');
}

function pathMark(node, box, ink) {
  const { path, d, stroke, shape } = node;
  choice(shape, `${path}.shape`, ['circle', 'rect', 'roundedRect', 'capsule', 'path']);
  const fill = node.fill == null && stroke != null ? undefined : paint(node.fill ?? ink, `${path}.fill`);
  const radius = shape === 'capsule' ? Math.min(box.w, box.h) / 2 : node.cornerRadius ?? (shape === 'roundedRect' ? 8 : 0);
  if (shape !== 'path') {
    if (stroke != null || node.strokeWidth != null || d != null) fail(path, 'use d and stroke only with shape path');
    return { ...box, type: shape === 'circle' ? 'circle' : 'rect', radius, fill };
  }
  const normalized = normalizePath(d, `${path}.d`);
  if (normalized.d.split(' ').some(t => Number(t) < 0 || Number(t) > 100)) fail(`${path}.d`, 'keep the path and control points in the 0 to 100 box');
  if (!/[LCQ]/.test(normalized.d)) fail(`${path}.d`, 'draw a line or curve after the initial move');
  return { ...box, type: 'path', d: scaled(normalized.d, box.w, box.h, 100), ...(fill && { fill }),
    ...(stroke != null && { stroke: color(stroke, `${path}.stroke`), strokeWidth: number(node.strokeWidth ?? 2, `${path}.strokeWidth`, .25, 40) }) };
}

let catalog;
function icon(node, box, ink) {
  const { path, name, symbol } = node;
  const weight = node.weight ?? 'regular';
  const { paths, weights } = catalog ??= phosphorCatalog();
  choice(weight, `${path}.weight`, weights);
  if (symbol != null && (typeof symbol !== 'string' || !/^[a-z0-9.]{1,80}$/.test(symbol))) fail(`${path}.symbol`, 'use an SF Symbol name');
  const parts = typeof name === 'string' ? paths(name, weight) : [];
  if (!parts.length) fail(`${path}.name`, 'choose a Phosphor icon name, including as a fallback for SF Symbols');
  const side = Math.min(box.w, box.h);
  const square = { x: box.x + (box.w - side) / 2, y: box.y + (box.h - side) / 2, w: side, h: side };
  const layers = parts.map(({ d, opacity }) => ({ ...square, type: 'path', fill: ink, d: scaled(d, side, side, 256), ...(opacity && { opacity }) }));
  return symbol ? [{ ...square, type: 'path', fill: ink, symbol, d: layers.map(l => l.d).join(' ') }] : layers;
}

function gauge(node, box, ink) {
  const { path, type } = node;
  const max = number(node.max ?? 100, `${path}.max`, .001, Number.MAX_SAFE_INTEGER);
  const share = Math.min(1, number(node.value, `${path}.value`, 0, Number.MAX_SAFE_INTEGER) / max);
  const span = Math.min(box.w, box.h);
  const thickness = number(node.thickness ?? (type === 'Bar' ? Math.min(9, span) : span * .095), `${path}.thickness`, .25, type === 'Bar' ? span : span / 2);
  const fill = paint(node.fill ?? ink, `${path}.fill`);
  const track = node.track == null ? { fill, opacity: .16 } : { fill: color(node.track, `${path}.track`) };
  if (type === 'Bar') {
    const bar = { ...box, type: 'rect', radius: thickness / 2, y: box.y + (box.h - thickness) / 2, h: thickness };
    return [{ ...bar, ...track }, ...(share ? [{ ...bar, fill, w: box.w * share }] : [])];
  }
  // A filled annular sector also supports a gradient. Do not synthesize an
  // epsilon arc for zero, or let the coincident endpoints erase a full ring.
  const ring = fraction => {
    const r = span / 2, inner = r - thickness;
    const point = (a, radius) => `${round(r + radius * Math.sin(a))} ${round(r - radius * Math.cos(a))}`;
    const a = fraction * Math.PI * 2;
    const stops = [0, ...[.5, 1, 1.5].map(n => n * Math.PI).filter(n => n < a), a];
    // Split at the extrema, so both tangents and all controls stay local.
    const arc = (radius, angles) => angles.slice(1).map((end, i) => {
      const start = angles[i], k = 4 / 3 * Math.tan((end - start) / 4);
      const control = (t, sign) => `${round(r + radius * (Math.sin(t) + sign * k * Math.cos(t)))} ${round(r - radius * (Math.cos(t) - sign * k * Math.sin(t)))}`;
      return `C ${control(start, 1)} ${control(end, -1)} ${point(end, radius)}`;
    }).join(' ');
    const d = `M ${point(0, r)} ${arc(r, stops)} L ${point(a, inner)}${inner ? ' ' + arc(inner, stops.reverse()) : ''} Z`;
    return { x: box.x + (box.w - span) / 2, y: box.y + (box.h - span) / 2, w: span, h: span, type: 'path', d };
  };
  return [{ ...ring(1), ...track }, ...(share ? [{ ...ring(share), fill }] : [])];
}

function plot(node, box, ink) {
  const { path, values, style } = node;
  choice(style, `${path}.style`, ['line', 'area', 'bar']);
  if (!Array.isArray(values) || values.length < 2 || values.length > 40 || values.some(v => !Number.isFinite(v) || Math.abs(v) > Number.MAX_SAFE_INTEGER))
    fail(`${path}.values`, 'use 2 to 40 finite numbers');
  const fill = color(node.fill ?? ink, `${path}.fill`);
  const strokeWidth = number(node.thickness ?? 2, `${path}.thickness`, .25, Math.min(24, box.w, box.h));
  const bar = style === 'bar';
  const low = Math.min(...values, bar ? 0 : Infinity), high = Math.max(...values, bar ? 0 : -Infinity);
  const y = v => high === low ? box.h / 2 : strokeWidth / 2 + (box.h - strokeWidth) * (high - v) / (high - low);
  if (bar) {
    const pitch = box.w / values.length;
    return values.map((v, i) => ({ type: 'rect', fill, radius: Math.min(2, pitch * .2), x: box.x + (i + .12) * pitch, w: pitch * .76,
      y: box.y + Math.min(y(0), y(v)), h: Math.max(.1, Math.abs(y(0) - y(v))) }));
  }
  const d = values.map((v, i) => `${i ? 'L' : 'M'} ${round(strokeWidth / 2 + i * (box.w - strokeWidth) / (values.length - 1))} ${round(y(v))}`).join(' ');
  const line = { ...box, type: 'path', d, stroke: fill, strokeWidth };
  return style === 'area' ? [{ ...box, type: 'path', fill, opacity: .2, d: `${d} L ${round(box.w - strokeWidth / 2)} ${box.h} L ${round(strokeWidth / 2)} ${box.h} Z` }, line] : [line];
}

// Only small, self-contained PNGs. Check dimensions and bound inflation before
// any of the system codecs sees a picture. No animated frames or embedded profiles.
function image({ src, path, label }, box) {
  const bad = () => fail(`${path}.src`, 'use a static PNG data URI up to 12 KiB and 256×256');
  if (typeof src !== 'string' || !/^data:image\/png;base64,[\w+/]+={0,2}$/.test(src)) bad();
  const bytes = Buffer.from(src.slice(22), 'base64');
  if (bytes.toString('base64') !== src.slice(22)) bad();
  if (bytes.length > 12288 || bytes.length < 45 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') bad();
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[bytes[25]];
  if (!width || !height || width > 256 || height > 256 || bytes[26] || bytes[27] || bytes[28] || !channels ||
      !(bytes[25] === 3 ? [1, 2, 4, 8] : bytes[25] === 0 ? [1, 2, 4, 8, 16] : [8, 16]).includes(bytes[24])) bad();
  const parts = [];
  let end = false;
  for (let i = 8; i < bytes.length;) {
    if (end || i + 12 > bytes.length) bad();
    const length = bytes.readUInt32BE(i), next = i + 12 + length, type = bytes.toString('latin1', i + 4, i + 8);
    if (next > bytes.length || crc32(bytes.subarray(i + 4, next - 4)) !== bytes.readUInt32BE(next - 4)) bad();
    if (i === 8 ? type !== 'IHDR' || length !== 13 : !['PLTE', 'tRNS', 'IDAT', 'IEND', 'sRGB', 'gAMA', 'pHYs', 'cHRM'].includes(type)) bad();
    if (type === 'IDAT') parts.push(bytes.subarray(i + 8, next - 4));
    end = type === 'IEND' && length === 0;
    i = next;
  }
  if (!end || !parts.length) bad();
  const stride = Math.ceil(width * channels * bytes[24] / 8) + 1;
  let pixels;
  try { pixels = inflateSync(Buffer.concat(parts), { maxOutputLength: stride * height }); } catch { bad(); }
  if (pixels.length !== stride * height) bad();
  for (let y = 0; y < height; y++) if (pixels[y * stride] > 4) bad();
  return { ...box, type: 'image', src, label: accessibleLabel(label, path) };
}

export function accessibleLabel(label, path) {
  if (typeof label !== 'string' || !label.trim() || label.length > 80) fail(`${path}.label`, 'supply a short accessible label');
  return label;
}
export function marks(node, box, ink, horizontalParent) {
  switch (node.type) {
    case 'Icon': return icon(node, box, ink);
    case 'Image': return [image(node, box)];
    case 'Shape': return [pathMark(node, box, ink)];
    case 'Ring': case 'Gauge': case 'Bar': return gauge(node, box, ink);
    case 'Chart': return plot(node, box, ink);
    case 'Divider': {
      const thickness = number(node.thickness ?? 1, `${node.path}.thickness`, .1, horizontalParent ? box.w : box.h);
      return [{ ...box, type: 'rect', fill: ink, ...(horizontalParent ? { x: box.x + (box.w - thickness) / 2, w: thickness } : { y: box.y + (box.h - thickness) / 2, h: thickness }) }];
    }
    case 'Spacer': return [];
    default: fail(node.path, 'expected a drawing primitive');
  }
}
