// Measure with the same local fonts the PNG proof uses. No browser, native
// dependency or access to the person's font library, including on Terminal Host.
import { readFileSync } from 'node:fs';
import { create } from 'fontkit';
import { choice, fail, number, object } from './widget-bindings.mjs';

const families = ['OpenSans-Regular', 'OpenSans-Bold', 'Lora-Regular', 'Lora-Bold'];
export const fontBuffers = families.map(name => readFileSync(new URL(`../src/fonts/${name}.ttf`, import.meta.url)));
const fonts = fontBuffers.map(b => create(b));

export function textStyle({ text, path, lineLimit = 1, minimumScale = .8, font: supplied }) {
  if (typeof text !== 'string' || !text.trim() || text.length > 320) fail(`${path}.text`, 'use 1 to 320 visible characters');
  const font = object(supplied ?? {}, `${path}.font`, ['size', 'weight', 'monospacedDigits', 'design']);
  const weight = choice(font.weight ?? 400, `${path}.font.weight`, [400, 500, 600, 700, 800, 900]);
  const design = choice(font.design ?? 'default', `${path}.font.design`, ['default', 'rounded', 'serif', 'monospaced']);
  const digits = choice(font.monospacedDigits ?? false, `${path}.font.monospacedDigits`, [true, false]);
  const size = number(font.size ?? 14, `${path}.font.size`, 9, 160);
  number(minimumScale, `${path}.minimumScale`, .5, 1);
  number(lineLimit, `${path}.lineLimit`, 1, 6, true);
  return { weight, design, digits, size, lineLimit, minimumScale };
}

export function typeset(node, box, foreground, alignment) {
  const { text, path } = node;
  const { weight, design, digits, size, lineLimit, minimumScale } = textStyle(node);
  const face = fonts[(design === 'serif' ? 2 : 0) + (weight >= 600 ? 1 : 0)];
  const widths = new Map();
  function em(word) {
    if (!widths.has(word)) {
      const run = face.layout(word, digits ? ['tnum'] : []);
      const advance = run.positions.reduce((n, p, i) => n + (run.glyphs[i].id ? p.xAdvance / face.unitsPerEm : 1), 0);
      // Reserve room for native system-font differences and missing glyphs.
      widths.set(word, 1.035 * Math.max(advance, design === 'monospaced' ? Array.from(word).length * .63 : 0));
    }
    return widths.get(word);
  }
  const words = text.trim().split(/\s+/);
  function trySize(pt) {
    const lines = [];
    let used = 0;
    for (const word of words) {
      const width = em(word) * pt;
      if (width > box.w) return;
      if (!lines.length || used + em(' ') * pt + width > box.w) {
        if (lines.length === lineLimit) return;
        lines.push(word);
        used = width;
      } else {
        lines[lines.length - 1] += ' ' + word;
        used += em(' ') * pt + width;
      }
    }
    const h = pt * 1.2;
    if (h * lines.length > box.h + .001) return;
    return lines.map((line, i) => {
      const w = em(line) * pt;
      const x = box.x + (box.w - w) * ({ leading: 0, center: .5, trailing: 1 })[alignment];
      const y = box.y + (box.h - h * lines.length) / 2 + i * h;
      return { type: 'text', x, y, w, h, text: line, fill: foreground, fontSize: pt, weight, design, align: alignment,
        ...(digits && { monospacedDigits: true }) };
    });
  }
  const full = trySize(size);
  if (full) return full;
  let lo = Math.max(9, size * minimumScale), hi = size, best = trySize(lo);
  if (!best) fail(path, `text cannot fit ${Math.round(box.w)}×${Math.round(box.h)} at ${lo.toFixed(1)} pt; shorten text, enlarge the frame or allow more lines`);
  while (hi - lo > .1) {
    const mid = (lo + hi) / 2;
    const lines = trySize(mid);
    if (lines) { best = lines; lo = mid; } else hi = mid;
  }
  return best;
}
