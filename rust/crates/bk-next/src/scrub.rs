//! Hides secrets in text on its way out: `scrub` and `scrubberFor` of `link/credentials.mjs`, and
//! the session's use of them in `providers/botkins/gate.mjs` (`scrubText`, `scrubStream`,
//! `scrubDetails`).
//!
//! A secret is hidden as it is, inside JSON, URL-encoded and base64-encoded. A secret split across
//! two deltas of a stream is whole in the joined text, so a stream holds back the end of its text
//! that could still become one (`stream_cut`).

use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use regex::Regex;
use serde_json::Value;

/// Shorter values are not searched for: they would blank out ordinary text.
const MIN_SCRUB: usize = 6;
const MAX_DEPTH: usize = 64;
const REGEX_MAX_CHARS: usize = 200_000;
const MASK: &str = "•••";

/// A matcher for every written form of a set of secrets.
#[derive(Default)]
pub struct Scrubber {
    /// Every form, longest first.
    forms: Vec<String>,
    regexes: Vec<Regex>,
}

impl Scrubber {
    /// A matcher for these secrets. Values under six characters are left out.
    pub fn new<S: AsRef<str>>(secrets: &[S]) -> Self {
        let forms = forms(secrets.iter().map(AsRef::as_ref));
        let mut patterns: Vec<Vec<String>> = Vec::new();
        let mut size = 0;
        for form in &forms {
            let escaped = regex::escape(form);
            if patterns.last().is_none_or(|chunk| chunk.is_empty()) || size + escaped.len() < REGEX_MAX_CHARS {
                if patterns.is_empty() {
                    patterns.push(Vec::new());
                }
            } else {
                patterns.push(Vec::new());
                size = 0;
            }
            size += escaped.len() + 1;
            if let Some(chunk) = patterns.last_mut() {
                chunk.push(escaped);
            }
        }
        let mut regexes = Vec::new();
        for chunk in &patterns {
            match regex::RegexBuilder::new(&chunk.join("|")).size_limit(256 * 1024 * 1024).build() {
                Ok(regex) => regexes.push(regex),
                // Too large to compile: every form is cut out one by one instead.
                Err(_) => return Self { regexes: Vec::new(), forms },
            }
        }
        Self { forms, regexes }
    }

    pub fn is_empty(&self) -> bool {
        self.forms.is_empty()
    }

    /// The text with each secret replaced by "•••".
    pub fn replace(&self, text: &str) -> String {
        let Some(shortest) = self.forms.last().map(String::len) else {
            return text.to_owned();
        };
        if text.len() < shortest {
            return text.to_owned();
        }
        if self.regexes.is_empty() {
            return self.forms.iter().fold(text.to_owned(), |text, form| text.split(form.as_str()).collect::<Vec<_>>().join(MASK));
        }
        let mut out = text.to_owned();
        for regex in &self.regexes {
            out = regex.replace_all(&out, regex::NoExpand(MASK)).into_owned();
        }
        out
    }

    /// The first position that could still start a secret the next chunk completes: only proper
    /// prefixes of the forms are checked, the same forms [`replace`](Self::replace) uses.
    pub fn stream_cut(&self, text: &str) -> usize {
        let mut cut = text.len();
        for form in &self.forms {
            let from = text.len().saturating_sub(form.len() - 1);
            if from >= cut {
                break;
            }
            let first = form.chars().next().unwrap_or_default();
            let mut at = from;
            while at < cut {
                if !text.is_char_boundary(at) {
                    at += 1;
                    continue;
                }
                let Some(found) = text[at..cut].find(first) else { break };
                let start = at + found;
                if form.starts_with(&text[start..]) {
                    cut = start;
                    break;
                }
                at = start + first.len_utf8();
            }
        }
        cut
    }
}

