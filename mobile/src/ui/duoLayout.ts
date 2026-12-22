import type { Insets, Rect, Shape } from "./shape";

/** Whole-window coordinates. Never apply the system rail a second time inside a page. */
export type WindowBox = { width: number; height: number; insets: Insets; shape: Shape; bounds?: Rect };

/** Clip in window coordinates. A nested view may occupy just one of the two pages. */
function intersect(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  return { x, y, width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x),
    height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y) };
}

/** Keep the largest uninterrupted rectangle around a camera. The system includes its margins. */
export function safeRect({ width, height, insets, shape, bounds }: WindowBox): Rect {
  let r = { x: insets.left, y: insets.top, width: Math.max(0, width - insets.left - insets.right),
    height: Math.max(0, height - insets.top - insets.bottom) };
  if (bounds) r = intersect(r, bounds);
  for (const camera of shape.occlusions ?? []) {
    const hit = intersect(r, camera);
    if (!(hit.width > 0 && hit.height > 0)) continue;
    const x = hit.x + hit.width, y = hit.y + hit.height;
    const choices = [
      { ...r, y, height: r.y + r.height - y }, { ...r, height: hit.y - r.y },
      { ...r, x, width: r.x + r.width - x }, { ...r, width: hit.x - r.x },
    ];
    r = choices.reduce((a, b) => a.width * a.height >= b.width * b.height ? a : b);
  }
  return r;
}

/** What to add to the reported insets for a chat's header. With a rail, showing a chat's Touch Bar
 * items reveals the navigation bar and iOS adds about 22 points to the safe top, though nothing is
 * drawn there. Drop that top, so the header rests in one place in every chat. Only a camera moves it. */
export function chatHeaderEdges(box: WindowBox, duo: boolean) {
  if (!duo) return { top: 0, left: 0, right: 0 };
  const { width, insets, shape } = box;
  const safe = safeRect(shape.rail ? { ...box, insets: { ...insets, top: 0 } } : box);
  return {
    top: safe.y - insets.top,
    left: safe.x - insets.left,
    right: Math.max(0, width - safe.x - safe.width - insets.right),
  };
}

export function foldPages(box: WindowBox) {
  const { shape: { fold, pose } } = box;
  if (!fold || pose === "flat" || ![fold.x, fold.y, fold.width, fold.height].every(Number.isFinite)
    || fold.width < 0 || fold.height < 0) return null;
  const r = safeRect(box);
  if (!(r.width > 0 && r.height > 0)) return null;
  const hit = intersect(r, fold);
  // iOS updates traits, reserved regions and bounds in separate callbacks during rotation.
  // Reject a band belonging to the previous display, including one outside a split window.
  if (pose === "book") {
    const end = fold.x + fold.width;
    if (hit.height < r.height * 0.8 || fold.x - r.x < 240 || r.x + r.width - end < 240) return null;
    return { axis: "row" as const, first: { ...r, width: fold.x - r.x }, second: { ...r, x: end, width: r.x + r.width - end } };
  }
  const end = fold.y + fold.height;
  if (hit.width < r.width * 0.8 || fold.y - r.y < 180 || r.y + r.height - end < 180) return null;
  return { axis: "column" as const, first: { ...r, height: fold.y - r.y }, second: { ...r, y: end, height: r.y + r.height - end } };
}

/** Only opt in to a second pane where both surfaces have a useful role. */
export function arrangePanes(box: WindowBox, policy: "pairing" | "detail" | "overlay") {
  const pages = foldPages(box);
  if (pages) return pages;
  const rect = safeRect(box);
  const split = policy === "pairing" ? rect.width >= 560 : policy === "detail" && rect.width >= 640 && rect.height >= 480;
  if (!split || rect.width <= rect.height) return { axis: "column" as const, first: rect, second: null };
  const left = policy === "pairing" ? Math.floor(rect.width * 0.44) : Math.max(280, Math.min(380, Math.round(rect.width * 0.36)));
  return { axis: "row" as const, first: { ...rect, width: left }, second: { ...rect, x: rect.x + left, width: rect.width - left } };
}

export function pairingLayout(box: WindowBox) {
  const { first, second, axis } = arrangePanes(box, "pairing");
  const frame = Math.max(0, Math.min(248, first.width - 32, first.height - (second ? 112 : 268)));
  return { first, second, frame, axis };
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
  return pages.axis === "row" ? { marginRight: box.width - box.insets.right - box.shape.fold!.x }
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

/** The Duo rail shares one height between the expanded island and status indicators,
 * chat actions, and the native tabs. Budget in points, rounding the cover's 245pt
 * status area and 51pt button stride up. Leave the gap outside both glass groups. */
export function workSlots(height: number, tabs: number) {
  const status = 248, stride = 52, bottom = 24;
  const menu = tabs ? tabs * stride + 8 /* capsule padding */ + 12 /* gap */ : 0;
  return Math.max(0, Math.floor((height - status - bottom - menu) / stride));
}
