//! Money in minor units, written as the person's apps write it (`formatMinorUnits` of
//! `link-wallet.mjs`, which uses `Intl.NumberFormat("en-US", { style: "currency" })`).
//!
//! Amounts are whole minor units everywhere else. Only this text is made from a fraction, and it
//! is made from the digits of the amount, never from a binary fraction.

use std::{collections::HashMap, sync::LazyLock};

use crate::{Value, js};

/// How Intl writes the codes that differ from "CODE" and a no-break space with two decimals: the
/// text before the digits and the number of decimals.
static SPECIAL: LazyLock<HashMap<String, (String, usize)>> = LazyLock::new(|| {
    let table: HashMap<String, (String, usize)> = serde_json::from_str(include_str!("currencies.json")).unwrap_or_default();
    table
});

/// The codes `Intl.supportedValuesOf("currency")` lists.
static SUPPORTED: LazyLock<Vec<String>> = LazyLock::new(|| serde_json::from_str(include_str!("supported.json")).unwrap_or_default());

/// Currencies without minor units, which `formatMinorUnits` writes as they are.
const ZERO_DECIMAL: [&str; 16] = ["BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF"];

/// How many decimals `Intl.NumberFormat("en", { style: "currency", currency })` gives a code (`maximumFractionDigits`): two unless the
/// currency differs.
pub fn currency_digits(code: &str) -> usize {
    SPECIAL.get(code).map_or(2, |(_, digits)| *digits)
}

/// `Intl.supportedValuesOf("currency").includes(code)`.
pub fn is_supported_currency(code: &str) -> bool {
    SUPPORTED.iter().any(|known| known == code)
}

/// The shortest decimal digits of a finite number, cut to `digits` decimals with a half going up
/// (Intl rounds the digits a person sees, not the binary value behind them).
fn rounded(value: f64, digits: usize) -> String {
    let shown = format!("{}", value.abs());
    let (integer, fraction) = shown.split_once('.').unwrap_or((&shown, ""));
    let mut kept: Vec<u8> = integer.bytes().chain(fraction.bytes().chain(std::iter::repeat(b'0')).take(digits)).collect();
    if fraction.as_bytes().get(digits).is_some_and(|digit| *digit >= b'5') {
        let mut at = kept.len();
        loop {
            if at == 0 {
                kept.insert(0, b'1');
                break;
            }
            at -= 1;
            if kept[at] == b'9' {
                kept[at] = b'0';
            } else {
                kept[at] += 1;
                break;
            }
        }
    }
    let whole = kept.len() - digits;
    let text = String::from_utf8(kept).unwrap_or_default();
    let (integer, fraction) = text.split_at(whole);
    let mut out = String::new();
    for (index, digit) in integer.chars().enumerate() {
        if index > 0 && (integer.len() - index).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    if digits > 0 {
        out.push('.');
        out.push_str(fraction);
    }
    out
}

/// `formatMinorUnits(amount, currency)`: "$12.50". `currency` is anything the caller was given;
/// nothing (or empty) is "usd".
pub fn format_minor_units(amount: &Value, currency: &Value) -> String {
    format_minor_units_of(Some(amount), currency)
}

/// [`format_minor_units`] for an amount that may not be there at all (`undefined`).
pub fn format_minor_units_of(amount: Option<&Value>, currency: &Value) -> String {
    let code = match currency {
        Value::Null => "usd".to_owned(),
        other if !crate::json::truthy(other) => "usd".to_owned(),
        other => js::string(other),
    }
    .to_uppercase();
    match amount {
        Some(amount) => format_amount(amount, &code),
        None => format!("undefined {code}"),
    }
}

/// [`format_minor_units`] for a whole amount and a code that is known.
pub fn format_amount(amount: &Value, code: &str) -> String {
    let code = code.to_uppercase();
    let number = js::to_number(amount);
    if !number.is_finite() {
        return format!("{} {code}", js::string(amount));
    }
    let zero = ZERO_DECIMAL.contains(&code.as_str());
    let major = if zero { number } else { number / 100.0 };
    if code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_uppercase()) {
        let (prefix, digits) = SPECIAL.get(&code).cloned().unwrap_or_else(|| (format!("{code}\u{a0}"), 2));
        let body = rounded(major, digits);
        let negative = major.is_sign_negative();
        return format!("{}{prefix}{body}", if negative { "-" } else { "" });
    }
    format!("{} {code}", if zero { js::number(major) } else { js::fixed(major, 2) })
}
