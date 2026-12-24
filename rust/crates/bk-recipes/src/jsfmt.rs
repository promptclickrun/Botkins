//! What JavaScript's `JSON.parse` and `localeCompare` do: the words V8 refuses a text with, and the
//! order of its default collation. Both are what the apps' own hosts show, so they are kept word for
//! word (the same as `bk-plugins` does for plugin files).

use std::cmp::Ordering;

use bk_base::Value;

/// `JSON.parse(text)`: the value, or the words V8 refuses it with. A number too large for a double
/// is `Infinity` in JavaScript (and `null` once written again), where the parser of serde_json
/// refuses it; it is read as `null`.
pub(crate) fn js_parse(text: &str) -> Result<Value, String> {
    let Err(error) = serde_json::from_str::<Value>(text) else {
        return serde_json::from_str::<Value>(text).map(crate::util::ordered).map_err(|_| v8_json_error(text));
    };
    let mended = if error.to_string().contains("out of range") { overflowing_as_null(text) } else { lone_surrogates_as_replacement(text) };
    serde_json::from_str::<Value>(&mended).map(crate::util::ordered).map_err(|_| v8_json_error(text))
}

/// Rust text can't hold half of a surrogate pair, which JavaScript's can: an escape that is one is
/// read as U+FFFD.
fn lone_surrogates_as_replacement(text: &str) -> String {
    let units: Vec<char> = text.chars().collect();
    let hex = |at: usize| -> Option<u32> {
        let digits: String = units.get(at..at + 4)?.iter().collect();
        u32::from_str_radix(&digits, 16).ok()
    };
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    while at < units.len() {
        if units[at] == '\\' && at + 1 < units.len() {
            if units[at + 1] == 'u'
                && let Some(code) = hex(at + 2)
                && (0xD800..0xE000).contains(&code)
            {
                let paired = (0xD800..0xDC00).contains(&code)
                    && units.get(at + 6) == Some(&'\\')
                    && units.get(at + 7) == Some(&'u')
                    && hex(at + 8).is_some_and(|low| (0xDC00..0xE000).contains(&low));
                if paired {
                    out.extend(&units[at..at + 12]);
                    at += 12;
                } else {
                    out.push_str("\\uFFFD");
                    at += 6;
                }
                continue;
            }
            out.push(units[at]);
            out.push(units[at + 1]);
            at += 2;
            continue;
        }
        out.push(units[at]);
        at += 1;
    }
    out
}

fn overflowing_as_null(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.char_indices().peekable();
    let mut in_string = false;
    while let Some((at, c)) = chars.next() {
        if in_string {
            out.push(c);
            match c {
                '\\' => {
                    if let Some((_, next)) = chars.next() {
                        out.push(next);
                    }
                }
                '"' => in_string = false,
                _ => {}
            }
        } else if c == '"' {
            in_string = true;
            out.push(c);
        } else if c == '-' || c.is_ascii_digit() {
            let mut end = at + c.len_utf8();
            while let Some(&(next_at, next)) = chars.peek() {
                if next.is_ascii_digit() || matches!(next, '+' | '-' | '.' | 'e' | 'E') {
                    end = next_at + next.len_utf8();
                    chars.next();
                } else {
                    break;
                }
            }
            let token = &text[at..end];
            if token.parse::<f64>().is_ok_and(f64::is_infinite) { out.push_str("null") } else { out.push_str(token) }
        } else {
            out.push(c);
        }
    }
    out
}

/// The words with which V8 (Node's `JSON.parse`) refuses a text, as `error.message` has them. The
/// text is known to be refused; what is said of it follows V8's parser step by step: where it
/// stands, what it expected, and for a stray character a piece of the text around it.
pub(crate) fn v8_json_error(text: &str) -> String {
    let source: Vec<u16> = text.encode_utf16().collect();
    let mut parser = V8Json { source: &source, at: 0 };
    match parser.value().and_then(|()| {
        parser.skip();
        if parser.at < source.len() { Err(parser.expected("Unexpected non-whitespace character after JSON")) } else { Ok(()) }
    }) {
        Err(message) => message,
        // Something V8 reads and serde_json does not (a lone surrogate in an escape).
        Ok(()) => "Bad Unicode escape in JSON".to_owned(),
    }
}

struct V8Json<'a> {
    source: &'a [u16],
    at: usize,
}

