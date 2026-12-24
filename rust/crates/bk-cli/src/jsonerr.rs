//! The sentence V8 gives when `JSON.parse` refuses a text. The command line quotes it when a file or a value that a person
//! typed is not JSON, so it is said as Node says it.

struct Parser<'a> {
    text: &'a [u16],
    at: usize,
}

type Failure = String;

const CONTEXT: usize = 10;

impl Parser<'_> {
    fn peek(&self) -> Option<u16> {
        self.text.get(self.at).copied()
    }

    fn skip_space(&mut self) {
        while matches!(self.peek(), Some(0x20 | 0x09 | 0x0a | 0x0d)) {
            self.at += 1;
        }
    }

    fn place(&self, at: usize) -> String {
        let before = &self.text[..at.min(self.text.len())];
        let line = before.iter().filter(|unit| **unit == 0x0a).count() + 1;
        let start = before.iter().rposition(|unit| *unit == 0x0a).map_or(0, |found| found + 1);
        format!("position {at} (line {line} column {})", at - start + 1)
    }

    fn said(&self, what: &str) -> Failure {
        format!("{what} in JSON at {}", self.place(self.at))
    }

    fn unexpected(&self) -> Failure {
        let Some(unit) = self.peek() else { return "Unexpected end of JSON input".to_owned() };
        let whole = String::from_utf16_lossy(self.text);
        if matches!(whole.as_str(), "NaN" | "Infinity" | "undefined") {
            return format!("\"{whole}\" is not valid JSON");
        }
        let token = String::from_utf16_lossy(&[unit]);
        if unit == u16::from(b'"') {
            return self.said("Unexpected string");
        }
        if unit == u16::from(b'-') || (0x30..=0x39).contains(&unit) {
            return self.said("Unexpected number");
        }
        let length = self.text.len();
        let slice = |from: usize, to: usize| String::from_utf16_lossy(&self.text[from..to]);
        if length < CONTEXT * 2 + 1 {
            format!("Unexpected token '{token}', \"{whole}\" is not valid JSON")
        } else if self.at < CONTEXT {
            format!("Unexpected token '{token}', \"{}\"... is not valid JSON", slice(0, self.at + CONTEXT))
        } else if self.at < length - CONTEXT {
            format!("Unexpected token '{token}', ...\"{}\"... is not valid JSON", slice(self.at - CONTEXT, self.at + CONTEXT))
        } else {
            format!("Unexpected token '{token}', ...\"{}\" is not valid JSON", slice(self.at - CONTEXT, length))
        }
    }

    fn literal(&mut self, word: &str) -> Result<(), Failure> {
        for expected in word.encode_utf16() {
            if self.peek() != Some(expected) {
                return Err(self.unexpected());
            }
            self.at += 1;
        }
        Ok(())
    }

    fn string(&mut self) -> Result<(), Failure> {
        self.at += 1;
        loop {
            match self.peek() {
                None => return Err(self.said("Unterminated string")),
                Some(0x22) => {
                    self.at += 1;
                    return Ok(());
                }
                Some(unit) if unit < 0x20 => return Err(self.said("Bad control character in string literal")),
                Some(0x5c) => {
                    self.at += 1;
                    match self.peek() {
                        Some(0x22 | 0x5c | 0x2f | 0x62 | 0x66 | 0x6e | 0x72 | 0x74) => self.at += 1,
                        Some(0x75) => {
                            self.at += 1;
                            for _ in 0..4 {
                                if !self.peek().is_some_and(|unit| char::from_u32(u32::from(unit)).is_some_and(|c| c.is_ascii_hexdigit())) {
                                    return Err(self.said("Bad Unicode escape"));
                                }
                                self.at += 1;
                            }
                        }
                        None => return Err(self.said("Unterminated string")),
                        Some(_) => return Err(self.said("Bad escaped character")),
                    }
                }
                Some(_) => self.at += 1,
            }
        }
    }

    fn digits(&mut self) -> usize {
        let start = self.at;
        while self.peek().is_some_and(|unit| (0x30..=0x39).contains(&unit)) {
            self.at += 1;
        }
        self.at - start
    }

    fn number(&mut self) -> Result<(), Failure> {
        if self.peek() == Some(0x2d) {
            self.at += 1;
            if !self.peek().is_some_and(|unit| (0x30..=0x39).contains(&unit)) {
                return Err(self.said("No number after minus sign"));
            }
        }
        if self.peek() == Some(0x30) {
            self.at += 1;
            if self.peek().is_some_and(|unit| (0x30..=0x39).contains(&unit)) {
                return Err(self.said("Unexpected number"));
            }
        } else {
            self.digits();
        }
        if self.peek() == Some(0x2e) {
            self.at += 1;
            if self.digits() == 0 {
                return Err(self.said("Unterminated fractional number"));
            }
        }
        if matches!(self.peek(), Some(0x65 | 0x45)) {
            self.at += 1;
            if matches!(self.peek(), Some(0x2b | 0x2d)) {
                self.at += 1;
            }
            if self.digits() == 0 {
                return Err(self.said("Exponent part is missing a number"));
            }
        }
        Ok(())
    }

    fn value(&mut self) -> Result<(), Failure> {
        self.skip_space();
        match self.peek() {
            Some(0x22) => self.string(),
            Some(0x2d | 0x30..=0x39) => self.number(),
            Some(0x74) => self.literal("true"),
            Some(0x66) => self.literal("false"),
            Some(0x6e) => self.literal("null"),
            Some(0x5b) => {
                self.at += 1;
                self.skip_space();
                if self.peek() == Some(0x5d) {
                    self.at += 1;
                    return Ok(());
                }
                loop {
                    self.value()?;
                    self.skip_space();
                    match self.peek() {
                        Some(0x2c) => self.at += 1,
                        Some(0x5d) => {
                            self.at += 1;
                            return Ok(());
                        }
                        _ => return Err(self.said("Expected ',' or ']' after array element")),
                    }
                }
            }
            Some(0x7b) => {
                self.at += 1;
                self.skip_space();
                if self.peek() == Some(0x7d) {
                    self.at += 1;
                    return Ok(());
                }
                if self.peek() != Some(0x22) {
                    return Err(self.said("Expected property name or '}'"));
                }
                loop {
                    self.string()?;
                    self.skip_space();
                    if self.peek() != Some(0x3a) {
                        return Err(self.said("Expected ':' after property name"));
                    }
                    self.at += 1;
                    self.value()?;
                    self.skip_space();
                    match self.peek() {
                        Some(0x2c) => {
                            self.at += 1;
                            self.skip_space();
                            if self.peek() != Some(0x22) {
                                return Err(self.said("Expected double-quoted property name"));
                            }
                        }
                        Some(0x7d) => {
                            self.at += 1;
                            return Ok(());
                        }
                        _ => return Err(self.said("Expected ',' or '}' after property value")),
                    }
                }
            }
            _ => Err(self.unexpected()),
        }
    }
}

/// What `JSON.parse(text)` says when it throws, or none when the text is JSON.
pub fn message(text: &str) -> Option<String> {
    let units: Vec<u16> = text.encode_utf16().collect();
    let mut parser = Parser { text: &units, at: 0 };
    if let Err(failure) = parser.value() {
        return Some(failure);
    }
    parser.skip_space();
    (parser.at < units.len()).then(|| parser.said("Unexpected non-whitespace character after JSON"))
}
