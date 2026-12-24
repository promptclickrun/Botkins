//! Tokens the person pasted, as the tools Botkins starts read them: in their environment.
//!
//! `desktop/desktop/terminal/signin.mjs` puts a pasted Claude token in its own `process.env`, which
//! every tool it starts inherits. Here the same variables are kept apart, and the finder of a
//! provider's tool adds them to the environment it starts the tool in.

use std::{collections::BTreeMap, sync::Arc};

use parking_lot::RwLock;

/// Variables set from the vault.
#[derive(Clone, Default)]
pub struct Held(Arc<RwLock<BTreeMap<String, String>>>, Option<Source>);

/// Reads the variables each time, where another part keeps them.
type Source = Arc<dyn Fn() -> BTreeMap<String, String> + Send + Sync>;

impl Held {
    pub fn new() -> Self {
        Self::default()
    }

    /// The variable of a pasted Claude token, read from `token` each time a tool is started: the
    /// process that runs the chats gets the token with the keys, and gets it again when it changes.
    pub fn claude(token: impl Fn() -> Option<String> + Send + Sync + 'static) -> Self {
        Self(Arc::default(), Some(Arc::new(move || token().map(|token| crate::signin::claude_env(&token)).unwrap_or_default())))
    }

    /// Replaces every variable held.
    pub fn replace(&self, variables: BTreeMap<String, String>) {
        *self.0.write() = variables;
    }

    pub fn all(&self) -> BTreeMap<String, String> {
        let mut all = self.0.read().clone();
        if let Some(source) = &self.1 {
            all.extend(source());
        }
        all
    }

    pub fn get(&self, name: &str) -> Option<String> {
        self.all().remove(name)
    }
}
