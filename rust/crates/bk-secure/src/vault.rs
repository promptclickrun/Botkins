//! The vault as the rest of the host asks for it (`desktop/desktop/vault.mjs`, as the workspace
//! uses it): an id, a secret and what it is about. Every secret in it is hidden from what is kept.

use std::sync::Arc;

use bk_base::{Map, Result, Value};
use bk_credentials::vault::Vault as Store;
use parking_lot::Mutex;

/// The host's `Vault` over the shared store of secrets. The second part is told of every change.
pub struct SharedVault(pub Arc<Mutex<Store>>, pub Arc<dyn Fn() + Send + Sync>);

impl bk_core::Vault for SharedVault {
    fn is_locked(&self) -> bool {
        self.0.lock().locked()
    }

    /// The text of a secret. This is the one place the host's trait wants a plain `String`; whoever
    /// calls it holds the text only as long as it needs it.
    fn get(&self, id: &str) -> Option<String> {
        self.0.lock().get(id).map(|secret| secret.expose().to_owned())
    }

    fn put(&self, id: &str, secret: &str, about: Map) -> Result<()> {
        self.0.lock().put(secret, &Value::Object(about), Some(id))?;
        (self.1)();
        Ok(())
    }

    fn remove(&self, id: &str) {
        let removed = self.0.lock().remove(&Store::reference(id));
        match removed {
            Ok(_) => (self.1)(),
            Err(error) => tracing::warn!(%error, "could not remove a secret from the vault"),
        }
    }

    fn prune(&self, owner: &str, keep: &std::collections::HashSet<String>) {
        match self.0.lock().prune(owner, keep) {
            Ok(0) => {}
            Ok(_) => (self.1)(),
            Err(error) => tracing::warn!(%error, "could not prune the vault"),
        }
    }
}
