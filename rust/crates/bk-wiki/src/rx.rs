//! Regular expressions with JavaScript's meaning for `\s`, `\S`, `\w`, `\d` and `.`.
//!
//! In JavaScript `\s` is white space as [`bk_base::js::is_space`] has it, `\w` and `\d` are ASCII
//! only, and `.` leaves out all four line terminators. The `regex` crate means something else by
//! each, so patterns here are written with the placeholders `@s` (inside a class: the members of
//! white space), `@S` (anything but white space) and `@.` (any character but a line terminator),
//! which [`js`] writes out.

use regex::Regex;

/// The members of JavaScript's white space, for use inside a `[...]`.
pub const SPACE: &str = r"\t-\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

/// A pattern with the placeholders written out. Panics for a pattern that is not valid: they are
/// all fixed in the code.
pub fn js(pattern: &str) -> Regex {
    let written =
        pattern.replace("@s", &format!("[{SPACE}]")).replace("@S", &format!("[^{SPACE}]")).replace("@.", r"[^\n\r\u2028\u2029]").replace("@in", SPACE);
    Regex::new(&written).unwrap_or_else(|error| panic!("a fixed pattern is wrong: {pattern}: {error}"))
}

/// A lazily made pattern, written as in [`js`].
macro_rules! pattern {
    ($name:ident, $text:expr) => {
        static $name: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| $crate::rx::js($text));
    };
}
pub(crate) use pattern;
