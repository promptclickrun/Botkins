//! The tokens of an HTML fragment, as the HTML standard's tokenizer makes them (what parse5 reads).
//!
//! Only what the tree builder needs of them: tags with their attributes, runs of text with their character
//! references decoded, and the places where a comment or a doctype was. What a comment says is dropped.

use super::entities::NAMED;

/// What the tokenizer reads text as, as the tree builder asks for it after a start tag.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Mode {
    Data,
    /// `<textarea>` and `<title>`: text, with character references.
    Rcdata,
    /// `<style>`, `<xmp>`, `<iframe>`, `<noembed>`, `<noframes>`, `<noscript>`: text, as it is written.
    Rawtext,
    Script,
    Plaintext,
}

#[derive(Clone, Debug)]
pub(super) enum Token {
    Start {
        name: String,
        attrs: Vec<(String, String)>,
        self_closing: bool,
    },
    End {
        name: String,
    },
    Chars(String),
    Comment,
    Doctype,
    /// Something that was read and means nothing (`</>`).
    Skip,
    Eof,
}

pub(super) struct Tokenizer {
    input: Vec<char>,
    at: usize,
    pub(super) mode: Mode,
    last_start: String,
}

fn is_space(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\x0C' | ' ')
}

/// The Windows-1252 characters that numeric references to the C1 controls stand for.
fn windows_1252(code: u32) -> Option<char> {
    let mapped = match code {
        0x80 => 0x20AC,
        0x82 => 0x201A,
        0x83 => 0x0192,
        0x84 => 0x201E,
        0x85 => 0x2026,
        0x86 => 0x2020,
        0x87 => 0x2021,
        0x88 => 0x02C6,
        0x89 => 0x2030,
        0x8A => 0x0160,
        0x8B => 0x2039,
        0x8C => 0x0152,
        0x8E => 0x017D,
        0x91 => 0x2018,
        0x92 => 0x2019,
        0x93 => 0x201C,
        0x94 => 0x201D,
        0x95 => 0x2022,
        0x96 => 0x2013,
        0x97 => 0x2014,
        0x98 => 0x02DC,
        0x99 => 0x2122,
        0x9A => 0x0161,
        0x9B => 0x203A,
        0x9C => 0x0153,
        0x9E => 0x017E,
        0x9F => 0x0178,
        _ => return None,
    };
    char::from_u32(mapped)
}

/// A tag read up to its `>`: name, attributes in source order, self-closing flag.
type TagBody = (String, Vec<(String, String)>, bool);

impl Tokenizer {
    pub(super) fn new(html: &str) -> Self {
        // The input stream: a carriage return and a line feed are one line feed, a lone carriage return is one too.
        let text = html.replace("\r\n", "\n").replace('\r', "\n");
        Self { input: text.chars().collect(), at: 0, mode: Mode::Data, last_start: String::new() }
    }

    fn peek(&self, ahead: usize) -> Option<char> {
        self.input.get(self.at + ahead).copied()
    }

    fn starts_with(&self, text: &str, case_blind: bool) -> bool {
        text.chars()
            .enumerate()
            .all(|(i, wanted)| self.peek(i).is_some_and(|found| if case_blind { found.eq_ignore_ascii_case(&wanted) } else { found == wanted }))
    }

    /// The character reference at `&` (which is at `self.at`): what it stands for and how many characters it takes, or none.
    fn reference(&self, in_attribute: bool) -> Option<(String, usize)> {
        let rest = &self.input[self.at + 1..];
        if rest.first() == Some(&'#') {
            let hex = matches!(rest.get(1), Some('x' | 'X'));
            let start = if hex { 2 } else { 1 };
            let mut end = start;
            let mut code: u32 = 0;
            while let Some(digit) = rest.get(end).and_then(|c| c.to_digit(if hex { 16 } else { 10 })) {
                code = code.saturating_mul(if hex { 16 } else { 10 }).saturating_add(digit).min(0x11_0000);
                end += 1;
            }
            if end == start {
                return None;
            }
            let mut used = end + 1;
            if rest.get(end) == Some(&';') {
                used += 1;
            }
            let value = match code {
                0 => '\u{FFFD}',
                0x80..=0x9F => windows_1252(code).or_else(|| char::from_u32(code)).unwrap_or('\u{FFFD}'),
                _ => char::from_u32(code).unwrap_or('\u{FFFD}'),
            };
            return Some((value.to_string(), used));
        }
        // The longest name that the text begins with, with or without its semicolon.
        let limit = rest.len().min(32);
        for length in (1..=limit).rev() {
            let candidate: String = rest[..length].iter().collect();
            if let Ok(found) = NAMED.binary_search_by(|(name, _)| (*name).cmp(candidate.as_str())) {
                if in_attribute && !candidate.ends_with(';') && rest.get(length).is_some_and(|next| *next == '=' || next.is_ascii_alphanumeric()) {
                    return None;
                }
                return Some((NAMED[found].1.to_owned(), length + 1));
            }
        }
        None
    }

