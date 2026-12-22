//! Tokens the person pasted, as the tools Botkins starts read them: in their environment.
//!
//! `desktop/desktop/terminal/signin.mjs` puts a pasted Claude token in its own `process.env`, which
//! every tool it starts inherits. Here the same variables are kept apart, and the finder of a
//! provider's tool adds them to the environment it starts the tool in.

use std::{collections::BTreeMap, sync::Arc};

use parking_lot::RwLock;

/// Variables set from the vault.
#[derive(Clone, Default)]
pub struct Held(Arc<RwLock<BTreeMap<String, String>>>);

impl Held {
    pub fn new() -> Self {
        Self::default()
    }

    /// Replaces every variable held.
    pub fn replace(&self, variables: BTreeMap<String, String>) {
        *self.0.write() = variables;
    }

    pub fn all(&self) -> BTreeMap<String, String> {
        self.0.read().clone()
    }

    pub fn get(&self, name: &str) -> Option<String> {
        self.0.read().get(name).cloned()
    }
}