fn forms<'a>(secrets: impl Iterator<Item = &'a str>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut add = |form: String| {
        if !out.contains(&form) {
            out.push(form);
        }
    };
    for secret in secrets {
        if bk_base::js::len(secret) < MIN_SCRUB {
            continue;
        }
        add(secret.to_owned());
        let json = serde_json::to_string(secret).unwrap_or_default();
        add(json.get(1..json.len().saturating_sub(1)).unwrap_or_default().to_owned());
        add(bk_base::js::encode_component(secret));
        add(STANDARD.encode(secret.as_bytes()));
        add(URL_SAFE_NO_PAD.encode(secret.as_bytes()));
    }
    // Longest first, and the order of arrival among equals (the sort is stable).
    out.sort_by_key(|form| std::cmp::Reverse(bk_base::js::len(form)));
    out
}

/// `value` with every secret in any of its strings replaced.
pub fn scrub_value(scrubber: &Scrubber, value: &Value, depth: usize) -> Value {
    match value {
        Value::String(text) => Value::String(scrubber.replace(text)),
        _ if depth > MAX_DEPTH => value.clone(),
        Value::Array(items) => Value::Array(items.iter().map(|item| scrub_value(scrubber, item, depth + 1)).collect()),
        Value::Object(fields) => Value::Object(fields.iter().map(|(key, item)| (key.clone(), scrub_value(scrubber, item, depth + 1))).collect()),
        _ => value.clone(),
    }
}

/// Details of an event with secrets removed from nested text and from keys.
pub fn scrub_details(scrubber: &Scrubber, value: &Value) -> Value {
    match value {
        Value::String(text) => Value::String(scrubber.replace(text)),
        Value::Array(items) => Value::Array(items.iter().map(|item| scrub_details(scrubber, item)).collect()),
        Value::Object(fields) => Value::Object(fields.iter().map(|(key, item)| (scrubber.replace(key), scrub_details(scrubber, item))).collect()),
        _ => value.clone(),
    }
}

/// What a stream shows now and what it holds back until the next delta or its end. Ordinary text is
/// released at once. A complete secret can overlap the held prefix, so the cut never lies where the
/// halves would hide differently from the whole.
pub fn scrub_stream(scrubber: &Scrubber, text: &str) -> (String, String) {
    let mut cut = scrubber.stream_cut(text);
    if cut == text.len() {
        return (scrubber.replace(text), String::new());
    }
    if cut > 0 {
        let whole = scrubber.replace(text);
        while cut > 0 && scrubber.replace(&text[..cut]) + &scrubber.replace(&text[cut..]) != whole {
            cut -= 1;
            while !text.is_char_boundary(cut) {
                cut -= 1;
            }
        }
    }
    (scrubber.replace(&text[..cut]), text[cut..].to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_secret_is_hidden_in_every_form_it_is_written_in() {
        let scrubber = Scrubber::new(&["s3cr\"et-token"]);
        let encoded = STANDARD.encode("s3cr\"et-token".as_bytes());
        for text in ["has s3cr\"et-token in it", r#"{"k":"s3cr\"et-token"}"#, &format!("x {encoded} y"), "q=s3cr%22et-token"] {
            assert!(scrubber.replace(text).contains(MASK), "{text}");
        }
        assert_eq!(Scrubber::new(&["short"]).replace("short"), "short");
    }

    #[test]
    fn a_secret_split_across_two_deltas_is_never_shown() {
        let scrubber = Scrubber::new(&["abcdef123456"]);
        let (shown, held) = scrub_stream(&scrubber, "the key is abcdef");
        assert_eq!((shown.as_str(), held.as_str()), ("the key is ", "abcdef"));
        let (shown, held) = scrub_stream(&scrubber, &(held + "123456 ok"));
        assert_eq!((shown.as_str(), held.as_str()), ("••• ok", ""));
    }

    #[test]
    fn nested_text_and_keys_are_scrubbed() {
        let scrubber = Scrubber::new(&["abcdef123456"]);
        let value = serde_json::json!({"abcdef123456": ["x abcdef123456", 1]});
        assert_eq!(scrub_details(&scrubber, &value), serde_json::json!({"•••": ["x •••", 1]}));
    }
}
