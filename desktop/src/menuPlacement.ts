// Where a context menu goes: at the cursor, flipped left or up when it would cross the window's
// right or bottom edge, and kept 8px inside the window. Pages.tsx (Menu), SidePane.tsx (ArtifactMenu)
// and ChatFileLink.tsx place their menus with it after measuring them.

export const MENU_MARGIN = 8;

export type MenuAnchor = {
  x: number;
  y: number;
  /** The opening button's top edge: the menu goes above it when it does not fit below. */
  above?: number;
};

export function placeMenu(
  anchor: MenuAnchor,
  size: { width: number; height: number },
  view: { width: number; height: number },
  margin = MENU_MARGIN,
): { left: number; top: number } {
  const clamp = (value: number, extent: number, limit: number) => Math.max(margin, Math.min(value, limit - extent - margin));
  // Past the right edge it opens to the cursor's left, as a system menu does.
  const left = anchor.x + size.width > view.width - margin && anchor.x - size.width >= margin ? anchor.x - size.width : clamp(anchor.x, size.width, view.width);
  let top: number;
  if (anchor.y + size.height <= view.height - margin) top = clamp(anchor.y, size.height, view.height);
  else if (anchor.above !== undefined && anchor.above - size.height - 4 >= margin) top = anchor.above - size.height - 4;
  else if (anchor.above === undefined && anchor.y - size.height >= margin) top = anchor.y - size.height;
  else top = clamp(anchor.y, size.height, view.height);
  return { left, top };
}
