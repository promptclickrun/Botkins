//! How a custom view's page takes light and dark: whether it handles them itself ("auto"), sets no
//! colors ("app"), or sets colors of its own and is drawn on a light canvas ("own"). Follows
//! `desktop/desktop/link/frame-look.mjs`, which the phone mirrors.

use std::collections::HashSet;

use bk_base::js;

use crate::pattern;

pattern!(SCHEME_META, r#"(?i)<meta\b[^>]*\bname\s*=\s*["']?color-scheme\b"#);
pattern!(SCHEME_RULE, r"(?i)(^|[^\w-])color-scheme\s*:");
pattern!(SCHEME_QUERY, r"(?i)prefers-color-scheme");
pattern!(COLOR_DECLS, r#"(?i)(^|[\s;{"'])(color|background|background-color)\s*:\s*([^;}"'<>]*)"#);
pattern!(NO_COLOR, r"(?i)^(inherit|initial|unset|revert|revert-layer|currentcolor|transparent|none|!important)$");
pattern!(VAR, r"(?i)var\(\s*(--[\w-]+)\s*(?:,([^()]*(?:\([^()]*\))?[^()]*))?\)");
pattern!(OWN_PROPERTY, r#"(^|[\s;{"'])(--[\w-]+)\s*:"#);
pattern!(OLD_COLORS, r"(?i)<body\b[^>]*\s(bgcolor|text)\s*=");
pattern!(META_CONTENT, r#"(?i)<meta\b[^>]*\bname\s*=\s*["']?color-scheme\b[^>]*>"#);
pattern!(CONTENT, r#"(?i)\bcontent\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))"#);
pattern!(SCHEME_WORDS, r"\b(light|dark|only|normal)\b");

/// The app's color tokens and their light values (the Ink theme), in the order the apps list them.
pub const APP_TOKENS: [(&str, &str); 20] = [
    ("--ink", "#000000"),
    ("--muted", "#595959"),
    ("--faint", "#9a9a98"),
    ("--line", "#e7e7e4"),
    ("--line-strong", "#c8c8c4"),
    ("--paper", "#f5f5f3"),
    ("--surface", "#f5f5f3"),
    ("--sunken", "#ededea"),
    ("--raised", "#ffffff"),
    ("--canvas", "#ffffff"),
    ("--rail", "#f7f7f5"),
    ("--accent", "#000000"),
    ("--on-accent", "#ffffff"),
    ("--accent-soft", "#e6e6e3"),
    ("--active", "#ededea"),
    ("--success", "#225c36"),
    ("--warning", "#7a5200"),
    ("--danger", "#9b231c"),
    ("--info", "#27536f"),
    ("--bubble", "#ededea"),
];

/// The app's tokens in light, as declarations (`LIGHT_VARS`).
pub fn light_vars() -> String {
    APP_TOKENS.iter().map(|(name, value)| format!("{name}:{value}")).collect::<Vec<_>>().join(";")
}

/// How a page looks next to the app.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Look {
    /// The page handles light and dark itself.
    Auto,
    /// The page sets no colors of its own: it takes the app's.
    App,
    /// The page sets colors of its own and knows nothing of dark.
    Own,
}

impl Look {
    /// The word the apps use for it.
    pub fn as_str(self) -> &'static str {
        match self {
            Look::Auto => "auto",
            Look::App => "app",
            Look::Own => "own",
        }
    }
}

/// Whether a color value is the page's own: a literal, or a variable that isn't one of the app's (or
/// one the page redefines).
fn own_value(value: &str, defined: &HashSet<String>) -> bool {
    let mut own = false;
    let mut rest = String::new();
    let mut last = 0;
    for caps in VAR.captures_iter(value) {
        let (Some(whole), Some(name)) = (caps.get(0), caps.get(1)) else { continue };
        rest.push_str(&value[last..whole.start()]);
        rest.push(' ');
        last = whole.end();
        if !APP_TOKENS.iter().any(|(token, _)| *token == name.as_str()) || defined.contains(name.as_str()) {
            own = true;
        } else if let Some(fallback) = caps.get(2)
            && own_value(fallback.as_str(), defined)
        {
            own = true;
        }
    }
    rest.push_str(&value[last..]);
    if own {
        return true;
    }
    js::trim(&rest).split(js::is_space).filter(|word| !word.is_empty()).any(|word| !NO_COLOR.is_match(word))
}

/// `frameLook`: a page that sets even one color of its own is `Own`, even when it uses the app's
/// tokens elsewhere. A page that handles color schemes itself is `Auto`.
pub fn frame_look(html: &str) -> Look {
    if SCHEME_META.is_match(html) || SCHEME_RULE.is_match(html) || SCHEME_QUERY.is_match(html) {
        return Look::Auto;
    }
    if OLD_COLORS.is_match(html) {
        return Look::Own;
    }
    let defined: HashSet<String> = OWN_PROPERTY.captures_iter(html).filter_map(|caps| caps.get(2).map(|m| m.as_str().to_owned())).collect();
    for caps in COLOR_DECLS.captures_iter(html) {
        if caps.get(3).is_some_and(|value| own_value(value.as_str(), &defined)) {
            return Look::Own;
        }
    }
    Look::App
}

/// `schemeMeta`: the color-scheme meta that goes first in the page's head. The author's own is copied
/// (reduced to its keywords); a page with a color-scheme property gets none; any other gets
/// "light dark".
pub fn scheme_meta(html: &str) -> String {
    if let Some(tag) = META_CONTENT.find(html) {
        let content = CONTENT.captures(tag.as_str());
        let value = content.as_ref().and_then(|caps| caps.get(2).or_else(|| caps.get(3)).or_else(|| caps.get(4))).map_or("", |m| m.as_str());
        let lower = value.to_lowercase();
        let words: Vec<&str> = SCHEME_WORDS.find_iter(&lower).map(|m| m.as_str()).collect();
        return if words.is_empty() { String::new() } else { format!("<meta name=\"color-scheme\" content=\"{}\">", words.join(" ")) };
    }
    if SCHEME_RULE.is_match(html) { String::new() } else { "<meta name=\"color-scheme\" content=\"light dark\">".to_owned() }
}

/// `lookStyle`: the CSS that themes the page for a look. `mode` is the app's scheme now ("light" or
/// "dark"), or anything else when it isn't known yet. Every rule is in `:where()`, so any rule of the
/// page's own wins.
pub fn look_style(look: Look, mode: Option<&str>) -> String {
    match look {
        Look::Own => format!(":root{{{}}}:where(:root){{color-scheme:light;color:#000}}:where(html){{background:#fff}}", light_vars()),
        Look::Auto => String::new(),
        Look::App => {
            // Only the two schemes the app has; anything else is both.
            let scheme = mode.filter(|mode| ["dark", "light"].contains(mode)).unwrap_or("light dark");
            format!(":where(:root){{color-scheme:{scheme};color:var(--ink)}}:where(html,body){{background:transparent}}")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn looks() {
        assert_eq!(frame_look("<p>hi</p>"), Look::App);
        assert_eq!(frame_look("<p style=\"color:red\">hi</p>"), Look::Own);
        assert_eq!(frame_look("<p style=\"color:var(--ink)\">hi</p>"), Look::App);
        assert_eq!(frame_look("<style>:root{color-scheme:dark}</style>"), Look::Auto);
    }

    #[test]
    fn meta_copies_the_authors_words() {
        assert_eq!(scheme_meta("<meta name=color-scheme content='Dark ONLY nonsense'>"), "<meta name=\"color-scheme\" content=\"dark only\">");
        assert_eq!(scheme_meta("<p>x</p>"), "<meta name=\"color-scheme\" content=\"light dark\">");
    }
}
