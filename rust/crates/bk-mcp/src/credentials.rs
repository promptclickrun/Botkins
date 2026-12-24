//! Where the secrets of MCP servers are kept: the vault.
//!
//! The host's `bk_core::Vault` can keep, read and drop a secret under an id; the window's lists of credentials
//! need more of it (a listing, how it is protected, a reset). `Credentials` is what this crate asks of a vault:
//! the extra methods have an answer for a host whose vault can't give it, and a host that can passes its own.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use bk_base::{Error, Json, Map, Result, Value};
use bk_core::Workspace;
use parking_lot::Mutex;

/// What a stored reference starts with.
pub const REF: &str = "vault:";

/// Whether a value is a vault reference.
pub fn is_ref(value: &str) -> bool {
    value.starts_with(REF)
}

/// The id a reference or a bare id names.
pub fn id_of(reference: &str) -> &str {
    reference.strip_prefix(REF).unwrap_or(reference)
}

/// The vault, as this crate asks of it. A reference is `vault:<id>`; a bare id names the same entry.
pub trait Credentials: Send + Sync {
    /// Whether secrets can't be opened now.
    fn locked(&self) -> bool {
        false
    }
    /// The secret behind a reference.
    fn get(&self, reference: &str) -> Option<String>;
    /// Keeps a secret and returns its reference. With `id`, replaces that entry's secret. `about` is `{ owner, kind, label }`.
    fn put(&self, secret: &str, about: &Value, id: Option<&str>) -> Result<String>;
    fn remove(&self, reference: &str);
    fn has(&self, reference: &str) -> bool {
        self.get(reference).is_some()
    }
    /// Changes whenever an entry does; none for a vault that can't say.
    fn revision(&self) -> Option<u64> {
        None
    }
    /// Every entry without its secret: `{ id, label, kind, owner, createdAt?, updatedAt? }`.
    fn list(&self) -> Vec<Value> {
        Vec::new()
    }
    /// How the vault is protected, in the words of the credentials page.
    fn protection(&self) -> String {
        "unknown".to_owned()
    }
    /// Why the vault is shut, when it is.
    fn reason(&self) -> Option<String> {
        None
    }
    /// Forgets everything the vault holds; whether it could.
    fn reset(&self) -> bool {
        false
    }
    /// Removes every entry of `owner` that is not in `keep`; how many went.
    fn prune(&self, _owner: &str, _keep: &HashSet<String>) -> usize {
        0
    }
}

/// The workspace's vault.
pub struct WorkspaceCredentials(pub Arc<Workspace>);

impl Credentials for WorkspaceCredentials {
    fn locked(&self) -> bool {
        self.0.vault().is_locked()
    }

    fn get(&self, reference: &str) -> Option<String> {
        self.0.vault().get(id_of(reference))
    }

    fn put(&self, secret: &str, about: &Value, id: Option<&str>) -> Result<String> {
        let id = id.filter(|id| !id.is_empty()).map_or_else(bk_base::uuid, str::to_owned);
        let about: Map = about.as_object().cloned().unwrap_or_default();
        self.0.vault().put(&id, secret, about)?;
        Ok(format!("{REF}{id}"))
    }

    fn remove(&self, reference: &str) {
        self.0.vault().remove(id_of(reference));
    }
}

/// The host's shared store of secrets, as this crate asks of a vault.
impl Credentials for bk_secure::vault::SharedVault {
    fn locked(&self) -> bool {
        self.0.lock().locked()
    }

    fn get(&self, reference: &str) -> Option<String> {
        self.0.lock().get(reference).map(|secret| secret.expose().to_owned())
    }

    fn put(&self, secret: &str, about: &Value, id: Option<&str>) -> Result<String> {
        let reference = self.0.lock().put(secret, about, id.filter(|id| !id.is_empty()).map(id_of))?;
        (self.1)();
        Ok(reference)
    }

    fn remove(&self, reference: &str) {
        let removed = self.0.lock().remove(reference);
        match removed {
            Ok(_) => (self.1)(),
            Err(error) => tracing::warn!(%error, "could not remove a secret from the vault"),
        }
    }

