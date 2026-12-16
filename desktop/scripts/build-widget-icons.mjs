// npm prepare in either app. WidgetKit and Android receive the selected paths, never this library.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { phosphorCatalog } from "../desktop/widget-icon-catalog.mjs";

const root = resolve("package.json");
const { icons, weights, paths } = phosphorCatalog(root);
const license = ["@phosphor-icons/core", "fflate"].map(name => {
  const file = join(dirname(createRequire(root).resolve(name)), "..", "LICENSE");
  return `${name}\n${readFileSync(file, "utf8").trim()}`;
}).join("\n\n");
const entries = icons.map(({ name, alias, categories, figma_category, tags }) => ({
  name, alias: alias?.name ?? "",
  keywords: [...categories, figma_category, ...tags.filter(tag => !tag.startsWith("*"))].join(" ").toLowerCase(),
}));
// The phone's JS bundle includes every dynamic import. Inflate only the visible rows.
const blockSize = 16;
const blocks = [];
for (let start = 0; start < entries.length; start += blockSize) {
  const group = entries.slice(start, start + blockSize).map(({ name }) => weights.map(weight => paths(name, weight)));
  blocks.push(deflateRawSync(JSON.stringify(group), { level: 9 }).toString("base64"));
}
const output = fileURLToPath(new URL("../src/shared/generated/widget-icons.json", import.meta.url));
mkdirSync(dirname(output), { recursive: true });
// Phone and desktop installs can run concurrently. Never expose a partial module.
function publish(file, contents) {
  const temp = `${file}.${process.pid}`;
  writeFileSync(temp, contents);
  renameSync(temp, file);
}
// Pure drawing modules. widget-drawing.mjs imports ./widget-geometry.mjs, so both stay siblings.
for (const name of ["widget-geometry.mjs", "widget-drawing.mjs"]) {
  publish(join(dirname(output), name), readFileSync(new URL(`../desktop/${name}`, import.meta.url)));
}
publish(output, JSON.stringify({ license, weights, entries, blockSize, blocks }));
console.log(`Phosphor: ${icons.length} icons in ${weights.length} weights`);
