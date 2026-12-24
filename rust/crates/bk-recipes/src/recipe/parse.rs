//! The strict JSON parser recipes are read with (`parseRecipeJsonStrict` of `link/a2ui-recipe.mjs`).
//!
//! It refuses duplicate keys and the keys that reach an object's prototype, and says where a fault
//! is by JSON Pointer. Offsets are UTF-16 units, as the JavaScript counts them.

use bk_base::{Map, Value, json};

use super::{LIMITS, Problem};
use crate::util::{forbidden, join, ordered};

/// Reads a recipe's JSON text.
pub fn parse_recipe_json_strict(text: &str) -> Result<Value, Vec<Problem>> {
    if text.len() > LIMITS.max_recipe_bytes {
        return Err(vec![Problem::new("", format!("Recipe JSON exceeds {} bytes.", LIMITS.max_recipe_bytes))]);
    }
    let units: Vec<u16> = text.encode_utf16().collect();
    let mut parser = Parser { units: &units, at: 0 };
    let outcome = parser.value("", 0).and_then(|value| {
        parser.skip_space();
        if parser.at < units.len() { Err(Problem::new("", format!("Unexpected trailing characters at offset {}.", parser.at))) } else { Ok(value) }
    });
    outcome.map(ordered).map_err(|problem| vec![problem])
}

struct Parser<'a> {
    units: &'a [u16],
    at: usize,
}

type Step<T> = Result<T, Problem>;

impl Parser<'_> {
    fn peek(&self) -> Option<u16> {
        self.units.get(self.at).copied()
    }

    fn is(&self, ch: char) -> bool {
        self.peek() == Some(ch as u16)
    }

    fn skip_space(&mut self) {
        while matches!(self.peek(), Some(0x20 | 0x09 | 0x0a | 0x0d)) {
            self.at += 1;
        }
    }

    fn starts_with(&self, word: &str) -> bool {
        word.encode_utf16().enumerate().all(|(offset, unit)| self.units.get(self.at + offset) == Some(&unit))
    }

    fn string(&mut self, path: &str) -> Step<String> {
        if !self.is('"') {
            return Err(Problem::new(path, format!("Expected string at offset {}.", self.at)));
        }
        let start = self.at;
        self.at += 1;
        while self.at < self.units.len() {
            let unit = self.units[self.at];
            if unit == '\\' as u16 {
                self.at += 2;
                if self.at > self.units.len() {
                    return Err(Problem::new(path, "Unterminated escape sequence in string."));
                }
                continue;
            }
            if unit == '"' as u16 {
                self.at += 1;
                return decode_literal(&self.units[start..self.at]).map_err(|message| Problem::new(path, format!("Invalid string literal: {message}")));
            }
            if unit < 0x20 {
                return Err(Problem::new(path, format!("Unescaped control character in string at offset {}.", self.at)));
            }
            self.at += 1;
        }
        Err(Problem::new(path, "Unterminated string literal."))
    }

    fn value(&mut self, path: &str, depth: usize) -> Step<Value> {
        self.skip_space();
        if depth > 40 {
            return Err(Problem::new(path, "JSON nesting depth exceeds safe parser limit."));
        }
        let Some(unit) = self.peek() else {
            return Err(Problem::new(path, "Unexpected end of JSON input."));
        };
        match char::from_u32(u32::from(unit)).unwrap_or('\u{fffd}') {
            '{' => self.object(path, depth + 1),
            '[' => self.array(path, depth + 1),
            '"' => self.string(path).map(Value::String),
            't' if self.starts_with("true") => {
                self.at += 4;
                Ok(Value::Bool(true))
            }
            'f' if self.starts_with("false") => {
                self.at += 5;
                Ok(Value::Bool(false))
            }
            'n' if self.starts_with("null") => {
                self.at += 4;
                Ok(Value::Null)
            }
            '-' | '0'..='9' => self.number(path),
            other => Err(Problem::new(path, format!("Unexpected token \"{other}\" at offset {}.", self.at))),
        }
    }

    /// `-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?` at the cursor.
    fn number(&mut self, path: &str) -> Step<Value> {
        let digit = |at: usize| self.units.get(at).is_some_and(|unit| (0x30..=0x39).contains(unit));
        let mut end = self.at;
        if self.units.get(end) == Some(&('-' as u16)) {
            end += 1;
        }
        if self.units.get(end) == Some(&('0' as u16)) {
            end += 1;
        } else if self.units.get(end).is_some_and(|unit| (0x31..=0x39).contains(unit)) {
            while digit(end) {
                end += 1;
            }
        } else {
            return Err(Problem::new(path, format!("Invalid number at offset {}.", self.at)));
        }
        if self.units.get(end) == Some(&('.' as u16)) && digit(end + 1) {
            end += 1;
            while digit(end) {
                end += 1;
            }
        }
        if matches!(self.units.get(end), Some(&unit) if unit == 'e' as u16 || unit == 'E' as u16) {
            let mut at = end + 1;
            if matches!(self.units.get(at), Some(&unit) if unit == '+' as u16 || unit == '-' as u16) {
                at += 1;
            }
            if digit(at) {
                while digit(at) {
                    at += 1;
                }
                end = at;
            }
        }
        let literal = String::from_utf16_lossy(&self.units[self.at..end]);
        self.at = end;
        match literal.parse::<f64>() {
            Ok(number) if number.is_finite() => Ok(json::number(number)),
            _ => Err(Problem::new(path, format!("Non-finite number \"{literal}\"."))),
        }
    }

    fn object(&mut self, path: &str, depth: usize) -> Step<Value> {
        self.at += 1;
        self.skip_space();
        let mut fields = Map::new();
        if self.is('}') {
            self.at += 1;
            return Ok(Value::Object(fields));
        }
        while self.at < self.units.len() {
            self.skip_space();
            if !self.is('"') {
                return Err(Problem::new(path, format!("Expected object key at offset {}.", self.at)));
            }
            let key = self.string(path)?;
            let child = join(path, &key);
            if forbidden(&key) {
                return Err(Problem::new(child, format!("Forbidden property key \"{key}\".")));
            }
            if fields.contains_key(&key) {
                return Err(Problem::new(child, format!("Duplicate object key \"{key}\".")));
            }
            self.skip_space();
            if !self.is(':') {
                return Err(Problem::new(child, format!("Expected \":\" after key \"{key}\".")));
            }
            self.at += 1;
            let value = self.value(&child, depth)?;
            fields.insert(key, value);
            self.skip_space();
            if self.is(',') {
                self.at += 1;
                continue;
            }
            if self.is('}') {
                self.at += 1;
                return Ok(Value::Object(fields));
            }
            return Err(Problem::new(path, format!("Expected \",\" or \"}}\" at offset {}.", self.at)));
        }
        Err(Problem::new(path, "Unterminated JSON object."))
    }

    fn array(&mut self, path: &str, depth: usize) -> Step<Value> {
        self.at += 1;
        self.skip_space();
        let mut items = Vec::new();
        if self.is(']') {
            self.at += 1;
            return Ok(Value::Array(items));
        }
        while self.at < self.units.len() {
            let value = self.value(&join(path, items.len()), depth)?;
            items.push(value);
            self.skip_space();
            if self.is(',') {
                self.at += 1;
                continue;
            }
            if self.is(']') {
                self.at += 1;
                return Ok(Value::Array(items));
            }
            return Err(Problem::new(path, format!("Expected \",\" or \"]\" at offset {}.", self.at)));
        }
        Err(Problem::new(path, "Unterminated JSON array."))
    }
}

