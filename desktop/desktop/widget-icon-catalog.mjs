import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { normalizeArt, normalizePath } from "./widget-art.mjs";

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
export function applyWidgetIcon(widget, choice) {
  if (choice === null) {
    delete widget.icon;
    delete widget.iconPaths;
    return;
  }
  const { names, icons, paths } = library ??= phosphorCatalog();
  const name = names.get(choice.name);
  if (!name) {
    const matches = icons.filter(i => i.name.includes(choice.name) || i.tags.includes(choice.name)).slice(0, 6);
    throw new Error(`Unknown Phosphor icon.${matches.length ? ` Try ${matches.map(i => i.name).join(", ")}.` : " Choose a catalog name or omit icon."}`);
  }
  const art = widget.art;
  const ring = art?.layers.find(l => l.type === "ring");
  const position = choice.position ?? (ring ? "ring" : "right");
  if (position === "ring" && !ring) throw new Error("An icon in a ring needs a ring layer in art.");
  const weight = choice.weight ?? "duotone";
  const iconPaths = paths(name, weight);
  // Include the catalog paths in the existing scene limits without baking them into editable art.
  const layers = iconPaths.map(path => ({ type: "path", ...path, fill: choice.color ?? "#000000" }));
  normalizeArt({ ...art, layers: [...(art?.layers ?? []), ...layers] }, widget.kind);
  widget.icon = { ...choice, name, weight, position };
  widget.iconPaths = iconPaths;
}