    fn has(&self, reference: &str) -> bool {
        self.0.lock().has(reference)
    }

    fn revision(&self) -> Option<u64> {
        Some(self.0.lock().revision())
    }

    fn list(&self) -> Vec<Value> {
        self.0.lock().list()
    }

    fn protection(&self) -> String {
        self.0.lock().protection().to_owned()
    }

    fn reason(&self) -> Option<String> {
        self.0.lock().reason().map(|reason| reason.as_str().to_owned())
    }

    fn reset(&self) -> bool {
        let reset = self.0.lock().reset();
        (self.1)();
        reset
    }

    fn prune(&self, owner: &str, keep: &HashSet<String>) -> usize {
        let references: HashSet<String> = keep.iter().map(|id| format!("{REF}{id}")).collect();
        let pruned = self.0.lock().prune(owner, &references).unwrap_or(0);
        if pruned > 0 {
            (self.1)();
        }
        pruned
    }
}

/// A vault in memory, for tests and for a host without one.
#[derive(Default)]
pub struct Memory {
    entries: Mutex<HashMap<String, (String, Value)>>,
    revision: Mutex<u64>,
    shut: Mutex<bool>,
}

impl Memory {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Shuts or opens it.
    pub fn lock(&self, shut: bool) {
        *self.shut.lock() = shut;
    }

    /// How many entries it holds.
    pub fn len(&self) -> usize {
        self.entries.lock().len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.lock().is_empty()
    }
}

impl Credentials for Memory {
    fn locked(&self) -> bool {
        *self.shut.lock()
    }

    fn get(&self, reference: &str) -> Option<String> {
        if self.locked() {
            return None;
        }
        self.entries.lock().get(id_of(reference)).map(|(secret, _)| secret.clone())
    }

    fn put(&self, secret: &str, about: &Value, id: Option<&str>) -> Result<String> {
        if self.locked() {
            return Err(Error::new(
                "Botkins can't open its credential vault on this computer, so it can't save this. Reset the vault in Settings › Credential Vault, then enter your keys again.",
            ));
        }
        if secret.is_empty() {
            return Err(Error::new("Invalid secret"));
        }
        let id = id.filter(|id| !id.is_empty()).map_or_else(bk_base::uuid, |id| id_of(id).to_owned());
        self.entries.lock().insert(id.clone(), (secret.to_owned(), about.clone()));
        *self.revision.lock() += 1;
        Ok(format!("{REF}{id}"))
    }

    fn remove(&self, reference: &str) {
        if self.entries.lock().remove(id_of(reference)).is_some() {
            *self.revision.lock() += 1;
        }
    }

    fn revision(&self) -> Option<u64> {
        Some(*self.revision.lock())
    }

    fn list(&self) -> Vec<Value> {
        let entries = self.entries.lock();
        let mut items: Vec<Value> = entries
            .iter()
            .map(|(id, (_, about))| bk_base::json!({"id": id, "label": about.text("label").unwrap_or(""), "kind": about.text("kind").unwrap_or(""), "owner": about.text("owner").unwrap_or("")}))
            .collect();
        items.sort_by(|a, b| a.text("label").cmp(&b.text("label")).then(a.text("id").cmp(&b.text("id"))));
        items
    }

    fn protection(&self) -> String {
        "memory".to_owned()
    }

    fn reset(&self) -> bool {
        self.entries.lock().clear();
        *self.revision.lock() += 1;
        true
    }

    fn prune(&self, owner: &str, keep: &HashSet<String>) -> usize {
        let mut entries = self.entries.lock();
        let doomed: Vec<String> =
            entries.iter().filter(|(id, (_, about))| about.text("owner") == Some(owner) && !keep.contains(*id)).map(|(id, _)| id.clone()).collect();
        for id in &doomed {
            entries.remove(id);
        }
        if !doomed.is_empty() {
            *self.revision.lock() += 1;
        }
        doomed.len()
    }
}
