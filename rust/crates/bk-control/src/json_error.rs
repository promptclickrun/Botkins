//! What `JSON.parse` says for text that isn't JSON: the words of V8 (Node 24), which a person reads
//! when `botkins config set` is given a list that doesn't parse, or a body is not a call.

/// The first thing wrong with `text` as JSON, in V8's words, or nothing when it is JSON.
pub fn message(text: &str) -> Option<String> {
    let mut parser = Parser { units: text.encode_utf16().collect(), at: 0 };
    let outcome = parser.document();
    outcome.err().map(|failure| parser.say(&failure))
}

enum Failure {
    /// "Unexpected end of JSON input".
    End,
    /// A character that cannot start or continue what is being read.
    Token(usize),
    /// A sentence that ends "in JSON at position N (line L column C)".
    At(&'static str, usize),
}

struct Parser {
    units: Vec<u16>,
    at: usize,
}

type Step = Result<(), Failure>;

impl Parser {
    fn peek(&self) -> Option<u16> {
        self.units.get(self.at).copied()
    }

    fn is(&self, unit: char) -> bool {
        self.peek() == Some(unit as u16)
    }

    fn skip(&mut self) {
        while matches!(self.peek(), Some(0x20 | 0x09 | 0x0a | 0x0d)) {
            self.at += 1;
        }
    }

    fn document(&mut self) -> Step {
        self.value()?;
        self.skip();
        if self.at < self.units.len() { Err(Failure::At("Unexpected non-whitespace character after JSON", self.at)) } else { Ok(()) }
    }

    fn value(&mut self) -> Step {
        self.skip();
        match self.peek() {
            None => Err(Failure::End),
            Some(0x22) => self.string(),
            Some(0x7b) => self.object(),
            Some(0x5b) => self.array(),
            Some(0x2d | 0x30..=0x39) => self.number(),
            Some(0x74) => self.literal("true"),
            Some(0x66) => self.literal("false"),
            Some(0x6e) => self.literal("null"),
            Some(_) => Err(Failure::Token(self.at)),
        }
    }

    fn literal(&mut self, word: &str) -> Step {
        for expected in word.encode_utf16() {
            match self.peek() {
                None => return Err(Failure::End),
                Some(unit) if unit == expected => self.at += 1,
                Some(_) => return Err(Failure::Token(self.at)),
            }
        }
        Ok(())
    }

    fn digits(&mut self) -> bool {
        let start = self.at;
        while matches!(self.peek(), Some(0x30..=0x39)) {
            self.at += 1;
        }
        self.at > start
    }

    fn number(&mut self) -> Step {
        if self.is('-') {
            self.at += 1;
            if !matches!(self.peek(), Some(0x30..=0x39)) {
                return Err(Failure::At("No number after minus sign", self.at));
            }
        }
        if self.is('0') {
            self.at += 1;
            if matches!(self.peek(), Some(0x30..=0x39)) {
                return Err(Failure::At("Unexpected number", self.at));
            }
        } else {
            self.digits();
        }
        if self.is('.') {
            self.at += 1;
            if !self.digits() {
                return Err(Failure::At("Unterminated fractional number", self.at));
            }
        }
        if self.is('e') || self.is('E') {
            self.at += 1;
            if self.is('+') || self.is('-') {
                self.at += 1;
            }
            if !self.digits() {
                return Err(Failure::At("Exponent part is missing a number", self.at));
            }
        }
        Ok(())
    }

