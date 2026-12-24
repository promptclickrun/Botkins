//! What this crate asks of the host around it, so that a test can give its own and the payments
//! hold no workspace of their own.
//!
//! Every method has an answer that does nothing, so a host only gives what it has.

use std::{future::Future, path::PathBuf, pin::Pin, sync::Arc, time::Duration};

use bk_base::{Error, Result, Value};
use bk_core::Vault;

/// A future that may borrow from what made it.
pub type Fut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// The host around the payments.
pub trait Host: Send + Sync {
    /// The folder the workspace keeps its files in.
    fn dir(&self) -> PathBuf;

    /// The vault secrets are kept in.
    fn vault(&self) -> Arc<dyn Vault>;

    /// Something the person sees changed.
    fn changed(&self) {}

    /// Writes a line from the bot in the chat an order was placed from, but only when that chat is
    /// still the person's own private chat with the bot and `owner` (`digest([chat id, bot id,
    /// active fork])`) still names it. True when the line was written.
    fn tell_owner_chat(&self, _chat_id: &str, _bot_id: &str, _owner: &str, _text: &str) -> bool {
        false
    }

    /// The ids of what the vault keeps for `owner`. The vault gives no list of its own.
    fn vault_ids(&self, _owner: &str) -> Vec<String> {
        Vec::new()
    }

    /// One step of a Shop checkout on a page the person's browser shows: `get_checkout` or
    /// `complete_checkout` (with `expected`, the checkout as it was read).
    fn shop_checkout<'a>(
        &'a self,
        _tab_id: &'a Value,
        _origin: &'a str,
        _operation: &'a str,
        _expected: Option<&'a Value>,
        _deadline: Option<Duration>,
    ) -> Fut<'a, Result<Value>> {
        Box::pin(async { Err(Error::new("The browser isn't available.")) })
    }
}
