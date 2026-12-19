import { arrangePanes, type WindowBox } from "@/ui/duoLayout";
import type { Rect } from "@/ui/shape";

/** The full-screen route has no stack padding. Keep all three frames in window points. */
export function viewerLayout(box: WindowBox & { rtl: boolean }, keyboard: number, headerHeight: number, barHeight: number) {
  const { height, insets } = box;
  const pages = arrangePanes(box, "overlay");
  const ceiling = height - Math.max(insets.bottom, keyboard);
  const visible = ({ x, y, width, height }: Rect) => ({
    // The hinge and rail are physical. Give Yoga a logical start so RN can't mirror them twice.
    start: box.rtl ? box.width - x - width : x, top: y, width, height: Math.max(0, Math.min(height, ceiling - y)),
  });
  const first = visible(pages.first);
  const second = pages.second && visible(pages.second);
  // A tall keyboard can consume the lower page. Move Back first, then the keys,
  // rather than straddling the hinge or letting the keyboard cover Hide.
  const header = second && second.height >= headerHeight + barHeight ? second : first;
  const dock = second && second.height >= barHeight ? second : first;
  const above = header === first ? headerHeight : 0;
  const below = dock === first ? barHeight : 0;
  return {
    picture: { ...first, top: first.top + above, height: Math.max(0, first.height - above - below) },
    header: { start: header.start, top: header.top, width: header.width },
    bar: { ...dock, top: dock.top + Math.max(0, dock.height - barHeight), height: barHeight },
  };
}
