//! Small helpers the modules share: JavaScript's text tests, ids and the way an argument is read.

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use bk_base::Value;

/// `b64u(random(N))`: `N` random bytes as base64url, without padding.
pub fn random_id<const N: usize>() -> String {
    b64u(&bk_base::random_bytes::<N>())
}

/// `Buffer.toString("base64url")`.
pub fn b64u(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// `/[\u0000-\u001f\u007f]/.test(text)`.
pub fn has_control(text: &str) -> bool {
    text.chars().any(|c| matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}'))
}

/// `text.toLowerCase()`.
pub fn lower(text: &str) -> String {
    text.to_lowercase()
}

/// An object made of fields in this order.
pub fn object<const N: usize>(fields: [(&str, Value); N]) -> Value {
    Value::Object(fields.into_iter().map(|(key, value)| (key.to_owned(), value)).collect())
}

/// Whether a JSON number is a safe whole number (`Number.isSafeInteger`).
pub fn safe_integer(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0).then_some(number as i64)
}

/// `Number.isFinite(value)` of a JSON value.
pub fn finite(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite())
}

/// `isDeepStrictEqual` of two parsed JSON values: objects regardless of the order of their keys,
/// numbers by value (`1` and `1.0` are one number to JavaScript).
pub fn deep_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x == y || x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(x, y)| deep_equal(x, y)),
        (Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().all(|(key, x)| y.get(key).is_some_and(|y| deep_equal(x, y))),
        _ => a == b,
    }
}

/// Bytes of base64 text (either alphabet) the way Node's `Buffer.from(text, "base64url")` reads it: a
/// character outside the alphabet is skipped, a `=` ends the text, and a lone last character adds nothing.
pub fn node_base64(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() / 4 * 3 + 3);
    let (mut bits, mut have) = (0u32, 0u32);
    for byte in text.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        bits = (bits << 6) | u32::from(value);
        have += 6;
        if have >= 8 {
            have -= 8;
            out.push((bits >> have) as u8);
            bits &= (1 << have) - 1;
        }
    }
    out
}
