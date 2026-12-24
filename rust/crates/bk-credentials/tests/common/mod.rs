//! What the golden tests share: reading a golden file, and comparing one answer with it.
#![allow(dead_code)]

use std::path::PathBuf;

use bk_base::{Json, Value};

/// The golden file `name`, which `tests/generate.mjs` wrote from the JavaScript.
pub fn golden(name: &str) -> Value {
    let file = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{name}.json"));
    let text =
        std::fs::read_to_string(&file).unwrap_or_else(|error| panic!("{}: {error}. Run `node tests/generate.mjs` in the crate's folder.", file.display()));
    serde_json::from_str(&text).unwrap_or_else(|error| panic!("{}: {error}", file.display()))
}

/// The cases of a list in a golden file.
pub fn cases<'a>(file: &'a Value, list: &str) -> &'a [Value] {
    file.at(list).as_array().unwrap_or_else(|| panic!("no list named {list}")).as_slice()
}

/// The answer in a golden case: its value, or the words of the refusal.
pub enum Expect<'a> {
    Value(&'a Value),
    Error(&'a str),
}

pub fn expected(case: &Value) -> Expect<'_> {
    match case.at("error").as_str() {
        Some(error) => Expect::Error(error),
        None => Expect::Value(case.at("value")),
    }
}

/// Compares what Rust answered (a value, or the error's words) with a case. Panics with the case on a difference.
pub fn check(case: &Value, got: Result<Value, String>) {
    match (expected(case), got) {
        (Expect::Value(want), Ok(got)) => assert_eq!(&got, want, "case {case}"),
        (Expect::Error(want), Err(got)) => assert_eq!(got, want, "case {case}"),
        (Expect::Value(want), Err(got)) => panic!("case {case}: expected {want}, got the error {got:?}"),
        (Expect::Error(want), Ok(got)) => panic!("case {case}: expected the error {want:?}, got {got}"),
    }
}

/// Whether the case's `options` object has the flag set.
pub fn flag(case: &Value, key: &str) -> bool {
    case.at("options").at(key) == &Value::Bool(true)
}

/// Random ids become `@id:N` in the order they first appear, and `@id:N` becomes the real id again:
/// the same rule `tests/scenario-credentials.mjs` follows, so a scenario can name an id an earlier step made.
pub struct Ids {
    real: Vec<String>,
    /// How long an id is when `text` starts with one.
    matcher: fn(&str) -> Option<usize>,
}

/// `cred-` and twelve characters of base64url.
pub fn credential_id(text: &str) -> Option<usize> {
    let id = text.strip_prefix("cred-")?.get(..12)?;
    id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-').then_some(17)
}

/// `cg-` or `ca-` and twelve lowercase hex digits, or a lowercase UUID.
pub fn grant_id(text: &str) -> Option<usize> {
    let hex = |part: &str| part.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if let Some(rest) = text.strip_prefix("cg-").or_else(|| text.strip_prefix("ca-")) {
        return rest.get(..12).filter(|id| hex(id)).map(|_| 15);
    }
    let uuid = text.get(..36)?;
    let parts: Vec<&str> = uuid.split('-').collect();
    (parts.len() == 5 && [8, 4, 4, 4, 12].iter().zip(&parts).all(|(n, part)| part.len() == *n && hex(part))).then_some(36)
}

impl Ids {
    pub fn new(matcher: fn(&str) -> Option<usize>) -> Self {
        Self { real: Vec::new(), matcher }
    }

    /// An answer, with its ids numbered.
    pub fn out(&mut self, value: &Value) -> Value {
        let text = serde_json::to_string(value).expect("serializes");
        let mut out = String::with_capacity(text.len());
        let mut at = 0;
        while at < text.len() {
            if !text.is_char_boundary(at) {
                at += 1;
                continue;
            }
            match (self.matcher)(&text[at..]) {
                Some(len) => {
                    let id = &text[at..at + len];
                    let n = self.real.iter().position(|known| known == id).unwrap_or_else(|| {
                        self.real.push(id.to_owned());
                        self.real.len() - 1
                    });
                    out.push_str(&format!("@id:{n}"));
                    at += len;
                }
                None => {
                    let c = text[at..].chars().next().expect("a char");
                    out.push(c);
                    at += c.len_utf8();
                }
            }
        }
        serde_json::from_str(&out).expect("still JSON")
    }

    /// A step, with the ids it names made real.
    pub fn real(&self, value: &Value) -> Value {
        let text = serde_json::to_string(value).expect("serializes");
        let mut out = String::with_capacity(text.len());
        let mut rest = text.as_str();
        while let Some(at) = rest.find("@id:") {
            out.push_str(&rest[..at]);
            let digits: String = rest[at + 4..].chars().take_while(char::is_ascii_digit).collect();
            let real = digits.parse::<usize>().ok().and_then(|n| self.real.get(n)).cloned().unwrap_or_else(|| "cred-missing0000".to_owned());
            out.push_str(&real);
            rest = &rest[at + 4 + digits.len()..];
        }
        out.push_str(rest);
        serde_json::from_str(&expand(&out)).expect("still JSON")
    }
}

/// `⟦x×300⟧` stands for 300 x's, so a long input isn't kept whole in a golden file.
fn expand(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('⟦') {
        out.push_str(&rest[..at]);
        let inner = &rest[at + '⟦'.len_utf8()..];
        let end = inner.find('⟧').expect("a closed repeat");
        let (ch, count) = inner[..end].split_once('×').expect("a repeat");
        out.push_str(&ch.repeat(count.parse().expect("a count")));
        rest = &inner[end + '⟧'.len_utf8()..];
    }
    out.push_str(rest);
    out
}
