//! The search for secrets in what is about to leave the computer (`SECRET_PATTERNS`, `detectSecrets` and `detectOutboundSecrets` of
//! `claude-artifacts.mjs`). Only the kind of a find is told, never the secret.

use crate::text::{JS_SPACE, pattern};
use regex::Regex;
use std::sync::LazyLock;

/// The patterns that catch common keys, tokens and private keys, with the words that name them. The order is the order of the reasons.
static PATTERNS: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
    // JavaScript's `\b`, `\d` and `\s` are about ASCII and its own list of white space; the regex engine's are wider.
    let b = r"(?-u:\b)";
    let s = JS_SPACE;
    vec![
        ("private key", pattern(r"-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----")),
        ("Anthropic API key", pattern(&format!(r"{b}sk-ant-(?:api|admin)[0-9]{{0,2}}-[A-Za-z0-9_-]{{20,}}"))),
        ("OpenAI API key", pattern(&format!(r"{b}sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{{24,}}"))),
        ("GitHub token", pattern(&format!(r"{b}(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{{20,}}{b}|{b}github_pat_[A-Za-z0-9_]{{22,}}{b}"))),
        ("AWS access key", pattern(&format!(r"{b}(?:AKIA|ASIA)[0-9A-Z]{{16}}{b}"))),
        ("Slack token", pattern(&format!(r"{b}xox(?:b|p|a|r|s)-[0-9A-Za-z-]{{16,}}{b}"))),
        ("Stripe secret key", pattern(&format!(r"{b}(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{{20,}}{b}"))),
        ("Google API key", pattern(&format!(r"{b}AIza[0-9A-Za-z_-]{{35}}{b}"))),
        ("Bearer token", pattern(&format!(r"{b}Bearer[{s}]+[A-Za-z0-9._-]{{24,}}{b}"))),
        ("Database URL with password", pattern(&format!(r"(?i-u:{b}(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss)://)[^/{s}:@]+:[^/{s}@]{{6,}}@"))),
        ("JWT", pattern(&format!(r"{b}eyJ[A-Za-z0-9_-]{{12,}}\.eyJ[A-Za-z0-9_-]{{12,}}\.[A-Za-z0-9_-]{{12,}}{b}"))),
        (
            "Generic secret assignment",
            pattern(&format!(
                r#"(?i-u:{b}(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd))[{s}]*[:=][{s}]*["'][A-Za-z0-9/+=_.-]{{16,}}["']"#
            )),
        ),
    ]
});

/// The word for a saved vault credential found in text.
pub const VAULT_REASON: &str = "saved vault credential";

/// What a search for secrets in one text found.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Detected {
    /// Whether anything was found.
    pub has_secret: bool,
    /// The kinds of find, each once, in the order they were found.
    pub reasons: Vec<&'static str>,
}

/// Whether the text holds a saved vault credential or something shaped like a common secret.
pub fn detect_secrets(text: &str, vault: &[&str]) -> Detected {
    if text.is_empty() {
        return Detected::default();
    }
    let mut reasons: Vec<&'static str> = Vec::new();
    if !vault.is_empty() && bk_credentials::credentials::scrub_text(text, vault) != text {
        reasons.push(VAULT_REASON);
    }
    for (label, re) in PATTERNS.iter() {
        if re.is_match(text) && !reasons.contains(label) {
            reasons.push(label);
        }
    }
    Detected { has_secret: !reasons.is_empty(), reasons }
}

/// What a search for secrets in every outgoing field found.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Outbound {
    /// Whether any field held a secret.
    pub has_secret: bool,
    /// The names of the fields that did, each once.
    pub fields: Vec<String>,
    /// The kinds of find, each once.
    pub reasons: Vec<&'static str>,
}

/// Searches each named field (page, titles, icon) before anything is asked, started or recorded.
pub fn detect_outbound_secrets(fields: &[(&str, &str)], vault: &[&str]) -> Outbound {
    let mut out = Outbound::default();
    for (name, value) in fields {
        if value.is_empty() {
            continue;
        }
        let found = detect_secrets(value, vault);
        if !found.has_secret {
            continue;
        }
        if !out.fields.iter().any(|seen| seen == name) {
            out.fields.push((*name).to_owned());
        }
        for reason in found.reasons {
            if !out.reasons.contains(&reason) {
                out.reasons.push(reason);
            }
        }
    }
    out.has_secret = !out.fields.is_empty();
    out
}
