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
// `color:` or `background(-color):` as a declaration of its own (not `border-color:`), with its value.
const COLOR_DECLS = /(^|[\s;{"'])(color|background|background-color)\s*:\s*([^;}"'<>]*)/gi;
// A value that sets no color of the page's own: the app's variables, or words that inherit one.
const NOT_OWN = /^(\s|!important|inherit|initial|unset|revert|currentcolor|transparent|none|var\(\s*--[a-z-]+\s*\))*$/i;
// The old attributes that color a page.
const OLD_COLORS = /<body\b[^>]*\s(bgcolor|text)\s*=/i;

/**
 * A page that sets even one color of its own (a literal, not one of the app's variables) is "own",
 * even when it uses the app's variables elsewhere: the app's ink must never land on its own ground.
 * @param {unknown} html @returns {"auto" | "app" | "own"}
 */
export function frameLook(html) {
  const text = typeof html === "string" ? html : "";
  if (SCHEME_META.test(text) || SCHEME_RULE.test(text) || SCHEME_QUERY.test(text)) return "auto";
  if (OLD_COLORS.test(text)) return "own";
  for (const match of text.matchAll(COLOR_DECLS)) if (!NOT_OWN.test(match[3])) return "own";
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

/** The Ink theme in light: the app's variables for a page that is light whatever the app's theme. */
export const LIGHT_VARS = "--ink:#000000;--muted:#595959;--faint:#8a8a8a;--line:#e7e7e4;--line-strong:#cfcfcb;--paper:#f5f5f3;--surface:#f5f5f3;--canvas:#ffffff;--rail:#f7f7f5;--sunken:#ededea;--raised:#ffffff;--accent:#000000;--on-accent:#ffffff;--active:#ededea";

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
