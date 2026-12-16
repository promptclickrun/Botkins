// Pure drawing math. Both clients get this module from build-widget-icons.mjs.
// The host checks the same coordinates and reserve that the phone will serialize.
export const widgetBoxes = { small: [160, 160], medium: [340, 160], large: [340, 340], extraLarge: [700, 340], tall: [340, 700] };

export function artLayout(art, w, h) {
  const [bw, bh] = art.box;
  // A reserved subject must not grow into the text column when the launcher changes aspect ratio.
  const sx = w / bw, sy = h / bh;
  const side = art.reserve?.side;
  const protect = (side === "left" || side === "right") ? sy > sx : (side === "top" || side === "bottom") && sx > sy;
  const scale = art.fit === "contain" || protect ? Math.min(sx, sy) : Math.max(sx, sy);
  const anchor = protect ? side : art.anchor;
  const sw = bw * scale, sh = bh * scale;
  const x = anchor === "left" ? 0 : anchor === "right" ? w - sw : (w - sw) / 2;
  const y = anchor === "top" ? 0 : anchor === "bottom" ? h - sh : (h - sh) / 2;
  return { scale, x, y };
}

export function sceneForSize(art, family) {
  if (!art) return undefined;
  const { small, medium, large, extraLarge, tall, ...base } = art;
  const selected = { small, medium, large, extraLarge, tall }[family] ?? base;
  return selected.layers.length || selected.background || selected.palette ? selected : undefined;
}

export function placedArtwork(art, icon, iconPaths, family, accent) {
  art = sceneForSize(art, family);
  const [w, h] = widgetBoxes[family] ?? widgetBoxes.medium;
  const side = icon.position === "left" ? "left" : icon.position === "right" ? "right" : art?.reserve?.side ?? "right";
  const vertical = side === "top" || side === "bottom";
  const ring = icon.position === "ring" && art?.layers.find(l => l.type === "ring");
  // Fit the full scene before placing a glyph. Cover on a wide box clips side artwork on squares.
  const scene = art ? { ...art, fit: "contain", anchor: art.reserve?.side ?? (ring ? art.anchor : side) }
    : { box: [w, h], anchor: side, fit: "contain", layers: [] };
  const { x, y, scale } = artLayout(scene, w, h);
  const extent = vertical ? h : w;
  const width = Math.min(icon.size ?? 64, extent * 0.25, family === "small" ? 40 : 96);
  const inset = width / 2 + 10;
  const cx = ring ? ring.cx : ((vertical ? w / 2 : side === "left" ? inset : w - inset) - x) / scale;
  const cy = ring ? ring.cy : ((!vertical ? h / 2 : side === "top" ? inset : h - inset) - y) / scale;
  const size = ring ? Math.min((icon.size ?? 48) / scale, ring.r * 1.2) : width / scale;
  const fill = icon.color ?? art?.palette?.accent ?? accent;
  // Absolute MLQCZ commands alternate x and y in a 256-unit square.
  const paths = iconPaths.map(({ d, opacity }) => {
    let i = 0;
    const path = d.split(" ").map(token => {
      const n = Number(token);
      if (!Number.isFinite(n)) return token;
      return Math.round(((i++ % 2 ? cy : cx) + (n - 128) * size / 256) * 100) / 100;
    }).join(" ");
    return { type: "path", d: path, fill, opacity };
  });
  const reserve = ring ? scene.reserve ?? {
    side: x + cx * scale < w / 2 ? "left" : "right", fraction: 0.4,
  } : { side, fraction: Math.max((width + 14) / extent, scene.reserve?.side === side ? scene.reserve.fraction : 0) };
  return { ...scene, reserve, layers: [...scene.layers, ...paths] };
}
