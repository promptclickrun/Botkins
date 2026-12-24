// Bakes the Phosphor catalog the host draws widget icons from (desktop/widget-icon-catalog.mjs).
// Run from the repository root with the desktop dependencies installed:
//   node rust/crates/bk-recipes/tests/generate-icons.mjs
// It writes data/phosphor.json.gz: icon names, aliases and tags, and for each weight the raw path data
// of each icon. The Rust side normalizes the paths when asked, as the JavaScript does.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, '../../../../desktop/desktop/widget-icon-catalog.mjs'));
const { icons, IconStyle } = require('@phosphor-icons/core');
const folder = join(dirname(require.resolve('@phosphor-icons/core')), '..', 'assets');
const weights = Object.values(IconStyle);
const paths = {};
for (const weight of weights) {
  paths[weight] = {};
  for (const { name } of icons) {
    const file = name + (weight === 'regular' ? '' : '-' + weight) + '.svg';
    const svg = readFileSync(join(folder, weight, file), 'utf8');
    const layers = [];
    const other = svg.replace(/<path d="([^"]+)"(?: opacity="([\d.]+)")?\s*\/>/g, (_, d, opacity) => {
      layers.push(opacity ? [d, Number(opacity)] : [d]);
      return '';
    });
    if (!layers.length || !/^<svg [^>]*viewBox="0 0 256 256"[^>]*><\/svg>$/.test(other.trim())) throw new Error(`Unsupported Phosphor asset: ${file}`);
    paths[weight][name] = layers;
  }
}
const catalog = { icons: icons.map(i => [i.name, i.alias?.name ?? null, i.tags]), weights, paths };
const out = gzipSync(Buffer.from(JSON.stringify(catalog)), { level: 9 });
writeFileSync(join(here, '../data/phosphor.json.gz'), out);
console.log(`${icons.length} icons, ${weights.length} weights, ${out.length} bytes`);
