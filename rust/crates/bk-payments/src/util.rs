//! Small helpers that follow JavaScript's rules for numbers, equality and digests.

use std::fmt::Write as _;

use bk_base::{Value, js};
use sha2::{Digest, Sha256};

/// The most JavaScript counts exactly: `Number.MAX_SAFE_INTEGER`.
pub const MAX_SAFE: i64 = 9_007_199_254_740_991;

/// `Number.isSafeInteger(value)`, with the number. A number written as `5.0` is whole.
pub fn safe_int(value: &Value) -> Option<i64> {
    if let Some(whole) = value.as_i64() {
        return ((-MAX_SAFE..=MAX_SAFE).contains(&whole)).then_some(whole);
    }
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= MAX_SAFE as f64).then_some(number as i64)
}

/// `a === b` for two values read from JSON: numbers by value, objects never.
pub fn strict_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Object(_), _) | (Value::Array(_), _) => false,
        _ => a == b,
    }
}

/// `a === b` where a field may not be there (`undefined`).
pub fn strict_eq_opt(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => strict_eq(a, b),
        _ => false,
    }
}

/// `a ?? b` for fields: the first that is there and not null.
pub fn first<'a>(candidates: &[Option<&'a Value>]) -> Option<&'a Value> {
    candidates.iter().flatten().copied().find(|value| !value.is_null())
}

/// `sha256(JSON.stringify(value))` in hex.
pub fn digest(value: &Value) -> String {
    hex(&Sha256::digest(js::stringify(value).as_bytes()))
}

/// Bytes as lower-case hex.
pub fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// `Object.keys(value)`: whole-number keys first, smallest first, then the rest as they were added.
pub fn keys(map: &bk_base::Map) -> Vec<&str> {
    let index = |key: &str| key.parse::<u32>().ok().filter(|number| *number != u32::MAX && number.to_string() == key);
    let mut numbered: Vec<(u32, &str)> = map.keys().filter_map(|key| index(key).map(|number| (number, key.as_str()))).collect();
    numbered.sort_by_key(|(number, _)| *number);
    numbered.into_iter().map(|(_, key)| key).chain(map.keys().filter(|key| index(key).is_none()).map(String::as_str)).collect()
}
