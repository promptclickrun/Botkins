//! Keeping a secret out of what is shown (`scrub`, `scrubberFor` of `mobile/link-host/credentials.mjs`).
//!
//! An answer or an error on its way to a phone has every secret that was put into a call replaced by
//! "•••", in the forms an echo may take: as it is, inside JSON, URL-encoded and base64-encoded.

use std::sync::{
    Mutex, OnceLock,
    atomic::{AtomicU64, Ordering},
};

use bk_base::{Map, Value, js};
use regex::RegexBuilder;

use crate::{
    encoding::{b64, b64u},
    secret::Secret,
};

const MAX_DEPTH: usize = 64;
/// Shorter values are not searched for in answers.
const MIN_SCRUB: usize = 6;
const SCRUB_CACHE_MAX: usize = 16;
const SCRUB_REGEX_MAX_CHARS: usize = 200_000;
const MASK: &str = "•••";

/// A matcher for the forms of a list of secrets.
pub struct Scrubber {
    /// Changes whenever the secret set changes. 0 is the matcher of no secrets.
    pub id: u64,
    /// The forms, longest first, as UTF-16 units.
    forms: Vec<Vec<u16>>,
    /// The forms as text, longest first.
    texts: Vec<Secret>,
    patterns: Vec<regex::Regex>,
    min_len: usize,
}

impl Scrubber {
    fn identity() -> Self {
        Self { id: 0, forms: Vec::new(), texts: Vec::new(), patterns: Vec::new(), min_len: 0 }
    }

    /// `text` with every form of every secret replaced by "•••".
    pub fn replace(&self, text: &str) -> String {
        if self.patterns.is_empty() && self.texts.is_empty() {
            return text.to_owned();
        }
        if js::len(text) < self.min_len {
            return text.to_owned();
        }
        if self.patterns.is_empty() {
            // The patterns could not be built: each form is split out in turn.
            return self.texts.iter().fold(text.to_owned(), |text, form| text.split(form.expose()).collect::<Vec<_>>().join(MASK));
        }
        let mut out = text.to_owned();
        for pattern in &self.patterns {
            out = pattern.replace_all(&out, regex::NoExpand(MASK)).into_owned();
        }
        out
    }

    /// Where, in UTF-16 units, the end of `text` may be the start of a secret that the next piece
    /// completes: what comes before is safe to send on. The length of `text` when nothing is.
    pub fn stream_cut(&self, text: &str) -> usize {
        let units: Vec<u16> = text.encode_utf16().collect();
        let mut cut = units.len();
        for form in &self.forms {
            let from = (units.len() + 1).saturating_sub(form.len());
            if from >= cut {
                break; // longest forms first
            }
            let mut at = from;
            while at < cut {
                let Some(found) = units[at..].iter().position(|unit| *unit == form[0]).map(|offset| at + offset) else { break };
                if found >= cut {
                    break;
                }
                if form.starts_with(&units[found..]) {
                    cut = found;
                    break;
                }
                at = found + 1;
            }
        }
        cut
    }
}

/// How a secret may be written when it is echoed, longest first.
fn forms(secrets: &[&str]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut add = |form: String| {
        if !out.contains(&form) {
            out.push(form);
        }
    };
    for secret in secrets {
        // A very short value would blank out unrelated text (ids, words), and hides nothing worth hiding.
        if js::len(secret) < MIN_SCRUB {
            continue;
        }
        add((*secret).to_owned());
        let quoted = js::quoted(secret);
        add(quoted[1..quoted.len() - 1].to_owned());
        add(js::encode_component(secret));
        add(b64(secret.as_bytes()));
        add(b64u(secret.as_bytes()));
    }
    out.sort_by_key(|form| std::cmp::Reverse(js::len(form)));
    out
}

fn build(list: Vec<String>) -> Scrubber {
    if list.is_empty() {
        return Scrubber::identity();
    }
    let min_len = js::len(&list[list.len() - 1]);
    let mut chunks: Vec<Vec<String>> = Vec::new();
    let mut chunk: Vec<String> = Vec::new();
    let mut chunk_len = 0;
    for form in &list {
        let escaped = regex::escape(form);
        if !chunk.is_empty() && chunk_len + escaped.len() + 1 > SCRUB_REGEX_MAX_CHARS {
            chunks.push(std::mem::take(&mut chunk));
            chunk_len = 0;
        }
        chunk_len += escaped.len() + 1;
        chunk.push(escaped);
    }
    chunks.push(chunk);
    let patterns: Option<Vec<regex::Regex>> =
        chunks.iter().map(|chunk| RegexBuilder::new(&chunk.join("|")).size_limit(512 * 1024 * 1024).build().ok()).collect();
    Scrubber {
        id: NEXT_ID.fetch_add(1, Ordering::Relaxed),
        forms: list.iter().map(|form| form.encode_utf16().collect()).collect(),
        texts: list.into_iter().map(Secret::new).collect(),
        patterns: patterns.unwrap_or_default(),
        min_len,
    }
}

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

type Cached = (Vec<Secret>, std::sync::Arc<Scrubber>);

/// The matcher for a list of secrets, kept for the next time (the last 16 lists are).
pub fn scrubber_for(secrets: &[&str]) -> std::sync::Arc<Scrubber> {
    static CACHE: OnceLock<Mutex<Vec<Cached>>> = OnceLock::new();
    static IDENTITY: OnceLock<std::sync::Arc<Scrubber>> = OnceLock::new();
    if secrets.is_empty() {
        return IDENTITY.get_or_init(|| std::sync::Arc::new(Scrubber::identity())).clone();
    }
    let mut cache = CACHE.get_or_init(Mutex::default).lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(at) = cache.iter().position(|(raw, _)| raw.len() == secrets.len() && raw.iter().zip(secrets).all(|(have, want)| have.expose() == *want)) {
        let entry = cache.remove(at);
        let scrubber = entry.1.clone();
        cache.insert(0, entry);
        return scrubber;
    }
    let scrubber = std::sync::Arc::new(build(forms(secrets)));
    cache.insert(0, (secrets.iter().map(|secret| Secret::new(*secret)).collect(), scrubber.clone()));
    cache.truncate(SCRUB_CACHE_MAX);
    scrubber
}

fn scrub_with(value: &Value, scrubber: &Scrubber, depth: usize) -> Value {
    match value {
        Value::String(text) => Value::String(scrubber.replace(text)),
        _ if depth > MAX_DEPTH => value.clone(),
        Value::Array(items) => Value::Array(items.iter().map(|inner| scrub_with(inner, scrubber, depth + 1)).collect()),
        Value::Object(fields) => Value::Object(fields.iter().map(|(key, inner)| (key.clone(), scrub_with(inner, scrubber, depth + 1))).collect::<Map>()),
        _ => value.clone(),
    }
}

/// `value` with every secret in any of its strings replaced by "•••" (an answer or an error on its
/// way to a phone).
pub fn scrub(value: &Value, secrets: &[&str]) -> Value {
    scrub_with(value, &scrubber_for(secrets), 0)
}

/// A text with every secret in it replaced by "•••".
pub fn scrub_text(text: &str, secrets: &[&str]) -> String {
    scrubber_for(secrets).replace(text)
}
