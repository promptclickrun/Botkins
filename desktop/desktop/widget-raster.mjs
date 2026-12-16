// Only the compiler worker imports this on the host. Initialize once per worker
// so synchronous compilation and the PNG sheets use the same rasterizer.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import { fail } from './widget-bindings.mjs';
import { drawingSvg, modeColor } from './widget-drawing.mjs';
import { widgetBoxes } from './widget-geometry.mjs';
import { modes } from './widget-marks.mjs';
import { fontBuffers } from './widget-type.mjs';

await initWasm(readFileSync(createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm')));
const font = { fontBuffers, defaultFontFamily: 'Open Sans', sansSerifFamily: 'Open Sans', serifFamily: 'Lora', monospaceFamily: 'Open Sans' };

export function render(svg, pixels = false) {
  // Pixel passes never contain text. Avoid loading the fonts for each one.
  const renderer = new Resvg(svg, pixels ? {} : { font });
  try {
    const image = renderer.render();
    try { return pixels ? image.pixels : Buffer.from(image.asPng()).toString('base64'); }
    finally { image.free(); }
  } finally { renderer.free(); }
}

const linear = Array.from({ length: 256 }, (_, n) => n <= 10 ? n / 3294.6 : ((n / 255 + .055) / 1.055) ** 2.4);
const luminance = (r, g, b) => .2126 * linear[r] + .7152 * linear[g] + .0722 * linear[b];

// Find the top mark that really paints this pixel. Suffix alpha is monotonic:
// once we pass that mark, every remaining layer is transparent here. At most
// eight extra passes on failure, none on success, even with 160 layers.
function paintedLayer(surface, mode, size, k) {
  let lo = 0, hi = surface.layers.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const suffix = { ...surface, layers: surface.layers.slice(mid) };
    const mask = render(drawingSvg(suffix, mode, { ...size, transparent: true }), true);
    if (mask[k + 3]) lo = mid + 1;
    else hi = mid;
  }
  return surface.layers[lo - 1];
}

// Test pixel centers inside the full typeset line, including the margin for
// native fonts, not the larger axis-aligned box of a rotated label. Mix the
// specified ink, not antialiased glyph edges.
function weakestPixel(bg, width, height, { layer, bounds }, mode, dx, dy) {
  const { x, y, w, h, rotation = 0, fill, opacity = 1 } = layer;
  const rgb = Buffer.from(modeColor(fill, mode).slice(1), 'hex');
  const cos = Math.cos(rotation * Math.PI / 180), sin = Math.sin(rotation * Math.PI / 180);
  const left = Math.max(0, Math.floor(bounds.x + dx)), top = Math.max(0, Math.floor(bounds.y + dy));
  const right = Math.min(width, bounds.x + dx + bounds.w), bottom = Math.min(height, bounds.y + dy + bounds.h);
  let worst;
  for (let py = top; py < bottom; py++) for (let px = left; px < right; px++) {
    const u = px + .5 - dx - x - w / 2, v = py + .5 - dy - y - h / 2;
    if (Math.abs(u * cos + v * sin) > w / 2 || Math.abs(v * cos - u * sin) > h / 2) continue;
    const k = (py * width + px) * 4;
    const mixed = c => Math.round(bg[k + c] * (1 - opacity) + rgb[c] * opacity);
    const a = luminance(bg[k], bg[k + 1], bg[k + 2]);
    const b = luminance(mixed(0), mixed(1), mixed(2));
    const ratio = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
    if (!worst || ratio < worst.ratio) worst = { ratio, px, py, k };
  }
  return worst;
}

// A structurally valid but unreadable face can be shown privately to its
// designer. Keep it off the successful drawing and refresh paths.
export class WidgetContrastError extends Error {
  #faces;
  constructor(message, faces) { super(message); this.#faces = faces; }
  get faces() { return this.#faces; }
}

export function checkContrast(faces, text, sources) {
  for (const [family, [width, height]] of Object.entries(widgetBoxes)) {
    const fallback = !faces[family];
    // Omitted iPad faces center the 340-square large drawing at 1:1. Only a
    // gradient on the full canvas changes the backdrop when it is letterboxed.
    if (fallback && (!['extraLarge', 'tall'].includes(family) || !faces.large?.background.colors)) continue;
    const source = fallback ? 'large' : family, face = faces[source];
    const dx = (width - face.width) / 2, dy = (height - face.height) / 2;
    // compose() places all decoration below every line and forbids overlapping
    // text. The same single composite is therefore valid for all lines here.
    const surface = { ...face, layers: face.layers.filter(l => l.type !== 'text' && l.type !== 'action') };
    for (const mode of modes) {
      const bg = render(drawingSvg(surface, mode, { width, height }), true);
      if (bg.length !== width * height * 4) fail('preview', 'unexpected drawing dimensions');
      for (const label of text[source]) {
        const { path, layer } = label;
        const minimum = layer.fontSize >= 18 || (layer.fontSize >= 14 && layer.weight >= 700) ? 3 : 4.5;
        const pixel = weakestPixel(bg, width, height, label, mode, dx, dy);
        if (!pixel) fail(path, 'use visible text with a measurable width');
        if (pixel.ratio >= minimum) continue;
        const mark = paintedLayer(surface, mode, { width, height }, pixel.k);
        const behind = sources.get(mark) ?? `${source}.background`;
        const name = JSON.stringify(Array.from(layer.text).slice(0, 60).join(''));
        // Never round a near miss up to the required ratio in the diagnostic.
        const ratio = (Math.floor(pixel.ratio * 100) / 100).toFixed(2);
        const color = Buffer.from(bg.subarray(pixel.k, pixel.k + 3)).toString('hex');
        const size = fallback ? ` (${family} fallback)` : '';
        throw new WidgetContrastError(`Widget ${path}${size}: ${mode} contrast ${ratio}:1 for ${name} over ${behind}, #${color} at ${pixel.px},${pixel.py}. ` +
          `Use at least ${minimum}:1. Change the foreground or background, or move the artwork clear of the text.`, faces);
      }
    }
  }
}
