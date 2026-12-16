import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { normalizePath } from "./widget-art.mjs";

// Each app can build independently. Resolve from that app's own package, never a global install.
export function phosphorCatalog(root = import.meta.url) {
  const require = createRequire(root);
  const { icons, IconStyle } = require("@phosphor-icons/core");
  const folder = join(dirname(require.resolve("@phosphor-icons/core")), "..", "assets");
  const names = new Map();
  for (const entry of icons) {
    names.set(entry.name, entry.name);
    if (entry.alias) names.set(entry.alias.name, entry.name);
  }
  const weights = Object.values(IconStyle);
  function paths(key, weight) {
    const name = names.get(key);
    if (!name || !weights.includes(weight)) return [];
    const file = name + (weight === "regular" ? "" : "-" + weight) + ".svg";
    const svg = readFileSync(join(folder, weight, file), "utf8");
    const layers = [];
    const other = svg.replace(/<path d="([^"]+)"(?: opacity="([\d.]+)")?\s*\/>/g, (_, d, opacity) => {
      layers.push({ d: normalizePath(d).d, ...(opacity && { opacity: Number(opacity) }) });
      return "";
    });
    if (!layers.length || !/^<svg [^>]*viewBox="0 0 256 256"[^>]*><\/svg>$/.test(other.trim())) throw new Error(`Unsupported Phosphor asset: ${file}`);
    return layers;
  }
  return { icons, names, paths, weights };
}

let library;
export function iconPaths(name, weight = "duotone") {
  return (library ??= phosphorCatalog()).paths(name, weight);
}

export function searchIcons(query) {
  const { names, icons } = library ??= phosphorCatalog();
  const needle = query.toLowerCase().trim().replace(/[ _]+/g, "-");
  const exact = names.get(needle);
  if (exact) return [exact];
  return icons.filter(({ name, tags, categories }) => name.includes(needle) || [...tags, ...categories].some(tag => tag.includes(needle))).map(i => i.name);
}
