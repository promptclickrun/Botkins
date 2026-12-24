//! How the engine is named to a person (`botkinsWording` of `providers/botkins/default/index.mjs`).

use std::{borrow::Cow, sync::LazyLock};

use regex::Regex;

/// What the engine is called wherever a person reads it.
pub const BRAND: &str = "The Botkins harness";

/// JavaScript's `\s`, since the regex crate's own `\s` is another set.
const SPACE: &str = r"[\t-\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";

// Both patterns follow the JavaScript's: a name ends at a word edge, and "server" after it has no
// edge of its own. ASCII only, as in a JavaScript regex without the `u` flag.
static NAME: LazyLock<Regex> = LazyLock::new(|| compile(&format!(r"(?-u:\b)(?i-u:open){SPACE}?(?i-u:code)(?:\.(?i-u:ai))?(?-u:\b)(?:{SPACE}+(?i-u:server))?")));
static SENTENCE: LazyLock<Regex> = LazyLock::new(|| compile(&format!(r"(^|[.!?]{SPACE}+)the Botkins")));

fn compile(pattern: &str) -> Regex {
    // The patterns are fixed and tested; a failure here would show in every test run.
    Regex::new(pattern).unwrap_or_else(|error| unreachable!("a fixed pattern: {error}"))
}

/// The engine's own name, said the Botkins way: no message from the engine names it. Applied to
/// every error, timeout and failure text before the person sees it.
pub fn botkins_wording(text: &str) -> String {
    let named: Cow<'_, str> = NAME.replace_all(text, "the Botkins harness engine");
    // At the start of the text or of a sentence it begins with a capital.
    SENTENCE.replace_all(&named, "${1}The Botkins").into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_engine_is_never_named() {
        for (said, want) in [
            ("OpenCode server stopped.", "The Botkins harness engine stopped."),
            ("Could not start open code", "Could not start the Botkins harness engine"),
            ("It failed. opencode.ai is down", "It failed. The Botkins harness engine is down"),
            ("See opencodes and myopencode", "See opencodes and myopencode"),
            ("run `opencode serve`", "run `the Botkins harness engine serve`"),
            // "server" has no word edge of its own after it, as in the JavaScript.
            ("opencode servers", "The Botkins harness engines"),
            ("Ünïcode text — fine", "Ünïcode text — fine"),
            ("", ""),
        ] {
            assert_eq!(botkins_wording(said), want);
        }
    }
}
