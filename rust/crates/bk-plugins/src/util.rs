//! Small helpers the other files share: JavaScript's order of an object's keys, hashes, and the
//! sorting JavaScript does on text.

use std::cmp::Ordering;
use std::fmt::Write as _;

use bk_base::{Map, Value};
use sha2::{Digest, Sha256};

/// Whether JavaScript treats the key as an array index (a whole number below 2^32 - 1, written
/// without a leading zero). Such keys come first in an object, in numeric order.
fn index_key(key: &str) -> Option<u64> {
    if key.is_empty() || key.len() > 10 || (key.len() > 1 && key.starts_with('0')) || !key.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    key.parse::<u64>().ok().filter(|number| *number < 4_294_967_295)
}

/// The entries of an object as `Object.entries` lists them: index keys first, then the others in
/// the order they were written.
pub fn entries(map: &Map) -> Vec<(&String, &Value)> {
    let mut indexed: Vec<(u64, &String, &Value)> = Vec::new();
    let mut named: Vec<(&String, &Value)> = Vec::new();
    for (key, value) in map {
        match index_key(key) {
            Some(number) => indexed.push((number, key, value)),
            None => named.push((key, value)),
        }
    }
    indexed.sort_by_key(|(number, ..)| *number);
    indexed.into_iter().map(|(_, key, value)| (key, value)).chain(named).collect()
}

/// `Object.keys`.
pub fn keys(map: &Map) -> Vec<&String> {
    entries(map).into_iter().map(|(key, _)| key).collect()
}

/// `Object.fromEntries`: a later pair with the same key takes the place of the earlier one, which keeps its position.
pub fn from_entries<K: Into<String>, V: Into<Value>>(pairs: impl IntoIterator<Item = (K, V)>) -> Map {
    let mut map = Map::new();
    for (key, value) in pairs {
        map.insert(key.into(), value.into());
    }
    sorted_like_js(map)
}

/// The same object with its index keys first, as JavaScript holds it.
pub fn sorted_like_js(map: Map) -> Map {
    if !map.keys().any(|key| index_key(key).is_some()) {
        return map;
    }
    let mut ordered = Map::new();
    let mut taken: Vec<(String, Value)> = map.into_iter().collect();
    let (indexed, named): (Vec<_>, Vec<_>) = taken.drain(..).partition(|(key, _)| index_key(key).is_some());
    let mut indexed = indexed;
    indexed.sort_by_key(|(key, _)| index_key(key));
    for (key, value) in indexed.into_iter().chain(named) {
        ordered.insert(key, value);
    }
    ordered
}

/// Hex of a hash.
pub fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// `createHash("sha256").update(...).digest("hex")`.
pub fn sha256_hex(bytes: impl AsRef<[u8]>) -> String {
    hex(&Sha256::digest(bytes.as_ref()))
}

/// How JavaScript's default `sort()` and `<` order two texts: by UTF-16 unit.
pub fn cmp_utf16(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// Whether a value is an object that is not a list.
pub fn object(value: &Value) -> Option<&Map> {
    value.as_object()
}

/// `value.length <= max && !value.includes("\0")` for a text.
pub fn text_within(value: &Value, max: usize) -> Option<&str> {
    value.as_str().filter(|text| bk_base::js::len(text) <= max && !text.contains('\0'))
}

/// `JSON.parse(JSON.stringify(value))` for what is already a JSON value: a copy.
pub fn copy(value: &Value) -> Value {
    value.clone()
}

/// [`node_join`] for a path of this computer: Windows reads both separators there and writes its own.
pub fn system_join(parts: &[&str]) -> String {
    if !cfg!(windows) {
        return node_join(parts);
    }
    let slashed: Vec<String> = parts.iter().map(|part| part.replace('\\', "/")).collect();
    // A share's path (`\\server\share`) begins with two separators, and keeps both.
    let share = slashed.iter().find(|part| !part.is_empty()).is_some_and(|part| part.starts_with("//") && !part.starts_with("///"));
    let path = node_join(&slashed.iter().map(String::as_str).collect::<Vec<_>>()).replace('/', "\\");
    if share { format!("\\{path}") } else { path }
}

/// Node's `path.posix.join(base, rest)`: the parts joined with "/", then "." and ".." resolved and
/// repeated "/" made one. A path that ends in "/" keeps it, and an empty result is ".".
pub fn node_join(parts: &[&str]) -> String {
    let joined = parts.iter().filter(|part| !part.is_empty()).copied().collect::<Vec<_>>().join("/");
    if joined.is_empty() {
        return ".".to_owned();
    }
    let absolute = joined.starts_with('/');
    let trailing = joined.ends_with('/');
    let mut stack: Vec<&str> = Vec::new();
    for part in joined.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if stack.last().is_some_and(|last| *last != "..") {
                    stack.pop();
                } else if !absolute {
                    stack.push("..");
                }
            }
            other => stack.push(other),
        }
    }
    let mut path = stack.join("/");
    if path.is_empty() && !absolute {
        path = ".".to_owned();
    }
    if trailing && !path.is_empty() && path != "/" {
        path.push('/');
    }
    if absolute { format!("/{path}") } else { path }
}

/// `JSON.parse(text)`, or nothing when it refuses. A number too large for a double is `Infinity` in
/// JavaScript (and `null` once written again, which is all that is done with it here), where the
/// parser of serde_json refuses it; it is read as `null`.
pub fn parse_json(text: &str) -> Option<Value> {
    match serde_json::from_str::<Value>(text) {
        Ok(value) => Some(value),
        Err(error) if error.to_string().contains("out of range") => serde_json::from_str(&overflowing_as_null(text)).ok(),
        Err(_) => None,
    }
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
pub fn v8_json_error(text: &str) -> String {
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
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    let (x, y) = (collation_parts(a), collation_parts(b));
    x.0.cmp(&y.0).then_with(|| x.1.cmp(&y.1)).then_with(|| x.2.cmp(&y.2))
}

#[cfg(test)]
mod joining {
    use super::system_join;

    #[test]
    fn a_path_of_this_computer_keeps_its_drive_or_share() {
        if cfg!(windows) {
            assert_eq!(system_join(&[r"C:\Users\a\data", "skills"]), r"C:\Users\a\data\skills");
            assert_eq!(system_join(&[r"\\server\share\data", "skills/x"]), r"\\server\share\data\skills\x");
        } else {
            assert_eq!(system_join(&["/home/a/data", "skills"]), "/home/a/data/skills");
        }
    }
}
