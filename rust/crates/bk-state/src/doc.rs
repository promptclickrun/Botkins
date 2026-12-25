//! Documents with some fields of their own.
//!
//! A chat or a run has a dozen fields the host reads all the time and a hundred that one feature or
//! another keeps on it. The first are typed. The rest stay as JSON in `extra`, exactly as they were
//! read, and so does a typed field whose value has another type than expected: nothing that another
//! version of the app wrote is lost by being read here.

use bk_base::{Map, Value, json::whole};
use serde::{Deserialize, Deserializer, Serialize, Serializer, ser::SerializeMap};

/// A type a document's own field can have.
pub trait Field: Default {
    /// The value as this type, or the value back when it isn't one.
    fn take(value: Value) -> Result<Self, Value>;
    /// Whether the document has the field.
    fn present(&self) -> bool;
}

/// Text that is there or isn't: an empty one is not written.
impl Field for String {
    fn take(value: Value) -> Result<Self, Value> {
        match value {
            Value::String(text) if !text.is_empty() => Ok(text),
            other => Err(other),
        }
    }
    fn present(&self) -> bool {
        !self.is_empty()
    }
}

/// A time or a count. 0 when it isn't there, and always written.
impl Field for i64 {
    fn take(value: Value) -> Result<Self, Value> {
        whole(&value).ok_or(value)
    }
    fn present(&self) -> bool {
        true
    }
}

macro_rules! optional {
    ($($of:ty => |$value:ident| $take:expr;)*) => {
        $(impl Field for Option<$of> {
            fn take($value: Value) -> Result<Self, Value> {
                $take
            }
            fn present(&self) -> bool {
                self.is_some()
            }
        })*
    };
}

optional! {
    String => |value| match value { Value::String(text) => Ok(Some(text)), other => Err(other) };
    i64 => |value| whole(&value).map(Some).ok_or(value);
    f64 => |value| if value.is_number() { Ok(value.as_f64()) } else { Err(value) };
    bool => |value| value.as_bool().map(Some).ok_or(value);
    Map => |value| match value { Value::Object(map) => Ok(Some(map)), other => Err(other) };
    Vec<Value> => |value| match value { Value::Array(items) => Ok(Some(items)), other => Err(other) };
    Vec<String> => |value| match value {
        Value::Array(items) if items.iter().all(Value::is_string) => {
            Ok(Some(items.into_iter().filter_map(|item| match item { Value::String(text) => Some(text), _ => None }).collect()))
        }
        other => Err(other),
    };
}

/// A document: its own fields, then the rest.
pub trait Doc: Sized + Default {
    fn from_map(map: Map) -> Self;
    /// Writes every field but those named in `without`.
    fn write<M: SerializeMap>(&self, map: &mut M, without: &[&str]) -> Result<(), M::Error>;

    /// The document as JSON, without the rows it owns (a chat's messages, a run's steps).
    fn to_map(&self) -> Map {
        self.to_map_without(&[])
    }
    /// [`Doc::to_map`] without these fields, which are not copied first: a chat's saved forks can be whole transcripts.
    fn to_map_without(&self, without: &[&str]) -> Map {
        match serde_json::to_value(Written(self, without)) {
            Ok(Value::Object(map)) => map,
            _ => Map::new(),
        }
    }
    /// The same as text.
    fn to_text(&self) -> String {
        serde_json::to_string(&Written(self, &[])).unwrap_or_else(|_| "{}".into())
    }
}

struct Written<'a, D>(&'a D, &'a [&'a str]);

impl<D: Doc> Serialize for Written<'_, D> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(None)?;
        self.0.write(&mut map, self.1)?;
        map.end()
    }
}

pub fn serialize<D: Doc, S: Serializer>(doc: &D, serializer: S) -> Result<S::Ok, S::Error> {
    Written(doc, &[]).serialize(serializer)
}

