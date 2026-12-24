//! JavaScript's loose reading of documents, for the rules that were written against it.
//!
//! The team, the chats and the calls arrive as JSON, and the JavaScript reads them with `?.`, `??`
//! and truthiness: a field of the wrong type is simply not there. [`D`] reads the same way. `None`
//! is `undefined` and `Some(Null)` is `null`, which the rules tell apart in places.

use bk_base::{
    Map, Value,
    js::{self, len},
    json::truthy,
};

/// A value that may be missing, read as JavaScript reads it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct D<'a>(pub Option<&'a Value>);

impl<'a> D<'a> {
    pub fn of(value: &'a Value) -> Self {
        D(Some(value))
    }

    pub fn undefined() -> Self {
        D(None)
    }

    /// `value?.key`.
    pub fn g(self, key: &str) -> D<'a> {
        match self.0 {
            Some(Value::Object(fields)) => D(fields.get(key)),
            _ => D(None),
        }
    }

    /// `value?.[index]` on a list.
    pub fn at(self, index: usize) -> D<'a> {
        match self.0 {
            Some(Value::Array(items)) => D(items.get(index)),
            _ => D(None),
        }
    }

    /// Not `undefined`.
    pub fn defined(self) -> bool {
        self.0.is_some()
    }

    /// `null` or `undefined`.
    pub fn nullish(self) -> bool {
        matches!(self.0, None | Some(Value::Null))
    }

    pub fn truthy(self) -> bool {
        self.0.is_some_and(truthy)
    }

    pub fn str(self) -> Option<&'a str> {
        self.0.and_then(Value::as_str)
    }

    /// `value === "text"`.
    pub fn is_str(self, text: &str) -> bool {
        self.str() == Some(text)
    }

    pub fn is_true(self) -> bool {
        self.0 == Some(&Value::Bool(true))
    }

    pub fn is_false(self) -> bool {
        self.0 == Some(&Value::Bool(false))
    }

    /// The items when it is a list.
    pub fn arr(self) -> Option<&'a [Value]> {
        self.0.and_then(Value::as_array).map(Vec::as_slice)
    }

    /// The items of a list, or none.
    pub fn list(self) -> &'a [Value] {
        self.arr().unwrap_or(&[])
    }

    /// The fields when it is an object (not a list).
    pub fn obj(self) -> Option<&'a Map> {
        self.0.and_then(Value::as_object)
    }

    /// `typeof value === "object" && value !== null`: lists count.
    pub fn object_like(self) -> bool {
        matches!(self.0, Some(Value::Object(_) | Value::Array(_)))
    }

    /// `.length` of a list or a text, in the units JavaScript counts.
    pub fn len(self) -> Option<usize> {
        match self.0 {
            Some(Value::Array(items)) => Some(items.len()),
            Some(Value::String(text)) => Some(len(text)),
            _ => None,
        }
    }

    /// A `.length` that is more than zero.
    pub fn has_len(self) -> bool {
        self.len().is_some_and(|length| length > 0)
    }

    /// `list.includes(value)` when this is a list.
    pub fn includes(self, value: &Value) -> bool {
        self.list().contains(value)
    }

    /// `list.includes("text")` when this is a list.
    pub fn includes_str(self, text: &str) -> bool {
        self.list().iter().any(|item| item.as_str() == Some(text))
    }

    /// The fields of an object by name, in order.
    pub fn entries(self) -> Vec<(&'a String, &'a Value)> {
        self.obj().map(|fields| fields.iter().collect()).unwrap_or_default()
    }

    /// `Object.hasOwn(value ?? {}, key)` with a plain key.
    pub fn has_own_key(self, key: &str) -> bool {
        self.obj().is_some_and(|fields| fields.contains_key(key))
    }

    /// `Object.hasOwn(value, key)` with the key as a property name.
    pub fn has_own(self, key: D) -> bool {
        self.obj().is_some_and(|fields| fields.contains_key(&property(key)))
    }

    /// `value[key]` with the key as a property name.
    pub fn by(self, key: D) -> D<'a> {
        self.obj().map_or(D(None), |fields| D(fields.get(&property(key))))
    }
}

impl<'a> From<Option<&'a Value>> for D<'a> {
    fn from(value: Option<&'a Value>) -> Self {
        D(value)
    }
}

impl<'a> From<&'a Value> for D<'a> {
    fn from(value: &'a Value) -> Self {
        D(Some(value))
    }
}

/// A value as a property name: `undefined` is "undefined", a number is written as it is.
pub(crate) fn property(key: D) -> String {
    match key.0 {
        None => "undefined".to_owned(),
        Some(value) => js::string(value),
    }
}

/// `Number(value) || 0`.
pub(crate) fn number_or_zero(value: D) -> f64 {
    let number = match value.0 {
        None => f64::NAN,
        Some(value) => js::to_number(value),
    };
    if number.is_nan() { 0.0 } else { number }
}

