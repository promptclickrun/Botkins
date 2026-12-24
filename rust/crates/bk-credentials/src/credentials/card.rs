//! Payment cards and identity cards: what each may hold, and the cleaning of what a phone sends.

use std::sync::OnceLock;

use bk_base::{Json, Value, js};
use regex::Regex;

use crate::tools::Failure;

pub const KINDS: [&str; 6] = ["api-key", "login", "note", "totp", "payment-card", "id-card"];
pub const PAYMENT_CARD_TYPES: [&str; 4] = ["credit", "debit", "prepaid", "other"];
pub const ID_CARD_TYPES: [&str; 5] = ["drivers-license", "state-id", "passport", "national-id", "other"];

/// The fields of a kind of card.
pub struct CardFields {
    /// Sealed one by one, never listed.
    pub secret: &'static [&'static str],
    /// Shown as they are (never the number, the security code or the PIN).
    pub meta: &'static [&'static str],
    /// Every field a bot or a secure input may name.
    pub all: &'static [&'static str],
}

pub const PAYMENT_CARD_FIELDS: CardFields = CardFields {
    secret: &["number", "cvv", "pin"],
    meta: &["cardType", "brand", "cardholderName", "expiryMonth", "expiryYear", "billingZip", "billingAddress", "last4"],
    all: &["number", "cvv", "pin", "cardholderName", "expiryMonth", "expiryYear", "expiry", "billingZip", "billingAddress", "brand", "cardType", "last4"],
};

pub const ID_CARD_FIELDS: CardFields = CardFields {
    secret: &["number", "documentNumber"],
    meta: &["idType", "holderName", "issuer", "state", "country", "issueDate", "expiryDate", "dateOfBirth", "address", "last4"],
    all: &["number", "documentNumber", "idType", "holderName", "issuer", "state", "country", "issueDate", "expiryDate", "dateOfBirth", "address", "last4"],
};

pub fn structured(kind: &str) -> bool {
    kind == "payment-card" || kind == "id-card"
}

fn fixed(source: &str) -> Regex {
    // Only patterns written here are compiled.
    Regex::new(source).expect("a fixed pattern")
}

/// The card network of a number (digits only), for display. The number itself is never kept.
pub fn detect_card_brand(digits: &str) -> Option<&'static str> {
    static BRANDS: OnceLock<Vec<(Regex, &'static str)>> = OnceLock::new();
    let brands = BRANDS.get_or_init(|| {
        vec![
            (fixed(r"^4[0-9]{12}([0-9]{3})?([0-9]{3})?$"), "Visa"),
            (fixed(r"^(5[1-5][0-9]{14}|2(2[2-9][0-9]|2[3-9][0-9]|[3-6][0-9]{2}|7[01][0-9]|720)[0-9]{12})$"), "Mastercard"),
            (fixed(r"^3[47][0-9]{13}$"), "American Express"),
            (fixed(r"^(6011[0-9]{12}|65[0-9]{14}|64[4-9][0-9]{13})$"), "Discover"),
            (fixed(r"^35(2[89]|[3-8][0-9])[0-9]{12}$"), "JCB"),
            (fixed(r"^3(0[0-5]|[68][0-9])[0-9]{11}$"), "Diners Club"),
        ]
    });
    brands.iter().find(|(pattern, _)| pattern.is_match(digits)).map(|(_, name)| *name)
}

/// The last four letters and digits of an identity number, when it has that many.
pub fn tail_last4(raw: &str) -> Option<String> {
    let kept: String = raw.chars().filter(char::is_ascii_alphanumeric).collect();
    (kept.len() >= 4).then(|| kept[kept.len() - 4..].to_owned())
}

/// What a phone asks to do with a field.
#[derive(Debug, PartialEq)]
pub enum Change {
    Keep,
    Clear,
    Set(String),
}

fn blank(value: &Value) -> bool {
    value.is_null() || value.as_str() == Some("")
}

pub fn clean_meta_text(value: Option<&Value>, limit: usize, label: &str) -> Result<Change, Failure> {
    let Some(value) = value else { return Ok(Change::Keep) };
    if blank(value) {
        return Ok(Change::Clear);
    }
    match value.as_str() {
        Some(text) if js::len(js::trim(text)) <= limit => Ok(Change::Set(js::trim(text).to_owned())),
        _ => Err(Failure::new(format!("Use up to {limit} characters for the {label}."))),
    }
}

pub fn clean_month(value: Option<&Value>) -> Result<Change, Failure> {
    let Some(value) = value else { return Ok(Change::Keep) };
    if blank(value) {
        return Ok(Change::Clear);
    }
    let text = js::string(value);
    let text = js::trim(&text);
    let month = if (1..=2).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_digit()) { text.parse::<u32>().ok() } else { None };
    match month {
        Some(month @ 1..=12) => Ok(Change::Set(format!("{month:02}"))),
        _ => Err(Failure::new("Enter an expiry month between 01 and 12.")),
    }
}

pub fn clean_year(value: Option<&Value>) -> Result<Change, Failure> {
    let Some(value) = value else { return Ok(Change::Keep) };
    if blank(value) {
        return Ok(Change::Clear);
    }
    let text = js::string(value);
    let text = js::trim(&text);
    if text.bytes().all(|byte| byte.is_ascii_digit()) {
        match text.len() {
            2 => return Ok(Change::Set(format!("20{text}"))),
            4 => return Ok(Change::Set(text.to_owned())),
            _ => {}
        }
    }
    Err(Failure::new("Enter a 2- or 4-digit expiry year."))
}

pub fn clean_iso_date(value: Option<&Value>, label: &str) -> Result<Change, Failure> {
    let Some(value) = value else { return Ok(Change::Keep) };
    if blank(value) {
        return Ok(Change::Clear);
    }
    let text = js::string(value);
    let text = js::trim(&text);
    if js::len(text) > 32 {
        return Err(Failure::new(format!("Use up to 32 characters for the {label}.")));
    }
    Ok(Change::Set(text.to_owned()))
}

/// Which logical fields a saved entry has, safe to show to a phone or a bot.
pub fn available_fields_of(entry: &Value) -> Vec<&'static str> {
    let has = |from: &Value, field: &str| bk_base::json::truthy(from.at(field));
    let sealed = entry.at("sealedFields");
    let mut out = Vec::new();
    let mut add = |present: bool, field: &'static str| {
        if present {
            out.push(field);
        }
    };
    match entry.text("kind") {
        Some("payment-card") => {
            let meta = entry.at("card");
            add(has(sealed, "number") || has(entry, "secret"), "number");
            add(has(sealed, "cvv"), "cvv");
            add(has(sealed, "pin"), "pin");
            add(has(meta, "cardholderName"), "cardholderName");
            add(has(meta, "expiryMonth"), "expiryMonth");
            add(has(meta, "expiryYear"), "expiryYear");
            add(has(meta, "expiryMonth") && has(meta, "expiryYear"), "expiry");
            for field in ["billingZip", "billingAddress", "brand", "cardType", "last4"] {
                add(has(meta, field), field);
            }
        }
        Some("id-card") => {
            let meta = entry.at("idCard");
            add(has(sealed, "number") || has(entry, "secret"), "number");
            add(has(sealed, "documentNumber"), "documentNumber");
            for field in ["idType", "holderName", "issuer", "state", "country", "issueDate", "expiryDate", "dateOfBirth", "address", "last4"] {
                add(has(meta, field), field);
            }
        }
        _ => {}
    }
    out
}
