//! The state a window shows, held in pieces that each have a version.
//!
//! A piece is made again only when something it shows changed, and it takes a new version only when
//! what it holds is different. What was sent is told by those versions, never by writing the state as
//! text. Lists of things with an `id` (`chats`, `runs`) keep each item apart, so that one new message
//! costs one item.

use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
};

use bk_base::{Json, Map, Value};
use indexmap::IndexMap;

/// The lists that are held item by item.
pub const LISTS: [&str; 2] = ["chats", "runs"];

/// A piece and the number of the change that made it.
#[derive(Clone, Debug)]
pub struct Entry {
    pub value: Arc<Value>,
    pub version: u64,
}

/// A list of things with an `id`.
#[derive(Clone, Debug, Default)]
pub struct Items {
    pub order: Vec<String>,
    pub items: HashMap<String, Entry>,
    /// When the ids, or their order, last changed.
    pub order_version: u64,
    // One current version per id. No event history, even with a stalled or hidden page.
    by_version: BTreeMap<u64, String>,
    working: indexmap::IndexSet<String>,
}

impl Items {
    /// The items in order.
    pub fn each(&self) -> impl Iterator<Item = (&str, &Entry)> {
        self.order.iter().filter_map(|id| Some((id.as_str(), self.items.get(id)?)))
    }

    pub fn get(&self, id: &str) -> Option<&Entry> {
        self.items.get(id)
    }

    /// When the list, or anything on it, last changed.
    pub(crate) fn version(&self) -> u64 {
        self.by_version.last_key_value().map_or(0, |(version, _)| *version).max(self.order_version)
    }

    pub(crate) fn changed(&self, since: u64) -> impl Iterator<Item = (&str, &Entry)> {
        self.by_version.range((std::ops::Bound::Excluded(since), std::ops::Bound::Unbounded)).filter_map(|(_, id)| Some((id.as_str(), self.get(id)?)))
    }

    pub(crate) fn working(&self) -> impl Iterator<Item = (&str, &Entry)> {
        self.working.iter().filter_map(|id| Some((id.as_str(), self.get(id)?)))
    }
}

/// The whole state of a window.
#[derive(Clone, Debug, Default)]
pub struct Held {
    clock: u64,
    fields: IndexMap<String, Entry>,
    lists: HashMap<&'static str, Items>,
}

static NULL: Value = Value::Null;

impl Held {
    /// The number of the last change.
    pub fn clock(&self) -> u64 {
        self.clock
    }

    fn tick(&mut self) -> u64 {
        self.clock += 1;
        self.clock
    }

    /// Holds a field. False when it was there as it is.
    pub fn put(&mut self, name: &str, value: Value) -> bool {
        if self.fields.get(name).is_some_and(|held| *held.value == value) {
            return false;
        }
        self.replace(name, Arc::new(value));
        true
    }

    /// Holds a field that something else holds as well.
    pub(crate) fn share(&mut self, name: &str, value: &Arc<Value>) {
        if !self.fields.get(name).is_some_and(|held| Arc::ptr_eq(&held.value, value) || held.value == *value) {
            self.replace(name, value.clone());
        }
    }

    fn replace(&mut self, name: &str, value: Arc<Value>) {
        let version = self.tick();
        self.fields.insert(name.to_owned(), Entry { value, version });
    }

    /// Takes a field away. False when it wasn't there.
    pub fn drop_field(&mut self, name: &str) -> bool {
        let gone = self.fields.shift_remove(name).is_some();
        if gone {
            self.tick();
        }
        gone
    }

    pub fn field(&self, name: &str) -> Option<&Entry> {
        self.fields.get(name)
    }

    pub fn value(&self, name: &str) -> &Value {
        self.fields.get(name).map_or(&NULL, |entry| &entry.value)
    }

    pub fn fields(&self) -> impl Iterator<Item = (&String, &Entry)> {
        self.fields.iter()
    }

    pub fn names(&self) -> impl Iterator<Item = &String> {
        self.fields.keys()
    }

    pub fn list(&self, name: &str) -> Option<&Items> {
        self.lists.get(name)
    }

