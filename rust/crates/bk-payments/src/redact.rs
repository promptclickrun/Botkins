//! Text that must never carry a card, a code or a token, and the short helpers around it
//! (`cleanLine`, `redactPaymentSecrets` and `normalizeCardBrand` of `link-wallet.mjs`).

use std::sync::LazyLock;

use bk_base::{Map, Value, js};
use regex::Regex;

/// `cleanLine(value, max)`: one trimmed line of at most `max` units, or nothing for what is no text.
pub fn clean_line(value: &Value, max: usize) -> String {
    match value.as_str() {
        Some(text) => clean_text(text, max),
        None => String::new(),
    }
}

/// [`clean_line`] of a text.
pub fn clean_text(text: &str, max: usize) -> String {
    let mut out = String::with_capacity(text.len());
    let mut control = false;
    for c in text.chars() {
        if c <= '\u{1f}' || c == '\u{7f}' {
            if !control {
                out.push(' ');
            }
            control = true;
        } else {
            control = false;
            out.push(c);
        }
    }
    js::head(js::trim(&out), max).to_owned()
}

static TOKEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?-u:\b)(?:liwltoken|liwlrefresh|lpt|spt)_[0-9A-Za-z._-]{6,}(?-u:\b)").expect("a fixed pattern"));

/// A text with the given secrets, the card codes and every Link token taken out.
///
/// `extra_cvcs` are three or four digits, taken out only where no digit stands next to them.
pub fn redact_text(text: &str, extra_secrets: &[String], extra_cvcs: &[String]) -> String {
    let mut out = text.to_owned();
    for secret in extra_secrets.iter().filter(|secret| js::len(secret) >= 6) {
        if out.contains(secret.as_str()) {
            out = out.split(secret.as_str()).collect::<Vec<_>>().join("[REDACTED]");
        }
    }
    for cvc in extra_cvcs.iter().filter(|cvc| (3..=4).contains(&cvc.len()) && cvc.bytes().all(|byte| byte.is_ascii_digit())) {
        out = replace_alone(&out, cvc);
    }
    TOKEN.replace_all(&out, "[REDACTED_TOKEN]").into_owned()
}

/// Replaces `needle` where no digit comes before or after it.
fn replace_alone(text: &str, needle: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut from = 0;
    let mut at = 0;
    while let Some(found) = text[at..].find(needle) {
        let start = at + found;
        let end = start + needle.len();
        let before = start > 0 && bytes[start - 1].is_ascii_digit();
        let after = bytes.get(end).is_some_and(u8::is_ascii_digit);
        if before || after {
            at = start + text[start..].chars().next().map_or(1, char::len_utf8);
            continue;
        }
        out.push_str(&text[from..start]);
        out.push_str("[REDACTED]");
        from = end;
        at = end;
    }
    out.push_str(&text[from..]);
    out
}

fn secret_key(key: &str, value: &Value) -> bool {
    let low = key.to_lowercase();
    matches!(
        low.as_str(),
        "access_token"
            | "refresh_token"
            | "device_code"
            | "link_pay_token"
            | "shared_payment_token"
            | "cvc"
            | "cvv"
            | "card_cvv"
            | "security_code"
            | "pan"
            | "card_number"
    ) || (low == "number" && value.as_str().is_some_and(|text| digits(text) >= 12))
}

fn digits(text: &str) -> usize {
    text.bytes().filter(u8::is_ascii_digit).count()
}

/// `redactPaymentSecrets(value, extraSecrets, extraCvcs)` for any JSON: texts are cleaned, and the
/// fields that hold a secret are left out.
pub fn redact_value(value: &Value, extra_secrets: &[String], extra_cvcs: &[String]) -> Value {
    match value {
        Value::String(text) => Value::String(redact_text(text, extra_secrets, extra_cvcs)),
        Value::Array(items) => Value::Array(items.iter().map(|item| redact_value(item, extra_secrets, extra_cvcs)).collect()),
        Value::Object(fields) => {
            let mut out = Map::new();
            for (key, field) in fields {
                if !secret_key(key, field) {
                    out.insert(key.clone(), redact_value(field, extra_secrets, extra_cvcs));
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// [`redact_value`] without extra secrets.
pub fn redact(value: &Value) -> Value {
    redact_value(value, &[], &[])
}

/// The brands a card can have.
pub const CARD_BRANDS: [&str; 11] =
    ["visa", "mastercard", "amex", "discover", "diners", "jcb", "unionpay", "cartes_bancaires", "eftpos_au", "maestro", "unknown"];

/// `normalizeCardBrand(raw)`: the brand in the app's words, or nothing for one it doesn't know.
pub fn normalize_card_brand(raw: &Value) -> Option<String> {
    let text = raw.as_str()?;
    let lowered = js::trim(text).to_lowercase();
    let mut normal = String::with_capacity(lowered.len());
    let mut run = false;
    for c in lowered.chars() {
        if js::is_space(c) || c == '-' {
            if !run {
                normal.push('_');
            }
            run = true;
        } else {
            run = false;
            normal.push(c);
        }
    }
    if normal.is_empty() {
        return None;
    }
    let mapped = match normal.as_str() {
        "american_express" => "amex",
        "diners_club" => "diners",
        "master_card" => "mastercard",
        "china_unionpay" => "unionpay",
        other => other,
    };
    CARD_BRANDS.contains(&mapped).then(|| mapped.to_owned())
}
