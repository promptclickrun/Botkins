import { foldPages, type WindowBox } from "@/ui/duoLayout";
import type { Rect } from "@/ui/shape";

/** The full-screen route has no stack padding. Keep all three frames in window points. */
export function viewerLayout(box: WindowBox, keyboard: number, headerHeight: number, barHeight: number) {
  const { width, height, insets } = box;
  const pages = foldPages(box);
  const ceiling = height - Math.max(insets.bottom, keyboard);
  const visible = ({ x, y, width, height }: Rect) => ({
    left: x, top: y, width, height: Math.max(0, Math.min(height, ceiling - y)),
  });
  const first = visible(pages?.first ?? {
    x: insets.left, y: insets.top, width: Math.max(0, width - insets.left - insets.right), height,
  });
  const second = pages && visible(pages.second);
  // A tall keyboard can consume the lower page. Move Back first, then the keys,
  // rather than straddling the hinge or letting the keyboard cover Hide.
  const header = second && second.height >= headerHeight + barHeight ? second : first;
  const dock = second && second.height >= barHeight ? second : first;
  const above = header === first ? headerHeight : 0;
  const below = dock === first ? barHeight : 0;
  return {
    picture: { ...first, top: first.top + above, height: Math.max(0, first.height - above - below) },
    header: { left: header.left, top: header.top, width: header.width },
    bar: { ...dock, top: dock.top + Math.max(0, dock.height - barHeight), height: barHeight },
  };
}