impl V8Json<'_> {
    fn peek(&self) -> Option<u16> {
        self.source.get(self.at).copied()
    }

    fn skip(&mut self) {
        while matches!(self.peek(), Some(0x20 | 0x09 | 0x0a | 0x0d)) {
            self.at += 1;
        }
    }

    /// "... at position N (line L column C)".
    fn where_is(&self, position: usize) -> String {
        let (mut line, mut start, mut index) = (1, 0, 0);
        while index < position.min(self.source.len()) {
            let unit = self.source[index];
            if unit == 0x0d && self.source.get(index + 1) == Some(&0x0a) {
                index += 1;
            }
            if unit == 0x0a || unit == 0x0d {
                line += 1;
                start = index + 1;
            }
            index += 1;
        }
        format!("{position} (line {line} column {})", position - start + 1)
    }

    /// The refusal for the character the parser stands at: with its own sentence when it has one,
    /// else by what the character is.
    fn say(&self) -> String {
        let position = self.at;
        let Some(unit) = self.peek() else { return "Unexpected end of JSON input".to_owned() };
        match unit {
            0x22 => format!("Unexpected string in JSON at position {}", self.where_is(position)),
            0x2d | 0x30..=0x39 => format!("Unexpected number in JSON at position {}", self.where_is(position)),
            _ => {
                let whole = String::from_utf16_lossy(self.source);
                if matches!(whole.as_str(), "NaN" | "Infinity" | "undefined") {
                    return format!("\"{whole}\" is not valid JSON");
                }
                let character = String::from_utf16_lossy(&[unit]);
                let length = self.source.len();
                let piece = |from: usize, to: usize| String::from_utf16_lossy(&self.source[from..to.min(length)]);
                if length < 21 {
                    format!("Unexpected token '{character}', \"{whole}\" is not valid JSON")
                } else if position < 10 {
                    format!("Unexpected token '{character}', \"{}\"... is not valid JSON", piece(0, position + 10))
                } else if position < length - 10 {
                    format!("Unexpected token '{character}', ...\"{}\"... is not valid JSON", piece(position - 10, position + 10))
                } else {
                    format!("Unexpected token '{character}', ...\"{}\" is not valid JSON", piece(position - 10, length))
                }
            }
        }
    }

    /// A refusal that has its own sentence, followed by where the parser stands.
    fn expected(&self, sentence: &str) -> String {
        format!("{sentence} at position {}", self.where_is(self.at))
    }

    fn value(&mut self) -> Result<(), String> {
        self.skip();
        match self.peek() {
            Some(0x22) => self.string(),
            Some(0x2d | 0x30..=0x39) => self.number(),
            Some(0x7b) => self.object(),
            Some(0x5b) => self.array(),
            Some(0x74) => self.literal("true"),
            Some(0x66) => self.literal("false"),
            Some(0x6e) => self.literal("null"),
            _ => Err(self.say()),
        }
    }

    fn literal(&mut self, word: &str) -> Result<(), String> {
        for expected in word.bytes() {
            if self.peek() != Some(u16::from(expected)) {
                return Err(self.say());
            }
            self.at += 1;
        }
        Ok(())
    }

    fn object(&mut self) -> Result<(), String> {
        self.at += 1;
        self.skip();
        if self.peek() == Some(0x7d) {
            self.at += 1;
            return Ok(());
        }
        if self.peek() != Some(0x22) {
            return Err(self.expected("Expected property name or '}' in JSON"));
        }
        loop {
            self.string()?;
            self.skip();
            if self.peek() != Some(0x3a) {
                return Err(self.expected("Expected ':' after property name in JSON"));
            }
            self.at += 1;
            self.value()?;
            self.skip();
            match self.peek() {
                Some(0x2c) => {
                    self.at += 1;
                    self.skip();
                    if self.peek() != Some(0x22) {
                        return Err(self.expected("Expected double-quoted property name in JSON"));
                    }
                }
                Some(0x7d) => {
                    self.at += 1;
                    return Ok(());
                }
                _ => return Err(self.expected("Expected ',' or '}' after property value in JSON")),
            }
        }
    }

    fn array(&mut self) -> Result<(), String> {
        self.at += 1;
        self.skip();
        if self.peek() == Some(0x5d) {
            self.at += 1;
            return Ok(());
        }
        loop {
            self.value()?;
            self.skip();
            match self.peek() {
                Some(0x2c) => self.at += 1,
                Some(0x5d) => {
                    self.at += 1;
                    return Ok(());
                }
                _ => return Err(self.expected("Expected ',' or ']' after array element in JSON")),
            }
        }
    }

    fn string(&mut self) -> Result<(), String> {
        self.at += 1;
        loop {
            match self.peek() {
                None => return Err(self.expected("Unterminated string in JSON")),
                Some(0x22) => {
                    self.at += 1;
                    return Ok(());
                }
                Some(unit) if unit < 0x20 => return Err(self.expected("Bad control character in string literal in JSON")),
                Some(0x5c) => {
                    self.at += 1;
                    match self.peek() {
                        Some(0x22 | 0x5c | 0x2f | 0x62 | 0x66 | 0x6e | 0x72 | 0x74) => self.at += 1,
                        Some(0x75) => {
                            self.at += 1;
                            for _ in 0..4 {
                                if !self.peek().is_some_and(|unit| char::from_u32(u32::from(unit)).is_some_and(|c| c.is_ascii_hexdigit())) {
                                    return Err(self.expected("Bad Unicode escape in JSON"));
                                }
                                self.at += 1;
                            }
                        }
                        None => return Err(self.say()),
                        Some(_) => return Err(self.expected("Bad escaped character in JSON")),
                    }
                }
                Some(_) => self.at += 1,
            }
        }
    }

    fn digits(&mut self) -> bool {
        let start = self.at;
        while matches!(self.peek(), Some(0x30..=0x39)) {
            self.at += 1;
        }
        self.at > start
    }

    fn number(&mut self) -> Result<(), String> {
        if self.peek() == Some(0x2d) {
            self.at += 1;
            if !matches!(self.peek(), Some(0x30..=0x39)) {
                return Err(self.expected("No number after minus sign in JSON"));
            }
        }
        if self.peek() == Some(0x30) {
            self.at += 1;
            if matches!(self.peek(), Some(0x30..=0x39)) {
                return Err(self.say());
            }
        } else {
            self.digits();
        }
        if self.peek() == Some(0x2e) {
            self.at += 1;
            if !self.digits() {
                return Err(self.expected("Unterminated fractional number in JSON"));
            }
        }
        if matches!(self.peek(), Some(0x65 | 0x45)) {
            self.at += 1;
            if matches!(self.peek(), Some(0x2b | 0x2d)) {
                self.at += 1;
            }
            if !self.digits() {
                return Err(self.expected("Exponent part is missing a number in JSON"));
            }
        }
        Ok(())
    }
}