    /// The next token.
    pub(super) fn next(&mut self) -> Token {
        match self.mode {
            Mode::Data => self.data(),
            Mode::Plaintext => self.rest_as_text(),
            Mode::Rcdata | Mode::Rawtext | Mode::Script => self.raw_text(),
        }
    }

    fn rest_as_text(&mut self) -> Token {
        if self.at >= self.input.len() {
            return Token::Eof;
        }
        let text: String = self.input[self.at..].iter().map(|c| if *c == '\0' { '\u{FFFD}' } else { *c }).collect();
        self.at = self.input.len();
        Token::Chars(text)
    }

    fn data(&mut self) -> Token {
        let mut text = String::new();
        while let Some(c) = self.peek(0) {
            match c {
                '<' => {
                    if !text.is_empty() {
                        return Token::Chars(text);
                    }
                    if let Some(token) = self.markup() {
                        return token;
                    }
                    // A `<` that begins no tag is a character of the text.
                    self.at += 1;
                    text.push('<');
                }
                '&' => match self.reference(false) {
                    Some((value, used)) => {
                        text.push_str(&value);
                        self.at += used;
                    }
                    None => {
                        text.push('&');
                        self.at += 1;
                    }
                },
                _ => {
                    text.push(c);
                    self.at += 1;
                }
            }
        }
        if text.is_empty() { Token::Eof } else { Token::Chars(text) }
    }

    /// What `<` at the current place begins; `None` when it begins nothing.
    fn markup(&mut self) -> Option<Token> {
        let next = self.peek(1);
        match next {
            Some('!') => {
                self.at += 2;
                if self.starts_with("--", false) {
                    self.at += 2;
                    self.comment();
                    return Some(Token::Comment);
                }
                if self.starts_with("doctype", true) {
                    self.skip_past('>');
                    return Some(Token::Doctype);
                }
                // `<![CDATA[` outside foreign content is a comment too.
                self.skip_past('>');
                Some(Token::Comment)
            }
            Some('/') => match self.peek(2) {
                Some(c) if c.is_ascii_alphabetic() => {
                    self.at += 2;
                    Some(match self.tag_body() {
                        Some((name, _, _)) => Token::End { name },
                        None => self.end_in_tag(),
                    })
                }
                Some('>') => {
                    self.at += 3;
                    Some(Token::Skip)
                }
                None => {
                    self.at += 2;
                    Some(Token::Chars("</".into()))
                }
                Some(_) => {
                    self.at += 2;
                    self.skip_past('>');
                    Some(Token::Comment)
                }
            },
            Some(c) if c.is_ascii_alphabetic() => {
                self.at += 1;
                Some(match self.tag_body() {
                    Some((name, attrs, self_closing)) => Token::Start { name, attrs, self_closing },
                    None => self.end_in_tag(),
                })
            }
            Some('?') => {
                self.at += 1;
                self.skip_past('>');
                Some(Token::Comment)
            }
            _ => None,
        }
    }

    /// The input ended inside a tag: the tag is dropped.
    fn end_in_tag(&mut self) -> Token {
        self.at = self.input.len();
        Token::Eof
    }

    fn skip_past(&mut self, stop: char) {
        while let Some(c) = self.peek(0) {
            self.at += 1;
            if c == stop {
                return;
            }
        }
    }

    /// A comment, from just after `<!--` to its end.
    fn comment(&mut self) {
        if self.peek(0) == Some('>') {
            self.at += 1;
            return;
        }
        if self.starts_with("->", false) {
            self.at += 2;
            return;
        }
        while self.at < self.input.len() {
            if self.starts_with("-->", false) {
                self.at += 3;
                return;
            }
            if self.starts_with("--!>", false) {
                self.at += 4;
                return;
            }
            self.at += 1;
        }
    }

