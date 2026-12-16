// One short-lived worker per design or data refresh. Text shaping, rasterization
// and the pixel checks never run on the workspace or Link event loop.
import { parentPort, workerData } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import { compileWidget } from './widget-tree.mjs';
import { drawingSvg } from './widget-drawing.mjs';
import { widgetBoxes } from './widget-geometry.mjs';
import { fontBuffers } from './widget-type.mjs';
import { modes } from './widget-marks.mjs';
import { fail } from './widget-bindings.mjs';

const font = { fontBuffers, defaultFontFamily: 'Open Sans', sansSerifFamily: 'Open Sans', serifFamily: 'Lora', monospaceFamily: 'Open Sans' };
function render(svg, pixels = false) {
  const renderer = new Resvg(svg, { font });
  try {
    const image = renderer.render();
    try { return pixels ? image.pixels : Buffer.from(image.asPng()).toString('base64'); }
    finally { image.free(); }
  } finally { renderer.free(); }
}

const linear = Array.from({ length: 256 }, (_, n) => n <= 10 ? n / 3294.6 : ((n / 255 + .055) / 1.055) ** 2.4);
const luminance = (r, g, b) => .2126 * linear[r] + .7152 * linear[g] + .0722 * linear[b];

// Inspect the actual composited background, including translucent marks,
// gradients, images and ZStack siblings, rather than just the root palette.
function checkContrast(face, labels, mode) {
  const { width, height } = face;
  const surface = { ...face, layers: face.layers.filter(l => l.type !== 'text' && l.type !== 'action') };
  const bg = render(drawingSvg(surface, mode), true);
  if (bg.length !== width * height * 4) fail('preview', 'unexpected drawing dimensions');
  for (const { layer, path } of labels) {
    const { x, y, w, h, rotation = 0, fill, opacity = 1 } = layer;
    const rgb = Buffer.from((typeof fill === 'string' ? fill : fill[mode]).slice(1), 'hex');
    const cos = Math.cos(rotation * Math.PI / 180), sin = Math.sin(rotation * Math.PI / 180);
    for (let j = -h * .35; j <= h * .35; j++) for (let i = -w * .48; i <= w * .48; i++) {
      const px = Math.floor(x + w / 2 + i * cos - j * sin), py = Math.floor(y + h / 2 + i * sin + j * cos);
      const k = (py * width + px) * 4;
      const mixed = c => Math.round(bg[k + c] * (1 - opacity) + rgb[c] * opacity);
      const a = luminance(bg[k], bg[k + 1], bg[k + 2]);
      const b = luminance(mixed(0), mixed(1), mixed(2));
      const ratio = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
      if (!(ratio >= 4.5)) fail(path, `${mode} contrast ${ratio.toFixed(2)}:1 at ${px},${py}; use at least 4.5:1 or move the mark behind the text`);
    }
  }
}

// Three images keep every family in the most recent model context even when
// older proofs are evicted. The SVG comes from the actual chat renderer.
function sheet(faces, mode) {
  const positions = { small: [16, 36], medium: [192, 36], large: [16, 236], extraLarge: [16, 616], tall: [732, 36] };
  const pieces = [];
  for (const [size, [x, y]] of Object.entries(positions)) {
    const face = faces[size] ?? faces.large;
    const [width, height] = widgetBoxes[size];
    const png = render(drawingSvg(face, mode, { width, height }));
    pieces.push(`<text x="${x}" y="${y - 9}" fill="#fff" font-size="14">${size} / ${mode}${faces[size] ? '' : ' (large fallback)'}</text>`,
      `<image x="${x}" y="${y}" width="${width}" height="${height}" xlink:href="data:image/png;base64,${png}"/>`);
  }
  return render(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1088" height="972"><rect width="1088" height="972" fill="#353943"/>${pieces.join('')}</svg>`);
}

try {
  const { drawing, text, items } = compileWidget(workerData.layout, workerData.data);
  await initWasm(readFileSync(createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm')));
  for (const [family, face] of Object.entries(drawing.faces)) for (const mode of modes) checkContrast(face, text[family], mode);
  const images = workerData.preview ? modes.map(mode => ({ type: 'image', mimeType: 'image/png', data: sheet(drawing.faces, mode) })) : [];
  parentPort.postMessage({ drawing, items, images });
} catch (error) {
  parentPort.postMessage({ error: error.message || 'Could not check the widget drawing.' });
}
