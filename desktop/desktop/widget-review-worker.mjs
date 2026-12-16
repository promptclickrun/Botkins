// One short-lived worker per design or data refresh. Text shaping, rasterization
// and the pixel checks never run on the workspace or Link event loop.
import { parentPort, workerData } from 'node:worker_threads';
import { compileWidget } from './widget-tree.mjs';
import { drawingSvg } from './widget-drawing.mjs';
import { widgetBoxes } from './widget-geometry.mjs';
import { render, WidgetContrastError } from './widget-raster.mjs';
import { modes } from './widget-marks.mjs';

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

function proofs(faces) {
  return workerData.preview ? modes.map(mode => ({ type: 'image', mimeType: 'image/png', data: sheet(faces, mode) })) : [];
}

try {
  const { drawing, items } = compileWidget(workerData.layout, workerData.data);
  parentPort.postMessage({ drawing, items, images: proofs(drawing.faces) });
} catch (error) {
  const images = error instanceof WidgetContrastError ? proofs(error.faces) : [];
  parentPort.postMessage({ error: error.message || 'Could not check the widget drawing.', images });
}
