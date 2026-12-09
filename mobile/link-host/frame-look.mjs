// How a custom view's page (an html block, a side pane panel, an HTML file's preview) takes light
// and dark. The phone (src/ui/frame.ts) and the computer (desktop/frames.mjs) build their pages with
// it, so one page looks the same on both. The app never overrides what the page's author wrote:
//
//   "auto"  The page handles light and dark itself: a color-scheme meta or property, or a
//           prefers-color-scheme query. Nothing of the app's look is put on it. The app sets the
//           system scheme to its own, so the page's queries follow the app. Without a color-scheme
//           of its own, the page gets `<meta name="color-scheme" content="light dark">`.
//   "app"   The page sets no colors, or only the app's (var(--ink) and the rest): it takes the
//           app's scheme, text color and a clear background, so it sits on the pane like the app.
//   "own"   The page sets colors of its own and knows nothing of dark: it is a light page, drawn on
//           a light canvas of its own in either app theme, so its text stays readable.

const SCHEME_META = /<meta\b[^>]*\bname\s*=\s*["']?color-scheme\b/i;
// The property, not the media feature (`prefers-color-scheme: dark` also ends in "color-scheme:").
const SCHEME_RULE = /(^|[^\w-])color-scheme\s*:/i;
const SCHEME_QUERY = /prefers-color-scheme/i;
/**
 * The app's color tokens and their light values (the Ink theme): what the app sends a page in its
 * look (phone src/ui/frame.ts frameColors, computer src/HtmlFrame.tsx COLORS), and what an "own"
 * page keeps whatever the app's theme.
 */
export const APP_TOKENS = {
  "--ink": "#000000",
  "--muted": "#595959",
  "--faint": "#9a9a98",
  "--line": "#e7e7e4",
  "--line-strong": "#c8c8c4",
  "--paper": "#f5f5f3",
  "--surface": "#f5f5f3",
  "--sunken": "#ededea",
  "--raised": "#ffffff",
  "--canvas": "#ffffff",
  "--rail": "#f7f7f5",
  "--accent": "#000000",
  "--on-accent": "#ffffff",
  "--accent-soft": "#e6e6e3",
  "--active": "#ededea",
  "--success": "#225c36",
  "--warning": "#7a5200",
  "--danger": "#9b231c",
  "--info": "#27536f",
  "--bubble": "#ededea",
};
/** The app's tokens in light, as declarations. */
export const LIGHT_VARS = Object.entries(APP_TOKENS)
  .map(([name, value]) => name + ":" + value)
  .join(";");

// `color:` or `background(-color):` as a declaration of its own (not `border-color:`), with its value.
const COLOR_DECLS = /(^|[\s;{"'])(color|background|background-color)\s*:\s*([^;}"'<>]*)/gi;
// Words that set no color: the value inherits one, or paints none.
const NO_COLOR = /^(inherit|initial|unset|revert|revert-layer|currentcolor|transparent|none|!important)$/i;
// A var() and its name; the fallback after a comma is looked at as a value of its own.
const VAR = /var\(\s*(--[\w-]+)\s*(?:,([^()]*(?:\([^()]*\))?[^()]*))?\)/gi;
// A custom property the page sets itself, as a declaration (`--brand: #08f`), not a use of one.
const OWN_PROPERTY = /(^|[\s;{"'])(--[\w-]+)\s*:/g;
// The old attributes that color a page.
const OLD_COLORS = /<body\b[^>]*\s(bgcolor|text)\s*=/i;

/** Whether a color value is the page's own: a literal, or a variable that isn't one of the app's (or one the page redefines). */
function ownValue(value, defined) {
  let own = false;
  const rest = value.replace(VAR, (_, name, fallback) => {
    if (!Object.hasOwn(APP_TOKENS, name) || defined.has(name)) own = true;
    else if (fallback && ownValue(fallback, defined)) own = true;
    return " ";
  });
  if (own) return true;
  return rest
    .trim()
    .split(/\s+/)
    .some((word) => word && !NO_COLOR.test(word));
}

/**
 * A page that sets even one color of its own is "own", even when it uses the app's tokens elsewhere:
 * the app's ink must never land on its own ground. Its own is a literal, a variable it defines, or
 * any variable that isn't one of the app's tokens.
 * @param {unknown} html @returns {"auto" | "app" | "own"}
 */
export function frameLook(html) {
  const text = typeof html === "string" ? html : "";
  if (SCHEME_META.test(text) || SCHEME_RULE.test(text) || SCHEME_QUERY.test(text)) return "auto";
  if (OLD_COLORS.test(text)) return "own";
  const defined = new Set([...text.matchAll(OWN_PROPERTY)].map((match) => match[2]));
  for (const match of text.matchAll(COLOR_DECLS)) if (ownValue(match[3], defined)) return "own";
  return "app";
}

const META_CONTENT = /<meta\b[^>]*\bname\s*=\s*["']?color-scheme\b[^>]*>/i;

/**
 * The color-scheme meta that goes first in the page's head. The author's own is copied there (the
 * phone puts the page in a body of its own, where a meta does nothing); a page with a color-scheme
 * property gets none; any other page gets "light dark".
 */
export function schemeMeta(html) {
  const text = typeof html === "string" ? html : "";
  const tag = META_CONTENT.exec(text)?.[0];
  if (tag) {
    const content = /\bcontent\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const words = (content?.[2] ?? content?.[3] ?? content?.[4] ?? "").toLowerCase().match(/\b(light|dark|only|normal)\b/g);
    return words?.length ? '<meta name="color-scheme" content="' + words.join(" ") + '">' : "";
  }
  return SCHEME_RULE.test(text) ? "" : '<meta name="color-scheme" content="light dark">';
}

/**
 * The CSS that themes the page, for a look. `mode` is the app's scheme now ("light" or "dark"), or
 * undefined when it isn't known yet (the computer's frame, told the mode once it is drawn).
 * Every rule is in :where(), so any rule of the page's own wins.
 */
export function lookStyle(look, mode) {
  // A light canvas of the page's own: the web view behind it is clear, and the app may be dark.
  // The app's variables it uses keep light values too (the bridge doesn't send it the app's).
  if (look === "own") return ":root{" + LIGHT_VARS + "}:where(:root){color-scheme:light;color:#000}:where(html){background:#fff}";
  if (look === "auto") return "";
  const scheme = mode === "dark" || mode === "light" ? mode : "light dark";
  return ":where(:root){color-scheme:" + scheme + ";color:var(--ink)}:where(html,body){background:transparent}";
}