/// The order of ASCII characters in the collation `localeCompare` uses (ICU's root order): white
/// space and punctuation, then digits, then letters, a letter before its capital.
const COLLATION_ORDER: &str = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789abcdefghijklmnopqrstuvwxyz";

/// What of a character counts first, then second (its accents) and last (its case).
fn collation_parts(text: &str) -> (Vec<u32>, Vec<u32>, Vec<u8>) {
    use unicode_normalization::UnicodeNormalization as _;
    let (mut primary, mut secondary, mut tertiary) = (Vec::new(), Vec::new(), Vec::new());
    for c in text.nfd() {
        if c.is_control() {
            continue;
        }
        if unicode_normalization::char::is_combining_mark(c) {
            // An accent goes with the letter before it.
            if let Some(last) = secondary.last_mut() {
                *last = *last * 1_000 + (c as u32 % 1_000) + 1;
            }
            continue;
        }
        let lower = c.to_lowercase().next().unwrap_or(c);
        primary.push(COLLATION_ORDER.find(lower).map_or(1_000 + lower as u32, |at| at as u32));
        secondary.push(0);
        tertiary.push(u8::from(c != lower));
    }
    (primary, secondary, tertiary)
}

/// `a.localeCompare(b)` as Node answers it with the default (English) collation: by letters first
/// without regard to case or accents, then by accents, then by case with the small letter first.
pub(crate) fn locale_compare(a: &str, b: &str) -> Ordering {
    let (x, y) = (collation_parts(a), collation_parts(b));
    x.0.cmp(&y.0).then_with(|| x.1.cmp(&y.1)).then_with(|| x.2.cmp(&y.2))
}

/// `a.localeCompare(b, undefined, { numeric: true })`: a run of digits counts by its value, so
/// "Aisle 2" comes before "Aisle 10". What the numbers leave equal is decided as `locale_compare` does.
pub(crate) fn locale_compare_numeric(a: &str, b: &str) -> Ordering {
    numeric_primary(a).cmp(&numeric_primary(b)).then_with(|| locale_compare(a, b))
}

/// The first level of the collation with each run of digits as one weight and its value.
fn numeric_primary(text: &str) -> Vec<u32> {
    let digit = COLLATION_ORDER.find('0').map_or(0, |at| at as u32);
    let mut out = Vec::new();
    let mut rest = text;
    while !rest.is_empty() {
        let digits = rest.find(|c: char| c.is_ascii_digit()).unwrap_or(rest.len());
        if digits > 0 {
            out.extend(collation_parts(&rest[..digits]).0);
            rest = &rest[digits..];
            continue;
        }
        let end = rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len());
        let run = rest[..end].trim_start_matches('0');
        out.push(digit);
        out.push(run.len() as u32);
        out.extend(run.bytes().map(u32::from));
        rest = &rest[end..];
    }
    out
}
