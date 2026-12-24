//! Keys from the bytes a terminal in raw mode sends, as Node's `readline` key events give them
//! (`emitKeypressEvents`): a name (`up`, `return`, `escape`, a letter), the character, and whether control was held.

use super::menu::Key;

/// Reads keys from bytes as they arrive. A sequence that is cut at the end of a read waits for the rest.
#[derive(Default)]
pub struct Parser {
    held: Vec<u8>,
}

impl Parser {
    pub fn new() -> Self {
        Self::default()
    }

    /// The keys in what arrived.
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<Key> {
        self.held.extend_from_slice(bytes);
        let mut keys = Vec::new();
        loop {
            match read_one(&self.held) {
                Step::Key(key, used) => {
                    self.held.drain(..used);
                    keys.push(key);
                }
                Step::Skip(used) => {
                    self.held.drain(..used);
                }
                Step::More => break,
            }
        }
        keys
    }

    /// Whether bytes wait for more to come (an escape that may start a sequence).
    pub fn waiting(&self) -> bool {
        !self.held.is_empty()
    }

    /// The wait for the rest of a sequence is over: a lone escape is the escape key, anything else cut short is dropped.
    pub fn give_up(&mut self) -> Option<Key> {
        let held = std::mem::take(&mut self.held);
        (held == [0x1b]).then(|| Key::named("escape"))
    }
}

enum Step {
    Key(Key, usize),
    Skip(usize),
    More,
}

fn special(name: &str, ctrl: bool) -> Key {
    Key { name: Some(name.to_owned()), ch: None, ctrl }
}

fn read_one(bytes: &[u8]) -> Step {
    let Some(&first) = bytes.first() else { return Step::More };
    if first == 0x1b {
        return read_escape(bytes);
    }
    let key = |name: Option<&str>, ctrl: bool| Key { name: name.map(str::to_owned), ch: Some(char::from(first)), ctrl };
    match first {
        b'\r' => Step::Key(key(Some("return"), false), 1),
        b'\n' => Step::Key(key(Some("enter"), false), 1),
        b'\t' => Step::Key(key(Some("tab"), false), 1),
        0x08 | 0x7f => Step::Key(key(Some("backspace"), false), 1),
        0 => Step::Key(key(Some("space"), true), 1),
        1..=26 => Step::Key(Key::control(char::from(first + b'a' - 1)), 1),
        27..=31 => Step::Key(key(None, false), 1),
        _ if first < 0x80 => Step::Key(Key::typed(char::from(first)), 1),
        _ => {
            let width = match first {
                0xc0..=0xdf => 2,
                0xe0..=0xef => 3,
                0xf0..=0xf7 => 4,
                _ => return Step::Skip(1),
            };
            if bytes.len() < width {
                return Step::More;
            }
            match std::str::from_utf8(&bytes[..width]).ok().and_then(|text| text.chars().next()) {
                Some(ch) => Step::Key(Key::typed(ch), width),
                None => Step::Skip(1),
            }
        }
    }
}

fn read_escape(bytes: &[u8]) -> Step {
    let Some(&second) = bytes.get(1) else { return Step::More };
    match second {
        b'[' => {
            // Parameters, then a final byte.
            let mut end = 2;
            while let Some(&byte) = bytes.get(end) {
                if (0x40..=0x7e).contains(&byte) {
                    break;
                }
                end += 1;
            }
            let Some(&last) = bytes.get(end) else { return Step::More };
            let params: Vec<u32> = std::str::from_utf8(&bytes[2..end]).unwrap_or("").split(';').filter_map(|part| part.parse().ok()).collect();
            let ctrl = params.get(1).is_some_and(|code| code.saturating_sub(1) & 4 != 0);
            let key = match last {
                b'A' => special("up", ctrl),
                b'B' => special("down", ctrl),
                b'C' => special("right", ctrl),
                b'D' => special("left", ctrl),
                b'H' => special("home", ctrl),
                b'F' => special("end", ctrl),
                b'Z' => special("tab", false),
                b'~' => match params.first() {
                    Some(1 | 7) => special("home", ctrl),
                    Some(2) => special("insert", ctrl),
                    Some(3) => special("delete", ctrl),
                    Some(4 | 8) => special("end", ctrl),
                    Some(5) => special("pageup", ctrl),
                    Some(6) => special("pagedown", ctrl),
                    _ => Key::default(),
                },
                _ => Key::default(),
            };
            Step::Key(key, end + 1)
        }
        b'O' => {
            let Some(&last) = bytes.get(2) else { return Step::More };
            let key = match last {
                b'A' => special("up", false),
                b'B' => special("down", false),
                b'C' => special("right", false),
                b'D' => special("left", false),
                b'H' => special("home", false),
                b'F' => special("end", false),
                _ => Key::default(),
            };
            Step::Key(key, 3)
        }
        // Meta and a letter: a name, and no character.
        byte if byte.is_ascii_alphanumeric() => Step::Key(Key { name: Some(char::from(byte).to_ascii_lowercase().to_string()), ch: None, ctrl: false }, 2),
        0x1b => Step::Key(special("escape", false), 1),
        _ => Step::Key(special("escape", false), 1),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_keys_and_arrows() {
        let mut parser = Parser::new();
        let keys = parser.feed(b"q\x1b[A\r \x7f\x03");
        assert_eq!(keys[0], Key::typed('q'));
        assert_eq!(keys[1], Key::named("up"));
        assert!(keys[2].is("return") && keys[2].ch == Some('\r'));
        assert!(keys[3].is("space") && keys[3].ch == Some(' '));
        assert!(keys[4].is("backspace"));
        assert!(keys[5].ctrl && keys[5].is("c"));
    }

    #[test]
    fn a_cut_sequence_waits_and_a_lone_escape_is_escape() {
        let mut parser = Parser::new();
        assert!(parser.feed(b"\x1b").is_empty());
        assert!(parser.waiting());
        assert_eq!(parser.give_up(), Some(Key::named("escape")));
        assert!(parser.feed(b"\x1b[").is_empty());
        assert_eq!(parser.feed(b"6~"), vec![Key::named("pagedown")]);
    }

    #[test]
    fn utf8_characters_come_whole() {
        let mut parser = Parser::new();
        let bytes = "é".as_bytes();
        assert!(parser.feed(&bytes[..1]).is_empty());
        assert_eq!(parser.feed(&bytes[1..]), vec![Key { name: None, ch: Some('é'), ctrl: false }]);
    }

    #[test]
    fn control_arrows_and_uppercase() {
        let mut parser = Parser::new();
        let keys = parser.feed(b"\x1b[1;5CR");
        assert!(keys[0].is("right") && keys[0].ctrl);
        assert_eq!(keys[1].ch, Some('R'));
        assert!(keys[1].is("r"));
    }
}
