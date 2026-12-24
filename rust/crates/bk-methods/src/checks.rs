//! The small checks most calls are made of: a text of a sensible length, an object of exactly these
//! keys, a path that never climbs. They follow the helpers at the top of `methods.mjs`.

use std::sync::LazyLock;

use bk_base::{Map, Value, js};
use regex::Regex;

use crate::access::{A, has, len, number, text, whole};

/// A compiled pattern of this crate.
pub(crate) fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a fixed pattern")
}

/// `clean`: a text of 1 to 1,024 characters with no NUL in it.
pub fn clean(value: A) -> bool {
    text(value).is_some_and(|text| !text.is_empty() && len(text) <= 1024 && !text.contains('\0'))
}

/// `only`: the object holds these keys and no other.
pub fn only(object: &Value, keys: &[&str]) -> bool {
    object.as_object().is_some_and(|map| map.len() == keys.len() && keys.iter().all(|key| map.contains_key(*key)))
}

/// `within`: the object holds no key but these (any of them may be left out).
pub fn within(object: &Value, keys: &[&str]) -> bool {
    object.as_object().is_some_and(|map| map.keys().all(|key| keys.contains(&key.as_str())))
}

/// The same for the fields of an object already taken apart.
pub fn within_map(map: &Map, keys: &[&str]) -> bool {
    map.keys().all(|key| keys.contains(&key.as_str()))
}

/// No step of a path may climb out of where it starts.
pub fn climbs(path: &str) -> bool {
    path.split(['\\', '/']).any(|step| step == "..")
}

static DRIVE_OR_ROOT: LazyLock<Regex> = LazyLock::new(|| re(r"^([\\/]|[A-Za-z]:)"));
static FOLDER_START: LazyLock<Regex> = LazyLock::new(|| re(r"^([\\/]|[A-Za-z]:[\\/])"));

/// A wiki page is named from the wiki's own top: never from the disk's, and never upward.
pub fn in_wiki(path: &str) -> bool {
    !climbs(path) && !DRIVE_OR_ROOT.is_match(path)
}

/// A path as it stands in a message, or an artifact's id: text of a sensible length that never climbs.
pub fn artifact_ref(value: A) -> bool {
    text(value).is_some_and(|value| !value.is_empty() && len(value) <= 4096 && !value.contains('\0') && !climbs(value))
}

/// A folder on the computer: its whole path from the top of the disk, with no step that climbs.
pub fn folder_path(value: A) -> bool {
    text(value).is_some_and(|value| !value.is_empty() && len(value) <= 4096 && !value.contains('\0') && !climbs(value) && FOLDER_START.is_match(value))
}

/// A text of 1 to `limit` characters with no NUL in it.
pub fn plugin_text(value: A, limit: usize) -> bool {
    text(value).is_some_and(|value| !value.is_empty() && len(value) <= limit && !value.contains('\0'))
}

/// Whether a text holds a character of the range `\x00-\x1f`.
pub fn has_control(value: &str) -> bool {
    value.chars().any(|c| c <= '\u{1f}')
}

/// Whether a text holds a character of the range `\x00-\x1f\x7f`.
pub fn has_control_or_del(value: &str) -> bool {
    value.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
}

/// Whether a text holds a line break or NUL: `/[\r\n\0]/`.
pub fn has_line_or_nul(value: &str) -> bool {
    value.chars().any(|c| matches!(c, '\r' | '\n' | '\0'))
}

/// A text trimmed as JavaScript trims it, and its length.
pub fn trimmed(value: &str) -> (&str, usize) {
    let value = js::trim(value);
    (value, len(value))
}

/// `value.trim().length` of a value that is a text, else `None`.
pub fn trimmed_len(value: A) -> Option<usize> {
    text(value).map(|value| len(js::trim(value)))
}

/// A whole number in a range, as the field `key` of an object.
pub fn field_whole(object: A, key: &str, low: f64, high: f64) -> bool {
    has(object, key) && whole(crate::access::g(object, key), low, high)
}

/// The number of a value that is a number.
pub fn number_of(value: A) -> Option<f64> {
    number(value)
}

/// A chat's id as a workspace-file call carries it: a text of 1 to 1,024 characters with no NUL.
pub fn clean_chat(value: A) -> bool {
    clean(value)
}
