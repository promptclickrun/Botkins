// Where the Mac's window buttons lie over the page (desktop/title-bar.mjs). While they show, the root
// carries data-window-controls and --window-controls, the width they take, and windowControls.css
// makes room for them. Full screen hides them. Other systems and the small windows have none.

export type ControlsOverlay = EventTarget & { visible: boolean; getTitlebarAreaRect(): { x: number } };

export function followWindowControls(
  root: HTMLElement,
  overlay = (navigator as Navigator & { windowControlsOverlay?: ControlsOverlay }).windowControlsOverlay,
) {
  if (!overlay) return;
  const read = () => {
    const width = overlay.visible ? overlay.getTitlebarAreaRect().x : 0;
    root.toggleAttribute("data-window-controls", width > 0);
    if (width > 0) root.style.setProperty("--window-controls", width + "px");
    else root.style.removeProperty("--window-controls");
  };
  overlay.addEventListener("geometrychange", read);
  read();
}
