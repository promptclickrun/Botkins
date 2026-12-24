//! JSON documents.
//!
//! A field that isn't there reads as null, and a field of another type than the one asked for
//! reads as not there. That is how the app's own checks treat what comes from outside.

pub use serde_json::{Value, json};
pub type Map = serde_json::Map<String, Value>;

static NULL: Value = Value::Null;

pub trait Json {
    /// The field, or null.
    fn at(&self, key: &str) -> &Value;
    fn has(&self, key: &str) -> bool;

    /// The field when it is text.
    fn text(&self, key: &str) -> Option<&str> {
        self.at(key).as_str()
    }
    /// The field when it is text with something in it.
    fn filled(&self, key: &str) -> Option<&str> {
        self.text(key).filter(|text| !text.is_empty())
    }
    /// The field when it is a number.
    fn number(&self, key: &str) -> Option<f64> {
        self.at(key).as_f64()
    }
    /// The field when it is a whole number (`5` and `5.0` both are).
    fn whole(&self, key: &str) -> Option<i64> {
        whole(self.at(key))
    }
    /// The field when it is `true` or `false`.
    fn flag(&self, key: &str) -> Option<bool> {
        self.at(key).as_bool()
    }
    /// Whether the field is `true` itself.
    fn yes(&self, key: &str) -> bool {
        self.at(key) == &Value::Bool(true)
    }
    /// Whether the field is `false` itself.
    fn no(&self, key: &str) -> bool {
        self.at(key) == &Value::Bool(false)
    }
    /// The field's items, or none.
    fn list(&self, key: &str) -> &[Value] {
        self.at(key).as_array().map_or(&[], Vec::as_slice)
    }
    /// The field when it is an object.
    fn object(&self, key: &str) -> Option<&Map> {
        self.at(key).as_object()
    }
    /// Whether the field counts as true in a condition.
    fn truthy(&self, key: &str) -> bool {
        truthy(self.at(key))
    }
    /// The texts of a list, others left out.
    fn texts(&self, key: &str) -> Vec<&str> {
        self.list(key).iter().filter_map(Value::as_str).collect()
    }
}

impl Json for Value {
    fn at(&self, key: &str) -> &Value {
        self.get(key).unwrap_or(&NULL)
    }
    fn has(&self, key: &str) -> bool {
        self.get(key).is_some()
    }
}

impl Json for Map {
    fn at(&self, key: &str) -> &Value {
        self.get(key).unwrap_or(&NULL)
    }
    fn has(&self, key: &str) -> bool {
        self.contains_key(key)
    }
}

/// Changing a document's fields.
pub trait JsonMut {
    fn fields(&mut self) -> &mut Map;

    fn put(&mut self, key: &str, value: impl Into<Value>) {
        self.fields().insert(key.to_owned(), value.into());
    }
    /// Sets the field, or takes it away when there is no value.
    fn set(&mut self, key: &str, value: Option<impl Into<Value>>) {
        match value {
            Some(value) => self.put(key, value),
            None => self.drop_field(key),
        }
    }
    /// Takes a field away. The others keep their order.
    fn drop_field(&mut self, key: &str) {
        self.fields().shift_remove(key);
    }
    /// The field as a list to change; made when it isn't one.
    fn list_mut(&mut self, key: &str) -> &mut Vec<Value> {
        let held = self.fields().entry(key).or_insert_with(|| Value::Array(Vec::new()));
        if !held.is_array() {
            *held = Value::Array(Vec::new());
        }
        held.as_array_mut().expect("made just above")
    }
    /// The field as an object to change; made when it isn't one.
    fn object_mut(&mut self, key: &str) -> &mut Map {
        let held = self.fields().entry(key).or_insert_with(|| Value::Object(Map::new()));
        if !held.is_object() {
            *held = Value::Object(Map::new());
        }
        held.as_object_mut().expect("made just above")
    }
}

impl JsonMut for Map {
    fn fields(&mut self) -> &mut Map {
        self
    }
}

impl JsonMut for Value {
    /// A value that is no object becomes an empty one.
    fn fields(&mut self) -> &mut Map {
        if !self.is_object() {
            *self = Value::Object(Map::new());
        }
        self.as_object_mut().expect("made just above")
    }
}

/// Whether a value counts as true in a condition.
pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(yes) => *yes,
        Value::Number(number) => number.as_f64().is_some_and(|number| number != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// A whole number, whatever way it was written.
pub fn whole(value: &Value) -> Option<i64> {
    value.as_i64().or_else(|| value.as_f64().filter(|number| number.fract() == 0.0 && number.abs() < 9.1e15).map(|number| number as i64))
}

/// A number as the app writes it: whole numbers have no fraction. Not a number is null.
pub fn number(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() < 9.007_199_254_740_992e15 {
        Value::from(value as i64)
    } else {
        serde_json::Number::from_f64(value).map_or(Value::Null, Value::Number)
    }
}

/// The items with that `id`.
pub fn by_id<'a>(items: &'a [Value], id: &str) -> Option<&'a Value> {
    items.iter().find(|item| item.text("id") == Some(id))
}

pub fn by_id_mut<'a>(items: &'a mut [Value], id: &str) -> Option<&'a mut Value> {
    items.iter_mut().find(|item| item.text("id") == Some(id))
}