    fn string(&mut self) -> Step {
        self.at += 1;
        loop {
            match self.peek() {
                None => return Err(Failure::At("Unterminated string", self.units.len())),
                Some(0x22) => {
                    self.at += 1;
                    return Ok(());
                }
                Some(unit) if unit < 0x20 => return Err(Failure::At("Bad control character in string literal", self.at)),
                Some(0x5c) => {
                    self.at += 1;
                    match self.peek() {
                        None => return Err(Failure::End),
                        Some(0x22 | 0x5c | 0x2f | 0x62 | 0x66 | 0x6e | 0x72 | 0x74) => self.at += 1,
                        Some(0x75) => {
                            self.at += 1;
                            for _ in 0..4 {
                                match self.peek().and_then(|unit| char::from_u32(unit.into())).filter(char::is_ascii_hexdigit) {
                                    Some(_) => self.at += 1,
                                    None => return Err(Failure::At("Bad Unicode escape", self.at)),
                                }
                            }
                        }
                        Some(_) => return Err(Failure::At("Bad escaped character", self.at)),
                    }
                }
                Some(_) => self.at += 1,
            }
        }
    }

    fn array(&mut self) -> Step {
        self.at += 1;
        self.skip();
        match self.peek() {
            None => return Err(Failure::End),
            Some(0x5d) => {
                self.at += 1;
                return Ok(());
            }
            Some(_) => {}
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
                _ => return Err(Failure::At("Expected ',' or ']' after array element", self.at)),
            }
        }
    }

    fn object(&mut self) -> Step {
        self.at += 1;
        self.skip();
        if self.is('}') {
            self.at += 1;
            return Ok(());
        }
        if !self.is('"') {
            return Err(Failure::At("Expected property name or '}'", self.at));
        }
        loop {
            self.string()?;
            self.skip();
            if !self.is(':') {
                return Err(Failure::At("Expected ':' after property name", self.at));
            }
            self.at += 1;
            self.value()?;
            self.skip();
            match self.peek() {
                Some(0x2c) => {
                    self.at += 1;
                    self.skip();
                    if !self.is('"') {
                        return Err(Failure::At("Expected double-quoted property name", self.at));
                    }
                }
                Some(0x7d) => {
                    self.at += 1;
                    return Ok(());
                }
                _ => return Err(Failure::At("Expected ',' or '}' after property value", self.at)),
            }
        }
    }

    /// V8's sentence for a failure.
    fn say(&self, failure: &Failure) -> String {
        match failure {
            Failure::End => "Unexpected end of JSON input".into(),
            Failure::At(what, at) => {
                let before = &self.units[..(*at).min(self.units.len())];
                let line = before.iter().filter(|unit| **unit == 0x0a).count() + 1;
                let column = before.len() - before.iter().rposition(|unit| *unit == 0x0a).map_or(0, |last| last + 1) + 1;
                // V8 words this one without "in JSON".
                let joint = if what.ends_with("after JSON") { "" } else { " in JSON" };
                format!("{what}{joint} at position {at} (line {line} column {column})")
            }
            Failure::Token(at) => self.token(*at),
        }
    }

    fn token(&self, at: usize) -> String {
        let all = String::from_utf16_lossy(&self.units);
        if matches!(all.as_str(), "NaN" | "Infinity" | "undefined") {
            return format!("\"{all}\" is not valid JSON");
        }
        // A half of a surrogate pair is shown as the replacement character, as V8 shows it.
        let token = String::from_utf16_lossy(&self.units[at..at + 1]);
        let length = self.units.len();
        let part = |from: usize, to: usize| String::from_utf16_lossy(&self.units[from..to]);
        if length < 21 {
            return format!("Unexpected token '{token}', \"{all}\" is not valid JSON");
        }
        if at < 10 {
            format!("Unexpected token '{token}', \"{}\"... is not valid JSON", part(0, at + 10))
        } else if at < length - 10 {
            format!("Unexpected token '{token}', ...\"{}\"... is not valid JSON", part(at - 10, at + 10))
        } else {
            format!("Unexpected token '{token}', ...\"{}\" is not valid JSON", part(at - 10, length))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::message;

    #[test]
    fn good_json_has_nothing_to_say() {
        for text in ["1", "-0.5e+3", "\"a\\u00e9\"", "[]", "{}", " [1, {\"a\": [null, true, false]}] ", "\"\\ud83d\\ude00\""] {
            assert_eq!(message(text), None, "{text}");
        }
    }
}
