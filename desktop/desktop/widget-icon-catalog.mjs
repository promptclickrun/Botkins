import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { ART_LIMITS, normalizeArt, normalizePath } from "./widget-art.mjs";
import { placedArtwork, widgetBoxes } from "./widget-geometry.mjs";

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

// Stock accents are all six-digit colors. Keep paths separate from the editable art.
export function checkPlacedIcon({ art, icon, iconPaths, kind }) {
  // A single saved entry can be placed at any supported size without another save.
  for (const size of Object.keys(widgetBoxes)) {
    const scene = placedArtwork(art, icon, iconPaths, size, "#000000");
    normalizeArt(scene, kind);
    // normalizeArt rounds reserve.fraction; snapshots serialize the full-precision value.
    if (Buffer.byteLength(JSON.stringify(scene)) > ART_LIMITS.bytes) throw new Error("Widget art: keep the art and icon under 12 KB.");
  }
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
  const ring = [art, ...Object.keys(widgetBoxes).map(size => art?.[size])].some(s => s?.layers.some(l => l.type === "ring"));
  const position = choice.position ?? (ring ? "ring" : "right");
  if (position === "ring" && !ring) throw new Error("An icon in a ring needs a ring layer in art.");
  const weight = choice.weight ?? "duotone";
  const iconPaths = paths(name, weight);
  const icon = { ...choice, name, weight, position };
  checkPlacedIcon({ ...widget, icon, iconPaths });
  widget.icon = icon;
  widget.iconPaths = iconPaths;
}
