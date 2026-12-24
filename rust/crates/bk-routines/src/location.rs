//! Text that names a precise place: coordinates, a street or home address, a live location.
//!
//! Follows `isPreciseLocationText` of desktop/desktop/continuity-guard.mjs. A place label of a
//! geofence trigger must not be one.

use std::sync::LazyLock;

use bk_base::js;
use fancy_regex::Regex;

/// What JavaScript's `\s` stands for, as the inside of a class.
const SPACE: &str = r"\t-\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
const WORD: &str = "0-9A-Za-z_";
const BOUND: &str = "(?:(?<=[0-9A-Za-z_])(?![0-9A-Za-z_])|(?<![0-9A-Za-z_])(?=[0-9A-Za-z_]))";

/// A JavaScript pattern as the regex engine here reads it: `\b`, `\d`, `\w` and `\s` mean what they
/// mean in JavaScript (ASCII words and digits, its own white space), not what Unicode makes of them.
pub fn js_pattern(source: &str) -> String {
    let chars: Vec<char> = source.chars().collect();
    let mut out = String::with_capacity(source.len() * 2);
    let mut in_class = false;
    let mut at = 0;
    while at < chars.len() {
        let ch = chars[at];
        if ch == '\\' && at + 1 < chars.len() {
            let next = chars[at + 1];
            at += 2;
            match (next, in_class) {
                ('d', false) => out.push_str("[0-9]"),
                ('d', true) => out.push_str("0-9"),
                ('w', false) => out.push_str(&format!("[{WORD}]")),
                ('w', true) => out.push_str(WORD),
                ('s', false) => out.push_str(&format!("[{SPACE}]")),
                ('s', true) => out.push_str(SPACE),
                ('S', false) => out.push_str(&format!("[^{SPACE}]")),
                ('b', false) => out.push_str(BOUND),
                (other, _) => {
                    out.push('\\');
                    out.push(other);
                }
            }
            continue;
        }
        if ch == '[' && !in_class {
            in_class = true;
        } else if ch == ']' && in_class {
            in_class = false;
        } else if in_class && matches!(ch, '[' | '&' | '~') {
            // JavaScript reads these as plain members of a class; the regex engine reads them as a nested class or an operator.
            out.push('\\');
        }
        out.push(ch);
        at += 1;
    }
    out
}

static PRECISE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!("(?i){}", js_pattern(include_str!("precise_location.pattern")))).expect("a fixed pattern"));

/// Whether the text contains precise location: coordinates, street or home addresses, or live location.
pub fn is_precise_location_text(text: &str) -> bool {
    !js::trim(text).is_empty() && PRECISE.is_match(text).unwrap_or(false)
}
