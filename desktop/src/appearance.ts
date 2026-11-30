// Puts the chosen appearance on the page: the colors of the theme the mode wears (at the chosen
// contrast) as CSS custom properties on <html>, `data-mode` (light or dark), `data-theme` (the
// theme's id), the font and the text size.
// The last appearance is remembered in this window's storage, so the next launch draws in the
// right colors before the workspace has answered.
import { backdropOf, DEFAULT_BACKDROP, DEFAULT_FONT, DEFAULT_THEME, fontFamilyOf, fontShown, inkOn, type Mode, textScale, themeFor, themeVars, withContrast } from "./themes";
import type { Appearance, BackdropId } from "./types";

const KEY = "botkins.appearance";
/** Fired on `window` when light or dark changes, for anything drawn outside CSS. */
export const APPEARANCE_EVENT = "botkins-appearance";
const system = matchMedia("(prefers-color-scheme: dark)");

type Chosen = Pick<Appearance, "theme" | "colorTheme" | "darkColorTheme" | "contrast" | "textSize" | "font" | "bubble"> & {
  backdrop?: BackdropId;
  agentMessages?: "canvas" | "bubbles";
  agentBubble?: string;
};
const usual: Chosen & { backdrop: BackdropId; agentMessages: "canvas" | "bubbles"; agentBubble: string } = {
  theme: "system",
  colorTheme: DEFAULT_THEME,
  darkColorTheme: null,
  contrast: 0,
  textSize: "default",
  font: DEFAULT_FONT,
  bubble: "theme",
  agentMessages: "canvas",
  agentBubble: "theme",
  backdrop: DEFAULT_BACKDROP,
};
let current: Chosen & { backdrop: BackdropId; agentMessages: "canvas" | "bubbles"; agentBubble: string } = usual;

const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const cleanAgentMessages = (value: unknown): "canvas" | "bubbles" => (value === "bubbles" ? "bubbles" : "canvas");
const cleanAgentBubble = (value: unknown): string => (typeof value === "string" && (value === "theme" || HEX_COLOR.test(value)) ? value : "theme");

export const modeOf = (choice: Appearance["theme"]): Mode => (choice === "system" ? (system.matches ? "dark" : "light") : choice);

function draw() {
  const root = document.documentElement;
  const mode = modeOf(current.theme);
  const theme = themeFor(current, mode);
  for (const [name, value] of Object.entries(themeVars(withContrast(theme[mode], current.contrast)))) root.style.setProperty(name, value);
  root.style.setProperty("--text-scale", String(textScale(current.textSize)));
  // One face for everything, headlines too; or, with no family, the design kit's own pairing from the styles.
  const family = fontFamilyOf(current.font);
  for (const name of ["--font-body", "--font-display"]) family ? root.style.setProperty(name, family) : root.style.removeProperty(name);
  root.dataset.font = fontShown(current.font);
  if (current.bubble === "theme") {
    root.style.removeProperty("--bubble-color");
    root.style.removeProperty("--bubble-ink");
  } else {
    root.style.setProperty("--bubble-color", current.bubble);
    root.style.setProperty("--bubble-ink", inkOn(current.bubble));
  }
  root.dataset.agentMessages = cleanAgentMessages(current.agentMessages);
  const agentBubble = cleanAgentBubble(current.agentBubble);
  if (agentBubble === "theme") {
    root.dataset.agentBubble = "theme";
    root.style.removeProperty("--agent-bubble-color");
    root.style.removeProperty("--agent-bubble-ink");
  } else {
    root.dataset.agentBubble = "custom";
    root.style.setProperty("--agent-bubble-color", agentBubble);
    root.style.setProperty("--agent-bubble-ink", inkOn(agentBubble));
  }
  root.dataset.theme = theme.id;
  root.dataset.backdrop = backdropOf(current.backdrop);
  if (root.dataset.mode !== mode) {
    root.dataset.mode = mode;
    window.dispatchEvent(new Event(APPEARANCE_EVENT));
  }
}

/** Applies an appearance and remembers it for the next launch. */
export function applyAppearance(appearance: Chosen) {
  const { theme, colorTheme, darkColorTheme = null, contrast = 0, textSize, font, bubble, backdrop, agentMessages, agentBubble } = appearance;
  current = {
    theme,
    colorTheme,
    darkColorTheme,
    contrast,
    textSize,
    font,
    bubble,
    agentMessages: cleanAgentMessages(agentMessages),
    agentBubble: cleanAgentBubble(agentBubble),
    backdrop: backdropOf(backdrop),
  };
  draw();
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    // Storage can be full or off; the appearance still applies.
  }
}

/** Draws a contrast while its slider moves, without saving it; the saved appearance comes back with the next apply. */
export function previewContrast(contrast: number) {
  current = { ...current, contrast };
  draw();
}

/** Draws the remembered appearance at once, and follows the system between light and dark. */
export function startAppearance() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (saved && typeof saved === "object") {
      current = {
        ...usual,
        ...saved,
        backdrop: backdropOf(saved.backdrop),
        agentMessages: cleanAgentMessages(saved.agentMessages),
        agentBubble: cleanAgentBubble(saved.agentBubble),
      };
    }
  } catch {
    // Unreadable: the usual look.
  }
  draw();
  system.addEventListener("change", draw);
}