/// `String(value)`, with `undefined` written as such.
pub(crate) fn string_of(value: D) -> String {
    value.0.map_or_else(|| "undefined".to_owned(), js::string)
}

/// `[...new Set(items)]`: the first of each, in order.
pub(crate) fn unique(items: &[Value]) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::with_capacity(items.len());
    for item in items {
        if !out.contains(item) {
            out.push(item.clone());
        }
    }
    out
}

/// The items with that `id`, as `list.find(item => item.id === id)`: an item without an id matches
/// an id that is `undefined`.
pub(crate) fn find_id<'a>(items: D<'a>, id: D) -> Option<&'a Value> {
    items.list().iter().find(|item| D::of(item).g("id") == id)
}

/// Puts `value` into `map` unless it is `undefined`.
pub(crate) fn put_defined(map: &mut Map, key: &str, value: D) {
    if let Some(value) = value.0 {
        map.insert(key.to_owned(), value.clone());
    }
}

/// The fields of an object (or none) as a fresh map: `{...value}`.
pub(crate) fn spread(value: D) -> Map {
    value.obj().cloned().unwrap_or_default()
}

/// `{...value}` without some fields.
pub(crate) fn spread_without(value: D, names: &[&str]) -> Map {
    let mut out = spread(value);
    for name in names {
        out.shift_remove(*name);
    }
    out
}

/// A value as a member of a `Set` or a key of a `Map`: equal values give the same key, and a text never equals a number.
pub(crate) fn ident(value: D) -> String {
    value.0.map_or_else(|| "undefined".to_owned(), js::stringify)
}

/// `{...value}` or `Object.entries` for what `typeof value === "object"` lets through: a list reads as its numbered fields.
pub(crate) fn fields_of(value: D) -> Option<Map> {
    match value.0 {
        Some(Value::Object(fields)) => Some(fields.clone()),
        Some(Value::Array(items)) => Some(items.iter().enumerate().map(|(index, item)| (index.to_string(), item.clone())).collect()),
        _ => None,
    }
}

/// `a > b` for two values read from a document.
pub(crate) fn greater(a: D, b: D) -> bool {
    if let (Some(Value::String(a)), Some(Value::String(b))) = (a.0, b.0) {
        return a.encode_utf16().cmp(b.encode_utf16()).is_gt();
    }
    let number = |value: D| value.0.map_or(f64::NAN, js::to_number);
    number(a) > number(b)
}

/// `Object.keys(value)`: the names of an object's fields, the numbers of a list's items and of a text's characters.
pub(crate) fn keys_of(value: D) -> Vec<String> {
    match value.0 {
        Some(Value::Object(fields)) => fields.keys().cloned().collect(),
        Some(Value::Array(items)) => (0..items.len()).map(|index| index.to_string()).collect(),
        Some(Value::String(text)) => (0..js::len(text)).map(|index| index.to_string()).collect(),
        _ => Vec::new(),
    }
}

/// The names every plain JavaScript object answers to, so `name in object` is true and `object[name]` finds a
/// function (or, for `__proto__`, the prototype) when the object has no field of that name.
pub(crate) const INHERITED_NAMES: [&str; 12] = [
    "constructor",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toLocaleString",
    "toString",
    "valueOf",
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
    "__proto__",
];

/// What `for (const item of value)` goes through: the items of a list, or the characters of a text. Anything
/// else is not iterable (the JavaScript throws), and has nothing here.
pub(crate) fn items_of(value: D) -> Vec<Value> {
    match value.0 {
        Some(Value::Array(items)) => items.clone(),
        Some(Value::String(text)) => text.chars().map(|c| Value::from(c.to_string())).collect(),
        _ => Vec::new(),
    }
}

/// `a === b`: numbers are equal when their values are, whether written whole or not.
pub(crate) fn strict_equals(a: D, b: D) -> bool {
    match (a.0, b.0) {
        (Some(Value::Number(x)), Some(Value::Number(y))) => x.as_f64() == y.as_f64(),
        (x, y) => x == y,
    }
}

/// Whether a property name is an array index (`"0"`, `"17"`, not `"07"`): JavaScript lists those first.
fn is_index(key: &str) -> bool {
    key == "0"
        || (!key.is_empty() && !key.starts_with('0') && key.bytes().all(|b| b.is_ascii_digit()) && key.parse::<u64>().is_ok_and(|n| n < u64::from(u32::MAX)))
}

/// `Object.fromEntries(entries)`: a repeated name keeps its first place and its last value, and the names
/// that are array indexes come first, in number order.
pub(crate) fn object_from(entries: impl IntoIterator<Item = (String, Value)>) -> Map {
    let mut plain: Map = Map::new();
    for (key, value) in entries {
        plain.insert(key, value);
    }
    let (mut indexes, others): (Vec<_>, Vec<_>) = plain.into_iter().partition(|(key, _)| is_index(key));
    indexes.sort_by_key(|(key, _)| key.parse::<u64>().unwrap_or(0));
    indexes.into_iter().chain(others).collect()
}
