import { FACE_SPACE, FACE_TARGET } from "../../../../desktop/src/shared/faceTokens";
import { drawerPlace, faceLayout } from "../face/layout/geometry";
import { hasWideRoom } from "../../ui/shape";
import type { WindowBox } from "../../ui/duoLayout";

/** A flat window may give the list its own column. A real hinge already belongs to the chat's
 * transcript and work pages, so the drawer stays entirely on the conversation's page there. */
export function sidebarLayout(box: WindowBox, rtl = false, work = false, menuSize: number = FACE_TARGET.ios) {
  const layout = faceLayout(box, undefined, rtl);
  const { usable, fold } = layout;
  const dockable = !work && !fold && hasWideRoom(usable.width, usable.height);
  const pushes = !dockable && !fold && !work;
  // The chat moves as one piece. Leave both 12pt header margins and the glass
  // rim around the menu button in the exposed strip, clear of the rail.
  const reveal = menuSize + 2 * (FACE_SPACE[2] + 1);
  const { drawer, pad } = drawerPlace(box, layout, rtl, pushes ? reveal : 0);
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
    push: pushes ? width : 0,
  };
}
