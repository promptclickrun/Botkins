//! Text from outside, as a person can be shown it. It follows `shown-text.mjs`.
//!
//! A name, a command or an address that comes from a plugin can hold characters that change what a
//! person sees: control characters, marks that turn text around, characters that take no room. Each
//! of them is written as its number (`\u{202e}`), and the text around stays where it is.
//!
//! There are two lists. The wide one is for text shown for a decision (a plugin's command, name or
//! address). The short one is for a name in the log, and spares joiners and variation selectors
//! that emoji and some scripts need.

use std::sync::LazyLock;

use regex::Regex;

static UNSHOWN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\x{034f}\x{115f}\x{1160}\x{180e}\x{3164}\x{ffa0}\x{fe00}-\x{fe0f}\x{e0000}-\x{e007f}\x{e0100}-\x{e01ef}]")
        .expect("a fixed pattern")
});

static PLAIN_UNSHOWN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\x{0}-\x{1f}\x{7f}-\x{9f}\x{61c}\x{200e}\x{200f}\x{202a}-\x{202e}\x{2066}-\x{2069}]").expect("a fixed pattern"));

fn written(pattern: &Regex, text: &str) -> String {
    pattern.replace_all(text, |found: &regex::Captures| format!("\\u{{{:x}}}", found[0].chars().next().map_or(0, u32::from))).into_owned()
}

/// Text with each character of the wide list written as its number.
pub fn shown_text(text: &str) -> String {
    written(&UNSHOWN, text)
}

/// Whether the text has a character of the wide list.
pub fn has_unshown(text: &str) -> bool {
    UNSHOWN.is_match(text)
}

/// Text with each character of the short list written as its number.
pub fn plain_text(text: &str) -> String {
    written(&PLAIN_UNSHOWN, text)
}

/// Whether the text has a character of the short list.
pub fn has_unplain(text: &str) -> bool {
    PLAIN_UNSHOWN.is_match(text)
}