    fn list_mut(&mut self, name: &'static str) -> &mut Items {
        self.lists.entry(name).or_default()
    }

    /// Holds an item of a list. False when it was there as it is.
    pub fn put_item(&mut self, list: &'static str, id: &str, value: Value) -> bool {
        if self.lists.get(list).and_then(|items| items.items.get(id)).is_some_and(|held| *held.value == value) {
            return false;
        }
        self.replace_item(list, id, value);
        true
    }

    /// Holds an item of a list that something else holds as well.
    pub(crate) fn share_item(&mut self, list: &'static str, id: &str, value: &Arc<Value>) {
        let held = self.lists.get(list).and_then(|items| items.items.get(id));
        if !held.is_some_and(|held| Arc::ptr_eq(&held.value, value) || held.value == *value) {
            self.hold_item(list, id, value.clone());
        }
    }

    /// Holds an item that is known to differ, without comparing.
    pub fn replace_item(&mut self, list: &'static str, id: &str, value: Value) {
        self.hold_item(list, id, Arc::new(value));
    }

    fn hold_item(&mut self, list: &'static str, id: &str, value: Arc<Value>) {
        let version = self.tick();
        let items = self.list_mut(list);
        if list == "runs" && value.text("status") == Some("Working") {
            items.working.insert(id.to_owned());
        } else {
            items.working.shift_remove(id);
        }
        if let Some(old) = items.items.insert(id.to_owned(), Entry { value, version }) {
            items.by_version.remove(&old.version);
        }
        items.by_version.insert(version, id.to_owned());
    }

    /// Says which items the list has, and in what order. Items that aren't on it are dropped.
    pub fn set_order(&mut self, list: &'static str, order: Vec<String>) {
        if self.lists.get(list).is_some_and(|items| items.order == order) {
            return;
        }
        let version = self.tick();
        let items = self.list_mut(list);
        let keep: std::collections::HashSet<&String> = order.iter().collect();
        items.items.retain(|id, _| keep.contains(id));
        items.by_version.retain(|_, id| keep.contains(id));
        items.working = order.iter().filter(|id| items.working.contains(*id)).cloned().collect();
        items.order = order;
        items.order_version = version;
    }

    /// Takes a list away, as a field that is not one.
    pub fn drop_list(&mut self, list: &'static str) {
        if self.lists.remove(list).is_some() {
            self.tick();
        }
    }

    /// The state as a window has it: fields and lists in one object.
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        for (name, entry) in &self.fields {
            out.insert(name.clone(), (*entry.value).clone());
        }
        for name in LISTS {
            if let Some(items) = self.lists.get(name) {
                out.insert(name.into(), Value::Array(items.each().map(|(_, entry)| (*entry.value).clone()).collect()));
            }
        }
        Value::Object(out)
    }

    /// Holds a whole state that is given as one object (a test's, or another computer's).
    pub fn from_value(state: &Value) -> Self {
        let mut held = Self::default();
        held.take(state);
        held
    }

    /// Makes this hold `state`: what differs is changed and takes a new version.
    pub fn take(&mut self, state: &Value) {
        let Some(map) = state.as_object() else { return };
        let there: Vec<String> = self.fields.keys().filter(|name| !map.contains_key(name.as_str()) && !LISTS.contains(&name.as_str())).cloned().collect();
        for name in there {
            self.drop_field(&name);
        }
        for list in LISTS {
            if !map.contains_key(list) {
                self.drop_list(list);
            }
        }
        for (name, value) in map {
            match LISTS.iter().find(|list| **list == name.as_str()) {
                Some(list) if value.is_array() => {
                    let rows = value.as_array().map(Vec::as_slice).unwrap_or_default();
                    let mut order = Vec::with_capacity(rows.len());
                    for row in rows {
                        let id = row.text("id").unwrap_or_default().to_owned();
                        self.put_item(list, &id, row.clone());
                        order.push(id);
                    }
                    self.set_order(list, order);
                }
                _ => {
                    self.put(name, value.clone());
                }
            }
        }
    }
}
