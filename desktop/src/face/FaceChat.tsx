// What a bot's Main chat needs to wear Face (spec pages 5 and 32): its color as CSS variables for the
// ambient wash, and Escape as the way back to Home. The header itself is ChatView's, given a menu
// button, a centered avatar that opens the profile and the model family's mark (ChatView faceHead).

import { useEffect, useRef, type CSSProperties } from "react";
import type { FaceColors } from "../shared/face";
import { faceRoleVars } from "../shared/faceTokens";

/** The bot's accent and washes for face.css, and its color roles for `.face-roles` (faceTokens.css). */
export function faceVars(colors: FaceColors): CSSProperties {
  return {
    "--band": colors.fill,
    "--band-ink": colors.ink,
    "--band-soft": colors.soft,
    "--band-wash": colors.wash,
    "--band-wash-dark": colors.washDark,
    ...faceRoleVars(colors),
  } as CSSProperties;
}

/** Whether a key press belongs to something else: typing, an open menu or dialog, a popover. */
function claimed(event: KeyboardEvent): boolean {
  // Settings lies over the whole window and makes the shell inert: Escape is its own then.
  if (event.defaultPrevented || event.isComposing || document.querySelector(".shell[inert]")) return true;
  const target = event.target as HTMLElement | null;
  if (target?.closest("input, textarea, select, [contenteditable=''], [contenteditable='true'], [role='dialog'], [role='menu'], [role='listbox']")) return true;
  // Menus stay in the page as closed popovers; only one that shows counts.
  return [...document.querySelectorAll<HTMLElement>("dialog[open], .face-menu-layer, .face-profile-layer, [role='menu'], [role='listbox']")]
    .some((el) => el.checkVisibility());
}

/** Escape in a Face chat goes back to Home once nothing nearer wants it. */
export function FaceEscape({ home }: { home: () => void }) {
  // One listener for as long as the chat is open, however often the window renders.
  const latest = useRef(home);
  latest.current = home;
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || claimed(event)) return;
      event.preventDefault();
      latest.current();
    };
    // Bubble phase on the window: the composer, menus and dialogs see Escape first.
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  return null;
}