    /// A tag from its name to its `>`; `None` when the input ends inside it.
    fn tag_body(&mut self) -> Option<TagBody> {
        let mut name = String::new();
        while let Some(c) = self.peek(0) {
            if is_space(c) || c == '/' || c == '>' {
                break;
            }
            name.push(if c == '\0' { '\u{FFFD}' } else { c.to_ascii_lowercase() });
            self.at += 1;
        }
        let mut attrs: Vec<(String, String)> = Vec::new();
        loop {
            while self.peek(0).is_some_and(is_space) {
                self.at += 1;
            }
            match self.peek(0)? {
                '>' => {
                    self.at += 1;
                    return Some((name, attrs, false));
                }
                '/' => {
                    self.at += 1;
                    if self.peek(0) == Some('>') {
                        self.at += 1;
                        return Some((name, attrs, true));
                    }
                    // A solidus that ends nothing is skipped.
                    continue;
                }
                _ => {}
            }
            let mut key = String::new();
            // An equals sign that begins a name is a character of it.
            if self.peek(0) == Some('=') {
                key.push('=');
                self.at += 1;
            }
            while let Some(c) = self.peek(0) {
                if is_space(c) || c == '/' || c == '>' || c == '=' {
                    break;
                }
                key.push(if c == '\0' { '\u{FFFD}' } else { c.to_ascii_lowercase() });
                self.at += 1;
            }
            while self.peek(0).is_some_and(is_space) {
                self.at += 1;
            }
            let mut value = String::new();
            if self.peek(0) == Some('=') {
                self.at += 1;
                while self.peek(0).is_some_and(is_space) {
                    self.at += 1;
                }
                match self.peek(0)? {
                    quote @ ('"' | '\'') => {
                        self.at += 1;
                        loop {
                            let c = self.peek(0)?;
                            if c == quote {
                                self.at += 1;
                                break;
                            }
                            self.value_char(c, &mut value);
                        }
                    }
                    '>' => {}
                    _ => {
                        while let Some(c) = self.peek(0) {
                            if is_space(c) || c == '>' {
                                break;
                            }
                            self.value_char(c, &mut value);
                        }
                    }
                }
            }
            // The first of two attributes of one name is the one that counts.
            if !attrs.iter().any(|(seen, _)| *seen == key) {
                attrs.push((key, value));
            }
        }
    }

    fn value_char(&mut self, c: char, value: &mut String) {
        if c == '&'
            && let Some((decoded, used)) = self.reference(true)
        {
            value.push_str(&decoded);
            self.at += used;
            return;
        }
        value.push(if c == '\0' { '\u{FFFD}' } else { c });
        self.at += 1;
    }

    /// Text in raw text, script or RCDATA: up to the end tag of the element that began it.
    fn raw_text(&mut self) -> Token {
        let mut text = String::new();
        let decode = self.mode == Mode::Rcdata;
        while let Some(c) = self.peek(0) {
            if c == '<'
                && self.peek(1) == Some('/')
                && !self.last_start.is_empty()
                && self.starts_with(&format!("</{}", self.last_start), true)
                && self.peek(2 + self.last_start.chars().count()).is_some_and(|next| is_space(next) || next == '/' || next == '>')
            {
                if !text.is_empty() {
                    return Token::Chars(text);
                }
                self.at += 2;
                self.mode = Mode::Data;
                return match self.tag_body() {
                    Some((name, _, _)) => Token::End { name },
                    None => Token::Eof,
                };
            }
            if decode
                && c == '&'
                && let Some((value, used)) = self.reference(false)
            {
                text.push_str(&value);
                self.at += used;
                continue;
            }
            text.push(if c == '\0' { '\u{FFFD}' } else { c });
            self.at += 1;
        }
        if text.is_empty() { Token::Eof } else { Token::Chars(text) }
    }

    /// The tree builder has seen this start tag: raw text, if it asks for it, ends at its end tag.
    pub(super) fn begin(&mut self, mode: Mode, name: &str) {
        self.mode = mode;
        self.last_start = name.to_owned();
    }
}