/// `JSON.parse` of one string literal, with the words V8 uses for the faults that can get here:
/// an unescaped control character was refused before, so only a bad escape is left.
fn decode_literal(literal: &[u16]) -> Result<String, String> {
    let fault = |what: &str, position: usize| {
        let before = &literal[..position.min(literal.len())];
        let line = 1 + before.iter().filter(|unit| **unit == 0x0a).count();
        let column = 1 + before.iter().rev().take_while(|unit| **unit != 0x0a).count();
        format!("{what} in JSON at position {position} (line {line} column {column})")
    };
    let mut out: Vec<u16> = Vec::with_capacity(literal.len());
    let mut at = 1;
    let end = literal.len() - 1;
    while at < end {
        let unit = literal[at];
        if unit != '\\' as u16 {
            out.push(unit);
            at += 1;
            continue;
        }
        let Some(&escaped) = literal.get(at + 1).filter(|_| at + 1 < end) else {
            return Err("Unexpected end of JSON input".into());
        };
        at += 2;
        let plain = match char::from_u32(u32::from(escaped)) {
            Some('"') => '"' as u16,
            Some('\\') => '\\' as u16,
            Some('/') => '/' as u16,
            Some('b') => 0x08,
            Some('f') => 0x0c,
            Some('n') => 0x0a,
            Some('r') => 0x0d,
            Some('t') => 0x09,
            Some('u') => {
                let mut code = 0u32;
                for offset in 0..4 {
                    let digit =
                        literal.get(at + offset).filter(|_| at + offset < end).and_then(|unit| char::from_u32(u32::from(*unit))).and_then(|c| c.to_digit(16));
                    match digit {
                        Some(digit) => code = code * 16 + digit,
                        None => return Err(fault("Bad Unicode escape", at + offset)),
                    }
                }
                at += 4;
                out.push(code as u16);
                continue;
            }
            _ => return Err(fault("Bad escaped character", at - 1)),
        };
        out.push(plain);
    }
    Ok(String::from_utf16_lossy(&out))
}
