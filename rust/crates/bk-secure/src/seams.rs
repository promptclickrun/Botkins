//! What the secure inputs need from areas that other crates own, each as a small trait whose default
//! refuses (`desktop/desktop/secure-input.mjs`: `ws.mac`, `ws.computerUse`, `ws.agentPayments`,
//! `evaluateToolScopeDecision` and `checkoutHelp` of `browser/checkout-help.mjs`).
//!
//! A host that does not have the area gives none of them, and the tools that need it say so in the
//! JavaScript's words.

use std::sync::Arc;

use bk_base::{Map, Result, Value, refuse};
use bk_core::{BoxFuture, Turn, Workspace};

/// Mac mail and iMessage, as far as a one-time code is read from them.
pub trait Mac: Send + Sync {
    fn available(&self) -> bool {
        false
    }

    /// The access level of `"imessage"` or `"mail"` (`"off"` when it is off).
    fn level(&self, _which: &str) -> String {
        "off".to_owned()
    }

    fn imessage_search(&self, _query: &str, _limit: u32) -> BoxFuture<Result<Value>> {
        Box::pin(async { Ok(Value::Null) })
    }

    fn mail_search(&self, _subject: &str, _since_iso: &str, _limit: u32) -> BoxFuture<Result<Value>> {
        Box::pin(async { Ok(Value::Null) })
    }

    fn mail_read(&self, _input: Value) -> BoxFuture<Result<Value>> {
        Box::pin(async { Ok(Value::Null) })
    }

    /// The person's recent iMessage conversations (`{ chats: [...] }`), to tell whom a send by chat number is for.
    fn chats(&self, _limit: u32) -> BoxFuture<Result<Value>> {
        Box::pin(async { Ok(Value::Null) })
    }
}

/// Native computer use, as far as a secure field is filled through it.
pub trait Computer: Send + Sync {
    /// The target the bot last saw, still there now (`{ pid, element_token, window_id?, app?, window_title? }`). Asked right before
    /// the person is.
    fn resolve_secure_target(&self, _target: Option<&Map>) -> BoxFuture<Result<Map>> {
        Box::pin(async { refuse!("Native secure fill is unavailable on this computer.") })
    }

    fn enabled(&self) -> bool {
        true
    }
}

/// A checkout that a payment handle was made for.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Checkout {
    pub browser_device_id: Option<String>,
    pub tab_id: Option<Value>,
    pub origin: Option<String>,
}

/// What a payment handle must still be, when it is checked.
#[derive(Clone, Debug, Default)]
pub struct CheckoutNeeds {
    pub chat_id: String,
    pub bot_id: String,
    pub origin: String,
    pub browser_device_id: Option<String>,
    pub tab_id: Option<Value>,
}

/// The payment crate's part: whether a handle is still the live checkout of this chat.
pub trait Payments: Send + Sync {
    fn verify_checkout_handle(&self, _handle: &str, _needs: &CheckoutNeeds) -> Result<Checkout> {
        refuse!("Payment handle verification is unavailable on this host.")
    }

    /// What to tell a person about a checkout that cannot be filled, by the code the browser gave.
    fn checkout_help(&self, _code: Option<&str>) -> String {
        "Open the merchant’s final order summary so Botkins can verify checkout.".to_owned()
    }
}

/// What a tool is, for the tool policy.
#[derive(Clone, Debug)]
pub struct ScopeTool {
    pub name: String,
    pub family: &'static str,
    pub read_only: bool,
    /// The connector it reads from, when it is one.
    pub connector: Option<String>,
}

/// The tool policy's part: whether a read-only tool may be used by this turn.
pub trait ToolScope: Send + Sync {
    fn allowed(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _tool: &ScopeTool) -> bool {
        false
    }
}

/// Messages a host reads from its own connectors instead of the Mac's (`otpSources`): each is
/// `{ source, sender, text, receivedAt, … }`.
pub trait OtpSources: Send + Sync {
    fn read(&self, request: Value) -> BoxFuture<Vec<Value>>;
}

/// A host without a payment crate: no handle is ever live, and checkout gets the general advice.
pub struct NoPayments;

impl Payments for NoPayments {}

impl NoPayments {
    /// The general advice for a checkout, by the code the browser gave.
    pub fn checkout_help_for(&self, code: &str) -> String {
        self.checkout_help(Some(code))
    }
}

/// The tool servers' accounts, as far as the vault's list and a credential's removal touch them
/// (`desktop/desktop/integrations.mjs`: `credentials`, `resetVault`, `removeCredential`).
pub trait Accounts: Send + Sync {
    /// Where the person's browser hands a sign-in back (shown with the vault).
    fn redirect_url(&self) -> Option<String> {
        None
    }

    /// The server a vault entry belongs to (`owner` is `mcp:<id>`): its id and name.
    fn server_of(&self, _owner: &str) -> Option<(String, String)> {
        None
    }

    /// Signs a server out (the removal of its sign-in).
    fn sign_out(&self, _server: &str) -> BoxFuture<Result<Value>> {
        Box::pin(async { refuse!("Signing out of tool servers is unavailable on this host.") })
    }

    /// A credential was removed from the vault: a server that held its reference forgets it.
    fn removed(&self, _owner: &str, _reference: &str) {}

    /// The vault changed: what shows it is told, and open sessions reconnect.
    fn changed(&self) {}
}

/// A host without tool servers.
pub struct NoAccounts;

impl Accounts for NoAccounts {}
