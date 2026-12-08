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
const APP_COLORS = /var\(\s*--(ink|muted|faint|paper|surface|sunken|raised|canvas|rail|accent|on-accent|line|active|bubble|success|warning|danger|info)\b/i;
// `color:` or `background(-color):` as a declaration of its own (not `border-color:`), or the old
// attributes that color a page.
const OWN_COLORS = /(^|[\s;{"'])(color|background|background-color)\s*:|<body\b[^>]*\s(bgcolor|text)\s*=/i;

/** @param {unknown} html @returns {"auto" | "app" | "own"} */
export function frameLook(html) {
  const text = typeof html === "string" ? html : "";
  if (SCHEME_META.test(text) || SCHEME_RULE.test(text) || SCHEME_QUERY.test(text)) return "auto";
  if (APP_COLORS.test(text)) return "app";
  return OWN_COLORS.test(text) ? "own" : "app";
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
  if (look === "own") return ":where(:root){color-scheme:light;color:#000}:where(html){background:#fff}";
  if (look === "auto") return "";
  const scheme = mode === "dark" || mode === "light" ? mode : "light dark";
  return ":where(:root){color-scheme:" + scheme + ";color:var(--ink)}:where(html,body){background:transparent}";
}
