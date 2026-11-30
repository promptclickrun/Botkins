// Pure state and keyboard helpers for an opened panel (`SpacePanelOpen.tsx`), kept free of
// window/DOM imports so unit tests can import it directly under Node.

export type PanelKeyEvent = {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  defaultPrevented?: boolean;
};

export type PanelCancelAction = "close" | "ignore";
export type TrustedFrameKeyKind = "toggle" | "escape";
export type TrustedFrameKeyAction = "close" | null;

/** Whether a keyboard event is a live Cmd/Ctrl+Shift+F shortcut. */
export function isPanelFullscreenShortcut(e: PanelKeyEvent): boolean {
  if (e.repeat || e.isComposing || e.defaultPrevented) return false;
  return !!(e.metaKey || e.ctrlKey) && !!e.shiftKey && !e.altKey && e.key.toLowerCase() === "f";
}

/** Whether a dialog keydown is an auto-repeated Escape whose default must be suppressed. */
export function isRepeatedPanelEscape(e: PanelKeyEvent): boolean {
  if (!e.repeat || e.isComposing || e.defaultPrevented) return false;
  return e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
}

/** Decides how an opened full-screen panel's <dialog> handles a native `cancel` event. */
export function panelCancelAction(isOwnTarget: boolean): PanelCancelAction {
  return isOwnTarget ? "close" : "ignore";
}

/** Maps a trusted main-process key event from a focused panel iframe to an opened-panel action. */
export function trustedFrameKeyAction(kind: unknown): TrustedFrameKeyAction {
  if (kind === "toggle") return "close";
  return null;
}

/**
 * A space's page in full screen (`SpacePage.tsx`). The root carries this while it is on, and the
 * shell's CSS hides the side menu, the banners and the app's chrome. Nothing about it is saved.
 */
export const SPACE_FULLSCREEN = "space";
export type SpaceFullscreenKeyAction = "toggle" | "exit" | null;

/**
 * What a key pressed over a space's page does to its full screen. While a dialog is open over the
 * page the keys are the dialog's: an opened panel uses ⇧⌘F or Escape to close, so the space keeps
 * out of the way.
 */
export function spaceFullscreenKeyAction(e: PanelKeyEvent, on: boolean, dialogOpen: boolean): SpaceFullscreenKeyAction {
  if (dialogOpen) return null;
  if (isPanelFullscreenShortcut(e)) return "toggle";
  if (!on || e.repeat || e.isComposing || e.defaultPrevented) return null;
  return e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey ? "exit" : null;
}
