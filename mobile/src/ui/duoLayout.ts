import type { Insets, Rect, Shape } from "./shape";

/** Whole-window coordinates. Never apply the system rail a second time inside a page. */
export type WindowBox = { width: number; height: number; insets: Insets; shape: Shape };

/** Both route and tab containers already clear the rail. Only add missing corner clearance. */
export function chatHeaderEdges({ width, height, insets, shape }: WindowBox, duo: boolean, pushed = false) {
  // When Threads pushes a cover chat UIKit can mask the first 24 points while reporting
  // zero top inset to the inline header. Keep the row stable as work buttons come and go.
  if (duo && pushed && shape.rail && height > width && !shape.wide) {
    return { top: Math.max(0, 24 - insets.top), left: 0, right: 0 };
  }
  if (!duo || !shape.wide || width <= height) return { top: 0, left: 0, right: 0 };
  return {
    top: Math.max(0, 16 - insets.top),
    left: Math.max(0, 8 - insets.left),
    right: Math.max(0, 8 - insets.right),
  };
}
const safeRect = ({ width, height, insets }: WindowBox): Rect => ({
  x: insets.left, y: insets.top, width: Math.max(0, width - insets.left - insets.right),
  height: Math.max(0, height - insets.top - insets.bottom),
});

export function foldPages(box: WindowBox) {
  const { shape: { fold, pose }, width, height } = box;
  if (!fold || pose === "flat") return null;
  const r = safeRect(box);
  // iOS updates traits, reserved regions and bounds in separate callbacks during rotation.
  // Reject a band belonging to the previous display, including one outside a split window.
  if (pose === "book") {
    const end = fold.x + fold.width;
    if (fold.height < height * 0.8 || fold.x - r.x < 240 || width - box.insets.right - end < 240) return null;
    return { axis: "row" as const, first: { ...r, width: fold.x - r.x }, second: { ...r, x: end, width: r.x + r.width - end } };
  }
  const end = fold.y + fold.height;
  if (fold.width < width * 0.8 || fold.y - r.y < 180 || height - box.insets.bottom - end < 180) return null;
  return { axis: "column" as const, first: { ...r, height: fold.y - r.y }, second: { ...r, y: end, height: r.y + r.height - end } };
}

export function pairingLayout(box: WindowBox) {
  const rect = safeRect(box);
  const pages = foldPages(box);
  const side = rect.width >= 560 && rect.width > rect.height;
  const left = Math.floor(rect.width * 0.44);
  const first = pages?.first ?? (side ? { ...rect, width: left } : rect);
  const second = pages?.second ?? (side ? { ...rect, x: rect.x + left, width: rect.width - left } : null);
  const frame = Math.max(0, Math.min(248, first.width - 32, first.height - (second ? 112 : 268)));
  return { first, second, frame, axis: pages?.axis ?? (side ? "row" : "column") };
}

export function menuBounds(box: WindowBox) {
  const pages = foldPages(box);
  const safe = pages ? pages.axis === "row" ? pages.first : pages.second : safeRect(box);
  return {
    paddingLeft: safe.x + 8, paddingRight: box.width - safe.x - safe.width + 8,
    paddingTop: safe.y + Math.min(44, safe.height / 5), paddingBottom: Math.max(8, box.height - safe.y - safe.height),
  };
}

/** Applied inside a rail-safe container, not to shared content that already spans both pages. */
export function pageMargins(box: WindowBox): { marginRight?: number; marginBottom?: number } {
  const pages = foldPages(box);
  if (!pages) return {};
  return pages.axis === "row" ? { marginRight: pages.second.width + box.shape.fold!.width }
    : { marginBottom: box.height - box.shape.fold!.y };
}

export function chatWorkLayout(box: WindowBox, available: number, open: boolean) {
  const pages = foldPages(box);
  const width = Math.max(0, available);
  if (pages?.axis === "row" && width >= pages.first.width + pages.second.width + box.shape.fold!.width - 1)
    return { kind: "book" as const, width: pages.first.width, gap: box.shape.fold!.width };
  if (pages?.axis === "column") return { kind: "table" as const, width, gap: box.shape.fold!.height };
  if (!pages && box.width > box.height && width >= 720 && box.height >= 500 && open)
    return { kind: "wide" as const, width: width - 326, gap: 0 };
  return { kind: "sheet" as const, width, gap: 0 };
}

/** A null ceiling keeps the normal scrolling list and its measured composer inset. */
export function tabletopCanvas(fold: Rect | null, work: boolean, height: number, bottom: number, keyboard: number, dock: number) {
  if (!fold || (!work && keyboard <= 0)) return null;
  return Math.max(0, Math.min(fold.y, height - Math.max(bottom, keyboard) - dock));
}

/** Preserve the two highest priority shortcuts and let compact rails collect the rest. */
export function workSlots(height: number, count: number) {
  const slots = height < 540 ? 3 : height < 720 ? 5 : 6;
  return { direct: count > slots ? slots - 1 : count, overflow: count > slots };
}