pub fn deserialize<'de, T: Doc, D: Deserializer<'de>>(deserializer: D) -> Result<T, D::Error> {
    Map::deserialize(deserializer).map(T::from_map)
}

macro_rules! document {
    (
        $(#[$about:meta])*
        pub struct $Name:ident {
            $($(#[$note:meta])* pub $field:ident: $Type:ty = $key:literal,)*
        }
        rows { $($(#[$rnote:meta])* pub $rows:ident: $Rows:ty,)* }
    ) => {
        $(#[$about])*
        #[derive(Clone, Debug, Default)]
        pub struct $Name {
            $($(#[$note])* pub $field: $Type,)*
            /// Every other field, as it was read.
            pub extra: bk_base::Map,
            $($(#[$rnote])* pub $rows: $Rows,)*
        }

        impl $crate::doc::Doc for $Name {
            fn from_map(mut map: bk_base::Map) -> Self {
                $(let $field = match map.shift_remove($key) {
                    Some(value) => match <$Type as $crate::doc::Field>::take(value) {
                        Ok(value) => value,
                        Err(value) => {
                            map.insert($key.to_owned(), value);
                            <$Type>::default()
                        }
                    },
                    None => <$Type>::default(),
                };)*
                Self { $($field,)* extra: map, $($rows: <$Rows>::default(),)* }
            }

            fn write<M: serde::ser::SerializeMap>(&self, map: &mut M, without: &[&str]) -> Result<(), M::Error> {
                $(if $crate::doc::Field::present(&self.$field) && !without.contains(&$key) {
                    map.serialize_entry($key, &self.$field)?;
                })*
                for (key, value) in &self.extra {
                    // A field that has a value of its own type now is not what was read any more.
                    let own = match key.as_str() {
                        $($key => $crate::doc::Field::present(&self.$field),)*
                        _ => false,
                    };
                    if !own && !without.contains(&key.as_str()) {
                        map.serialize_entry(key, value)?;
                    }
                }
                Ok(())
            }
        }

        impl serde::Serialize for $Name {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                $crate::doc::serialize(self, serializer)
            }
        }

        impl<'de> serde::Deserialize<'de> for $Name {
            fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                $crate::doc::deserialize(deserializer)
            }
        }

        impl $Name {
            /// Any field by its name in JSON, as JSON.
            pub fn field(&self, key: &str) -> bk_base::Value {
                match key {
                    $($key if $crate::doc::Field::present(&self.$field) => serde_json::to_value(&self.$field).unwrap_or_default(),)*
                    _ => self.extra.get(key).cloned().unwrap_or_default(),
                }
            }

            /// A copy with these fields alone, and without its rows. The others aren't copied first.
            pub fn only(&self, keys: &[&str]) -> Self {
                Self {
                    $($field: if keys.contains(&$key) { self.$field.clone() } else { <$Type>::default() },)*
                    extra: keys.iter().filter_map(|key| Some(((*key).to_owned(), self.extra.get(*key)?.clone()))).collect(),
                    $($rows: <$Rows>::default(),)*
                }
            }

            /// A copy without these fields. They aren't copied first.
            pub fn without(&self, keys: &[&str]) -> Self {
                Self {
                    $($field: if keys.contains(&$key) { <$Type>::default() } else { self.$field.clone() },)*
                    extra: self.extra.iter().filter(|(key, _)| !keys.contains(&key.as_str())).map(|(key, value)| (key.clone(), value.clone())).collect(),
                    $($rows: self.$rows.clone(),)*
                }
            }

            /// These fields alone, as JSON. The others aren't copied first.
            pub fn pick(&self, keys: &[&str]) -> bk_base::Map {
                let there = |key: &str| match key {
                    $($key if $crate::doc::Field::present(&self.$field) => true,)*
                    _ => self.extra.contains_key(key),
                };
                keys.iter().filter(|key| there(key)).map(|key| ((*key).to_owned(), self.field(key))).collect()
            }
        }
    };
}
pub(crate) use document;
