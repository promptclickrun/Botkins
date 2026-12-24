//! What the plans ask of the host around them, so a test can give its own and the plans hold no
//! workspace of their own.

use bk_base::{Map, Result};
use bk_core::BoxFuture;

/// The host around the providers.
pub trait Around: Send + Sync {
    /// The secret kept under this id, or none.
    fn vault_get(&self, id: &str) -> Option<String>;
    /// Keeps a secret under this id. `about` is `{ label, kind, owner }`.
    fn vault_put(&self, id: &str, secret: &str, about: Map) -> Result<()>;
    /// Takes a secret away. True when there was one.
    fn vault_remove(&self, id: &str) -> bool;
    /// A provider was signed in or out, or its settings changed: its status and models are read again.
    fn changed(&self, id: &str) -> BoxFuture<()>;
    /// Switches a provider on when it is off (a key provider whose key and settings are complete).
    fn enable(&self, id: &str) -> BoxFuture<()>;
    /// Opens a page in the person's browser. Only a web page opens.
    fn open_external(&self, url: &str) -> BoxFuture<Result<()>>;
    /// A turn or a background job of the provider runs.
    fn busy(&self, id: &str) -> bool;
    /// Lets go of the sessions open on a provider's old sign-in or settings, even those at work.
    fn release(&self, id: &str) -> BoxFuture<()>;
}
