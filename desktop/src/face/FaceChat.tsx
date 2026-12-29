// The chat uses the bot’s accent for messages and actions. ChatView owns the floating
// controls and the centered face. Escape returns to Home once nearby panels close.

import { useEffect, useRef, type CSSProperties } from "react";
import type { FaceColors } from "../shared/face";
import { faceRoleVars } from "../shared/faceTokens";
import { onFreeEscape } from "./escape";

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

/** Escape goes back from a Face page or chat once nothing nearer wants it (escape.ts). */
export function FaceEscape({ home }: { home: () => void }) {
  // One listener for as long as the chat is open, however often the window renders.
  const latest = useRef(home);
  latest.current = home;
  useEffect(() => onFreeEscape(() => latest.current()), []);
  return null;
}
