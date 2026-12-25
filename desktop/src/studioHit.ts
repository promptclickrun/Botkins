// Where a tap lands on a character's drawing, from its own SVG: each color part is a set of paths.
import type { EyePlaces, PartAlpha } from "./shared/botStudio";

const ROLES = ["shell", "accent", "paper"] as const;

/** The parts this drawing can color. Eyes are always drawn. */
export const partsOf = (source: string) => [...ROLES.map((role) => source.includes(`data-role="${role}"`)), true];

/** The drawing's eyes and color layers, ready for `partAt`. `placed` is a downloaded face's geometry. */
export function drawingOf(source: string, placed?: EyePlaces): { eyes: EyePlaces; alpha: PartAlpha } {
  const root = new DOMParser().parseFromString(source, "image/svg+xml").documentElement;
  const layer = root.querySelector('[data-layer="eyes"]');
  const [left, right, y] = (layer?.getAttribute("data-anchors") ?? "96,160,148").split(",").map(Number);
  const move = /translate\(\s*([-\d.]+)[ ,]+([-\d.]+)\s*\)\s*scale\(\s*([-\d.]+)/.exec(root.querySelector("g[transform]")?.getAttribute("transform") ?? "");
  const eyes = placed ?? { left, right, y, tx: Number(move?.[1] ?? 0), ty: Number(move?.[2] ?? 0), scale: Number(move?.[3] ?? 1) };
  const paths = ROLES.map((role) => [...root.querySelectorAll(`path[data-role="${role}"]`)].map((path) => new Path2D(path.getAttribute("d") ?? "")));
  const context = document.createElement("canvas").getContext("2d")!;
  context.setTransform(eyes.scale, 0, 0, eyes.scale, eyes.tx, eyes.ty);
  return { eyes, alpha: (part, x, y) => (paths[part].some((path) => context.isPointInPath(path, x, y)) ? 255 : 0) };
}
