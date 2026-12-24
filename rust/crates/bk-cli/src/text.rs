//! Text from outside, as a person can be shown it (`desktop/shown-text.mjs`).
//!
//! Text that came from a bot, a chat, a plugin or a server can hold characters that move the
//! cursor, change colours, turn the direction of text around or take no room. Before it is shown,
//! each of them is written as its number. The JavaScript command line does this command by command
//! and misses some (`bots list`), so everything written to a terminal goes through `screen_text` too.

use std::{borrow::Cow, fmt::Write as _, sync::OnceLock};

use bk_base::Value;
use regex::Regex;

fn wide() -> &'static Regex {
    static WIDE: OnceLock<Regex> = OnceLock::new();
    WIDE.get_or_init(|| {
        Regex::new(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\x{34f}\x{115f}\x{1160}\x{180e}\x{3164}\x{ffa0}\x{fe00}-\x{fe0f}\x{e0000}-\x{e007f}\x{e0100}-\x{e01ef}]")
            .expect("a fixed pattern")
    })
}

fn plain() -> &'static Regex {
    static PLAIN: OnceLock<Regex> = OnceLock::new();
    PLAIN.get_or_init(|| Regex::new(r"[\x{0}-\x{1f}\x{7f}-\x{9f}\x{61c}\x{200e}\x{200f}\x{202a}-\x{202e}\x{2066}-\x{2069}]").expect("a fixed pattern"))
}

fn written(pattern: &Regex, text: &str) -> String {
    pattern.replace_all(text, |found: &regex::Captures| format!("\\u{{{:x}}}", found[0].chars().next().map_or(0, u32::from))).into_owned()
}

/// Text for a decision (a plugin's command, an address): every character that is not shown as it is
/// is written as its number. Letters of every language, accents and emoji stay.
pub fn shown_text(text: &str) -> String {
    if text.is_ascii() && !text.bytes().any(|byte| byte < 0x20 || byte == 0x7f) {
        return text.to_owned();
    }
    written(wide(), text)
}

/// Whether the text has such a character.
pub fn has_unshown(text: &str) -> bool {
    wide().is_match(text)
}

/// Text that quotes the caller's own words (a bot's name): control characters and the marks that turn text around are written as
/// their number. Joiners and variation selectors stay, so an emoji or a script with joiners is not spoiled.
pub fn plain_text(text: &str) -> String {
    if text.is_ascii() && !text.bytes().any(|byte| byte < 0x20 || byte == 0x7f) {
        return text.to_owned();
    }
    written(plain(), text)
}

/// Whether the text has a character of the short list.
pub fn has_unplain(text: &str) -> bool {
    plain().is_match(text)
}

/// The colours the program writes (`output::Paint`).
const OWN_COLOURS: [&str; 7] = ["\u{1b}[0m", "\u{1b}[1m", "\u{1b}[2m", "\u{1b}[31m", "\u{1b}[32m", "\u{1b}[33m", "\u{1b}[36m"];

fn takes_the_screen(c: char) -> bool {
    (c.is_control() && c != '\n' && c != '\t') || matches!(c, '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

/// Text as a terminal can be given it. What would move the cursor, change a colour or turn text around is written as its
/// number. Lines and tabs stay, the program's own colours stay when it uses them (`colors`), and a `\r` stays at the end of a
/// line and at the start of the text, where a line of progress is written over itself.
pub fn screen_text(text: &str, colors: bool) -> Cow<'_, str> {
    if !text.chars().any(takes_the_screen) {
        return Cow::Borrowed(text);
    }
    let mut shown = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(c) = rest.chars().next() {
        let own = if colors && c == '\u{1b}' { OWN_COLOURS.iter().find(|code| rest.starts_with(**code)) } else { None };
        let line_end = c == '\r' && (rest.len() == text.len() || rest[1..].starts_with('\n'));
        let length = match own {
            Some(code) => {
                shown.push_str(code);
                code.len()
            }
            None => {
                if takes_the_screen(c) && !line_end {
                    let _ = write!(shown, "\\u{{{:x}}}", u32::from(c));
                } else {
                    shown.push(c);
                }
                c.len_utf8()
            }
        };
        rest = &rest[length..];
    }
    Cow::Owned(shown)
}

/// A value whose every text is one a terminal can be given (`screen_text`), for the text a person reads about it.
pub fn screen_value(value: &Value) -> Value {
    match value {
        Value::String(text) => Value::String(screen_text(text, false).into_owned()),
        Value::Array(items) => Value::Array(items.iter().map(screen_value).collect()),
        Value::Object(fields) => Value::Object(fields.iter().map(|(name, item)| (screen_text(name, false).into_owned(), screen_value(item))).collect()),
        other => other.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_terminal_gets_lines_and_the_programs_colours_and_nothing_that_takes_it() {
        // Lines, tabs, a line of progress written over itself and letters of every kind stay.
        assert_eq!(screen_text("a\tb\r\nc\n", false), "a\tb\r\nc\n");
        assert_eq!(screen_text("\rPiper: 25%", false), "\rPiper: 25%");
        assert_eq!(screen_text("Zoë 🇩🇪 ❤\u{fe0f}", true), "Zoë 🇩🇪 ❤\u{fe0f}");
        // The program's own colours stay only when it uses them.
        assert_eq!(screen_text("\u{1b}[31mred\u{1b}[0m", true), "\u{1b}[31mred\u{1b}[0m");
        assert_eq!(screen_text("\u{1b}[31mred", false), "\\u{1b}[31mred");
        // Hidden text, a cleared screen, a cursor sent back and text turned around are written as numbers.
        assert_eq!(screen_text("\u{1b}[8m\u{1b}[2J x\ry \u{202e}\u{9b}", true), "\\u{1b}[8m\\u{1b}[2J x\\u{d}y \\u{202e}\\u{9b}");
    }
}
