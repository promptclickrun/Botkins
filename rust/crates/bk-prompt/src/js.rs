//! The few JavaScript string semantics the prompt depends on.

/// JavaScript's `String.prototype.trim` and regular-expression `\s` set: white space plus line
/// terminators. It differs from `char::is_whitespace` (U+0085 is not in it, U+FEFF is).
pub(crate) fn is_space(c: char) -> bool {
    matches!(
        c,
        '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

/// JavaScript's line terminators: what `.` does not match and what `^` in a multi-line regex follows.
pub(crate) fn is_line_terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// `String.prototype.trim`.
pub(crate) fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// The regex `[.-]` at the start of `s`: the rest after it.
pub(crate) fn strip_sep(s: &str) -> Option<&str> {
    s.strip_prefix(['.', '-'])
}

/// The regex `\d*` at the start of `s`: the ASCII digits and the rest. JavaScript's `\d` is ASCII only.
pub(crate) fn digits(s: &str) -> (&str, &str) {
    let n = s.bytes().take_while(u8::is_ascii_digit).count();
    s.split_at(n)
}

/// The regex `[a-z]*` at the start of `s`: the letters and the rest.
pub(crate) fn letters(s: &str) -> (&str, &str) {
    let n = s.bytes().take_while(u8::is_ascii_lowercase).count();
    s.split_at(n)
}

/// Whether the regex `.*` can match all of `s`: it has no line terminator.
pub(crate) fn no_line_terminator(s: &str) -> bool {
    !s.chars().any(is_line_terminator)
}

/// `Number.parseInt(digits, 10)` of an all-digit string, or `None` when it is not finite.
pub(crate) fn parse_int(digits: &str) -> Option<f64> {
    digits.parse::<f64>().ok().filter(|n| n.is_finite())
}
