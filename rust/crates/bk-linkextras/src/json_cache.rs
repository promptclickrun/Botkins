//! Keeps the JSON of records that did not change, so a following phone does not make the computer
//! write a long turn's steps again every few tens of milliseconds while a reply streams. Follows
//! `json-cache.mjs`.
//!
//! The app changes its state in place, so a record's identity says nothing about whether it changed.
//! A record is therefore remembered by what it held: the same keys in the same order with equal
//! values, compared one by one. That is exact for a flat record (every value a string, number,
//! boolean or null), which is what a step and a message nearly always are. A record with a nested
//! object or array is never remembered: it is copied and written afresh each time. Nothing here
//! changes the bytes a phone gets.
//!
//! JavaScript knows a record by the object it is. Here the caller gives the record's identity (the
//! address of the row it was read from, or its chat and id): whatever it is, a record whose values
//! changed under the same identity is a new copy.

use std::{
    collections::HashMap,
    hash::Hash,
    sync::{Arc, OnceLock},
};

use bk_base::{Value, js};
use parking_lot::Mutex;

/// A copy made by [`Interner::interned`]: never changed by anyone, its JSON written once.
#[derive(Debug)]
pub struct Copy {
    value: Value,
    text: OnceLock<String>,
    /// False for a copy that is written inline each time (a record with something nested in it).
    remembered: bool,
}

impl Copy {
    fn new(value: Value, remembered: bool) -> Arc<Self> {
        Arc::new(Self { value, text: OnceLock::new(), remembered })
    }

    /// The copy itself.
    pub fn value(&self) -> &Value {
        &self.value
    }

    /// Its JSON, written the first time it is asked for.
    pub fn text(&self) -> &str {
        self.text.get_or_init(|| js::stringify(&self.value))
    }
}

struct Seen {
    keys: Vec<String>,
    values: Vec<Value>,
    copy: Arc<Copy>,
}

/// Remembers the copies made of records, by the identity the caller knows them by.
pub struct Interner<K: Hash + Eq> {
    seen: Mutex<HashMap<K, Seen>>,
}

impl<K: Hash + Eq> Default for Interner<K> {
    fn default() -> Self {
        Self { seen: Mutex::new(HashMap::new()) }
    }
}

fn flat(value: &Value) -> bool {
    !matches!(value, Value::Array(_) | Value::Object(_))
}

impl<K: Hash + Eq> Interner<K> {
    /// `make(record)` for a plain record, and the very same copy again for as long as the record's own
    /// values stay equal. `make` must build a new value from the record alone. A record that is not an
    /// object, or holds a nested value, is copied each time and not remembered.
    pub fn interned(&self, identity: K, record: &Value, make: impl FnOnce(&Value) -> Value) -> Arc<Copy> {
        let Some(fields) = record.as_object() else { return Copy::new(make(record), false) };
        let mut seen = self.seen.lock();
        if let Some(held) = seen.get(&identity)
            && held.keys.len() == fields.len()
            && held.keys.iter().zip(&held.values).zip(fields).all(|((key, value), (own, now))| key == own && value == now)
        {
            return held.copy.clone();
        }
        let remembered = fields.values().all(flat);
        let copy = Copy::new(make(record), remembered);
        if !remembered {
            seen.remove(&identity);
            return copy;
        }
        seen.insert(identity, Seen { keys: fields.keys().cloned().collect(), values: fields.values().cloned().collect(), copy: copy.clone() });
        copy
    }

    /// Forgets the record known as `identity`.
    pub fn forget(&self, identity: &K) {
        self.seen.lock().remove(identity);
    }

    /// How many records are remembered.
    pub fn len(&self) -> usize {
        self.seen.lock().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// A value to write, in which some pieces are copies written once.
#[derive(Clone, Debug)]
pub enum Node {
    Value(Value),
    Cached(Arc<Copy>),
    Array(Vec<Node>),
    Object(Vec<(String, Node)>),
}

impl From<Value> for Node {
    fn from(value: Value) -> Self {
        Self::Value(value)
    }
}

/// Text being written as fragments: runs of small text, and between them each cached copy's text as the one string it is.
#[derive(Default)]
struct Fragments {
    out: Vec<String>,
    pending: String,
}

impl Fragments {
    fn cached(&mut self, text: &str) {
        if !self.pending.is_empty() {
            self.out.push(std::mem::take(&mut self.pending));
        }
        self.out.push(text.to_owned());
    }

    fn done(mut self) -> Vec<String> {
        if !self.pending.is_empty() {
            self.out.push(self.pending);
        }
        self.out
    }
}

fn write(into: &mut Fragments, node: &Node) {
    match node {
        Node::Value(value) => into.pending.push_str(&js::stringify(value)),
        Node::Cached(copy) if copy.remembered => into.cached(copy.text()),
        Node::Cached(copy) => into.pending.push_str(&js::stringify(&copy.value)),
        Node::Array(items) => {
            into.pending.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    into.pending.push(',');
                }
                write(into, item);
            }
            into.pending.push(']');
        }
        Node::Object(fields) => {
            into.pending.push('{');
            for (index, (key, item)) in fields.iter().enumerate() {
                if index > 0 {
                    into.pending.push(',');
                }
                into.pending.push_str(&js::stringify(&Value::String(key.clone())));
                into.pending.push(':');
                write(into, item);
            }
            into.pending.push('}');
        }
    }
}

/// `JSON.stringify(value)`, byte for byte, as fragments: a copy made by `interned` is one fragment
/// (written once, the same string every time), so two writes of the same part with nothing changed
/// have fragments that are equal one by one ([`same_fragments`]) and need never be joined to be compared.
pub fn json_fragments(node: &Node) -> Vec<String> {
    let mut into = Fragments::default();
    write(&mut into, node);
    into.done()
}

/// Whether two writes came out as the same text, without joining them.
pub fn same_fragments(a: &[String], b: &[String]) -> bool {
    a == b
}

/// `JSON.stringify(value)`, byte for byte, with each copy made by `interned` written once.
pub fn json_of(node: &Node) -> String {
    json_fragments(node).concat()
}

/// A tree of JSON in which `{"$interned": record}` stands for the copy made of that record (identity: its position),
/// as the test files of the JavaScript write it.
pub fn node_of(value: &Value, interner: &Interner<String>, at: &str) -> Node {
    match value {
        Value::Object(fields) if fields.len() == 1 && fields.contains_key("$interned") => {
            Node::Cached(interner.interned(at.to_owned(), &fields["$interned"], Value::clone))
        }
        Value::Object(fields) => Node::Object(fields.iter().map(|(key, item)| (key.clone(), node_of(item, interner, &format!("{at}/{key}")))).collect()),
        Value::Array(items) => Node::Array(items.iter().enumerate().map(|(index, item)| node_of(item, interner, &format!("{at}/{index}"))).collect()),
        other => Node::Value(other.clone()),
    }
}
