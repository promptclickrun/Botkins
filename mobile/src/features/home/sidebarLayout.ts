import { drawerPlace, faceLayout } from "../face/layout/geometry";
import { hasWideRoom } from "../../ui/shape";
import type { WindowBox } from "../../ui/duoLayout";

/** A flat window may give the list its own column. A real hinge already belongs to the chat's
 * transcript and work pages, so the drawer stays entirely on the conversation's page there. */
export function sidebarLayout(box: WindowBox, rtl = false, work = false) {
  const layout = faceLayout(box, undefined, rtl);
  const { usable, fold } = layout;
  const { drawer, pad } = drawerPlace(box, layout, rtl);
  const dockable = !work && !fold && hasWideRoom(usable.width, usable.height);
  const wide = usable.width >= 720 && usable.width > usable.height;
  const width = dockable
    ? Math.min(360, Math.max(280, Math.round(usable.width * (wide ? 0.37 : 0.43))))
    : drawer.width - pad.start;
  const panel = dockable ? {
    ...drawer,
    x: rtl ? usable.x + usable.width - width : drawer.x,
    width: width + pad.start,
  } : drawer;
  return {
    panel, pad, width, dockable,
    initial: dockable && (wide || usable.width >= 900),
    push: dockable || fold || work ? 0 : width,
  };
}
