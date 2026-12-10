// Text on the colourful backdrops, on the desktop app and the phone (the work display's readability
// finding, 2026-12-09). On dark Mesh, white chat text measured 3.9:1 against the brightest part of
// the backdrop (its green, #30924d on the phone's rendered screen), below WCAG's 4.5:1. So behind the
// chat's list, on the colourful backdrops only (not the plain canvases), the backdrop gets one even
// veil of 22% black: it is not a shape, and the colours still read as colours. On it the quiet and
// status colours are lighter: muted is white at 82%, danger and success are pale tints, and the
// rail's running count is drawn in ink instead of blue. scripts/check-contrast.mjs checks each one
// on the veiled brightest pixel. In light mode the backdrops are pale and dark text reads on them,
// so nothing changes there.
//
// Pure values only: both apps import it, so it has no React, DOM or native imports.

/** The backdrops with colour in them, which get the veil. Clean and Grid are plain canvases. */
export const VEILED_BACKDROPS: readonly string[] = ["mesh", "botkins"];

/** The brightest backdrop colour behind the chat, as measured on the phone's dark Mesh. */
export const MESH_BRIGHTEST = "#30924d";

/** The veil: 22% black, behind the chat's list. */
export const VEIL = "rgba(0, 0, 0, 0.22)";

/** The colours that change on a veiled backdrop (dark only). `info` follows the theme's ink. */
export const VEILED_COLORS = {
  muted: "rgba(255, 255, 255, 0.82)",
  // The mockups' #ffd6cf read 4.45:1 here; this is the nearest tint that reads 4.5.
  danger: "#ffdad4",
  success: "#c2f0cf",
} as const;

/** The veil for a backdrop, or null: dark mode on a colourful backdrop only. */
export function backdropVeil(backdrop: string | undefined, dark: boolean): string | null {
  return dark && !!backdrop && VEILED_BACKDROPS.includes(backdrop) ? VEIL : null;
}

/** The colours to draw the chat in on that backdrop, or null to keep the theme's. */
export function veiledColors<C extends { ink: string; muted: string; danger: string; success: string; info: string }>(colors: C, backdrop: string | undefined, dark: boolean): C | null {
  if (!backdropVeil(backdrop, dark)) return null;
  return { ...colors, ...VEILED_COLORS, info: colors.ink };
}
