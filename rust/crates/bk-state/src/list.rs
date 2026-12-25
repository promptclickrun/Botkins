//! What the state shares with its copies ([`crate::Store::snapshot`]).
//!
//! A copy of the state is a pointer to each document. A document that is changed while a copy still has it is copied then,
//! alone: the copy keeps what it had.

use std::{iter::Map as Mapped, ops::Index, slice::Iter as Slice, sync::Arc};

use bk_base::Value;
use serde::{Serialize, Serializer};

/// The documents of one kind, in order.
#[derive(Debug)]
pub struct List<T>(Vec<Arc<T>>);

/// The documents one after the other, from either end.
pub type Each<'a, T> = Mapped<Slice<'a, Arc<T>>, fn(&'a Arc<T>) -> &'a T>;

impl<T> List<T> {
    pub fn iter(&self) -> Each<'_, T> {
        self.0.iter().map(|one| &**one)
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn get(&self, at: usize) -> Option<&T> {
        self.0.get(at).map(|one| &**one)
    }

    pub fn first(&self) -> Option<&T> {
        self.get(0)
    }

    pub fn last(&self) -> Option<&T> {
        self.0.last().map(|one| &**one)
    }

    pub(crate) fn insert(&mut self, at: usize, one: T) {
        self.0.insert(at, Arc::new(one));
    }

    pub(crate) fn push(&mut self, one: T) {
        self.0.push(Arc::new(one));
    }

    pub(crate) fn retain(&mut self, mut keep: impl FnMut(&T) -> bool) {
        self.0.retain(|one| keep(one));
    }
}

impl<T: Clone> List<T> {
    /// The first that fits, to change.
    pub(crate) fn find_mut(&mut self, fits: impl Fn(&T) -> bool) -> Option<&mut T> {
        self.0.iter_mut().find(|one| fits(one)).map(Arc::make_mut)
    }

    /// Those that fit, to change.
    pub(crate) fn each_mut(&mut self, fits: impl Fn(&T) -> bool) -> impl Iterator<Item = &mut T> {
        self.0.iter_mut().filter(move |one| fits(one)).map(Arc::make_mut)
    }

    pub(crate) fn remove(&mut self, at: usize) -> T {
        Arc::unwrap_or_clone(self.0.remove(at))
    }
}

impl<T> Default for List<T> {
    fn default() -> Self {
        Self(Vec::new())
    }
}

/// The same documents, not copies of them.
impl<T> Clone for List<T> {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

impl<T> From<Vec<T>> for List<T> {
    fn from(all: Vec<T>) -> Self {
        Self(all.into_iter().map(Arc::new).collect())
    }
}

impl<T> FromIterator<T> for List<T> {
    fn from_iter<I: IntoIterator<Item = T>>(all: I) -> Self {
        Self(all.into_iter().map(Arc::new).collect())
    }
}

impl<T> Index<usize> for List<T> {
    type Output = T;
    fn index(&self, at: usize) -> &T {
        &self.0[at]
    }
}

impl<'a, T> IntoIterator for &'a List<T> {
    type Item = &'a T;
    type IntoIter = Each<'a, T>;
    fn into_iter(self) -> Each<'a, T> {
        self.iter()
    }
}

impl<T: Serialize> Serialize for List<T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(self)
    }
}

/// The keys of the state that aren't collections, in the order they came in.
#[derive(Clone, Debug, Default)]
pub struct Keys(Vec<(String, Arc<Value>)>);

impl Keys {
    pub fn get(&self, key: &str) -> Option<&Value> {
        self.0.iter().find(|(held, _)| held == key).map(|(_, value)| &**value)
    }

    pub fn contains_key(&self, key: &str) -> bool {
        self.get(key).is_some()
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &Value)> {
        self.0.iter().map(|(key, value)| (&**key, &**value))
    }

    /// A key to change. It is null when it wasn't there.
    pub(crate) fn entry(&mut self, key: &str) -> &mut Value {
        let at = self.0.iter().position(|(held, _)| held == key).unwrap_or_else(|| {
            self.0.push((key.to_owned(), Arc::default()));
            self.0.len() - 1
        });
        Arc::make_mut(&mut self.0[at].1)
    }

    pub(crate) fn remove(&mut self, key: &str) -> Option<Value> {
        let at = self.0.iter().position(|(held, _)| held == key)?;
        Some(Arc::unwrap_or_clone(self.0.remove(at).1))
    }
}

impl From<bk_base::Map> for Keys {
    fn from(map: bk_base::Map) -> Self {
        Self(map.into_iter().map(|(key, value)| (key, Arc::new(value))).collect())
    }
}
