//! Text from outside, as a person can be shown it. Follows `desktop/desktop/shown-text.mjs`: each
//! character that changes what a person sees (control characters, marks that turn text around,
//! characters that take no room) is written as its number, `\u{202e}`, and the text around stays.
//! (`bk_plugins::shown` has the same; this crate keeps its own so it needs nothing from plugins.)

use std::sync::LazyLock;

use regex::Regex;

static UNSHOWN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\x{034f}\x{115f}\x{1160}\x{180e}\x{3164}\x{ffa0}\x{fe00}-\x{fe0f}\x{e0000}-\x{e007f}\x{e0100}-\x{e01ef}]")
        .expect("a fixed pattern")
});

/// Text with each character of the wide list written as its number.
pub fn shown_text(text: &str) -> String {
    UNSHOWN.replace_all(text, |found: &regex::Captures| format!("\\u{{{:x}}}", found[0].chars().next().map_or(0, u32::from))).into_owned()
}
