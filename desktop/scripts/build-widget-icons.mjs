// npm prepare in either app. WidgetKit and Android receive the selected paths, never this library.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { phosphorCatalog } from "../desktop/widget-icon-catalog.mjs";

const root = resolve("package.json");
const { icons, weights, paths } = phosphorCatalog(root);
const license = readFileSync(join(dirname(createRequire(root).resolve("@phosphor-icons/core")), "..", "LICENSE"), "utf8");
const entries = icons.map(({ name, alias, categories, figma_category, tags }) => ({
  name, alias: alias?.name ?? "",
  keywords: [...categories, figma_category, ...tags.filter(tag => !tag.startsWith("*"))].join(" ").toLowerCase(),
  variants: weights.map(weight => paths(name, weight)),
}));
const output = fileURLToPath(new URL("../src/shared/generated/widget-icons.json", import.meta.url));
mkdirSync(dirname(output), { recursive: true });
const file = `${output}.${process.pid}`;
writeFileSync(file, JSON.stringify({ license, weights, entries }));
renameSync(file, output);
console.log(`Phosphor: ${icons.length} icons in ${weights.length} weights`);
