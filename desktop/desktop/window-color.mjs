// The color of a window before its page has drawn. It is apart from the other preferences because the
// app's shell (desktop/shell/main.mjs) needs only this of them.
import { readFileSync } from "node:fs";

// The app's themes, each in light and dark, and the fonts a person can read it in
// (desktop/themes.json, written by scripts/build-themes.mjs; the same as the phone app's). The
// app's page reads the same file (src/themes.ts).
export const THEMES = JSON.parse(readFileSync(new URL("./themes.json", import.meta.url), "utf8"));
/** What the app wears until the person picks a theme of their own: Ink. */
export const DEFAULT_THEME = THEMES.default;

/** The canvas of the theme that light or dark mode wears. */
export function canvasColor(appearance, dark) {
  const id = (dark && appearance?.darkColorTheme) || appearance?.colorTheme;
  const theme = THEMES.themes.find((t) => t.id === id) ?? THEMES.themes.find((t) => t.id === DEFAULT_THEME);
  return theme[dark ? "dark" : "light"].canvas;
}
