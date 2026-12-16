// Pure drawing math. Both clients get this module from build-widget-icons.mjs.
// The host checks the same coordinates and reserve that the phone will serialize.
export function artLayout(art, w, h) {
  const [bw, bh] = art.box;
  const scale = art.fit === "contain" ? Math.min(w / bw, h / bh) : Math.max(w / bw, h / bh);
  const sw = bw * scale, sh = bh * scale;
  const x = art.anchor === "left" ? 0 : art.anchor === "right" ? w - sw : (w - sw) / 2;
  const y = art.anchor === "top" ? 0 : art.anchor === "bottom" ? h - sh : (h - sh) / 2;
  return { scale, x, y };
}

export function placedArtwork(art, icon, iconPaths, family, accent) {
  const w = family === "small" ? 160 : 340;
  const h = family === "large" ? 340 : 160;
  const side = icon.position === "left" ? "left" : "right";
  const ring = icon.position === "ring" && art?.layers.find(l => l.type === "ring");
  // On square widgets a wide cover scene would crop the ring into the text column.
  const scene = ring ? { ...art, fit: "contain", anchor: art.reserve?.side ?? art.anchor }
    : art ?? { box: [w, h], anchor: side, fit: "contain", layers: [] };
  const { x, y, scale } = artLayout(scene, w, h);
  const width = Math.min(icon.size ?? 64, w * 0.25);
  const inset = width / 2 + 10;
  const cx = ring ? ring.cx : ((side === "left" ? inset : w - inset) - x) / scale;
  const cy = ring ? ring.cy : (h / 2 - y) / scale;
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
  } : { side, fraction: Math.max((width + 14) / w, scene.reserve?.side === side ? scene.reserve.fraction : 0) };
  return { ...scene, reserve, layers: [...scene.layers, ...paths] };
}
