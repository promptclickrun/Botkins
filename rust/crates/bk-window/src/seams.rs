//! What the router of a window's calls asks of the rest: the other computers, and this one. Each is
//! small, so that the routing can be tried against fakes on both sides; [`crate::fleet`] and
//! [`crate::install`] hand in the real ones.

use std::sync::Arc;

use async_trait::async_trait;
use bk_base::{Result, Value};
use bk_fleet::{Pooled, host_call::Answer, remote_live::LiveBound};

/// The other computers of the person, as the window works with them
/// ([`bk_fleet::RemoteHosts`] gives all of it).
#[async_trait]
pub trait Fleet: Send + Sync {
    /// The computer in use (`{ id, name, state, member?, … }`), or none when it is this one.
    fn in_use(&self) -> Option<Value>;
    /// Whether all included computers are shown in one view.
    fn is_unified(&self) -> bool;
    /// Goes up whenever the window shows another computer or another connection.
    fn selection(&self) -> u64;
    /// The paired computers in the unified view.
    fn included_hosts(&self) -> Vec<String>;
    /// The ones of them that are connected now.
    fn online_hosts(&self) -> Vec<String>;
    /// Every paired computer, as `list()` gives them (`id`, `member?`, …).
    fn hosts(&self) -> Vec<Value>;
    /// The settings a connected computer sent, when it did.
    fn host_settings(&self, id: &str) -> Option<Value>;
    /// The settings of the computer in use as the window shows them, over this computer's own.
    fn using_settings(&self, own: &Value) -> Value;
    /// A call to the computer in use, by the window's name for it.
    async fn call(&self, name: &str, args: Vec<Value>) -> Result<Answer>;
    /// A call to one connected computer.
    async fn call_host(&self, host: &str, name: &str, args: Vec<Value>) -> Result<Answer>;
    /// The computer in use, held for what waits on the person.
    fn bind(&self) -> Result<Arc<dyn LiveBound>>;
    /// A connected computer of the unified view, held the same way.
    fn bind_host(&self, host: &str) -> Result<Arc<dyn LiveBound>>;
    /// A connected computer of the unified view, held for a voice call with one of its bots.
    fn bind_call(&self, host: &str) -> Result<Arc<dyn LiveBound>> {
        self.bind_host(host)
    }
    /// The state of the computer in use as the window shows it, with this computer's own settings over it.
    fn snapshot(&self, own: &Value) -> Value;
    /// `(host, snapshot)` of each computer of the unified view.
    fn unified_entries(&self, own: &Value) -> Vec<(Value, Value)>;
    /// Shows the same computers as they are held, nothing copied. False where that can't be had: the view is then made of
    /// [`unified_entries`](Self::unified_entries).
    fn look_at_pooled(&self, _look: &mut dyn FnMut(&[Pooled<'_>])) -> bool {
        false
    }
    /// The status rows of the computers in the unified view.
    fn unified_status(&self) -> Vec<Value>;
    /// Whether the person turned the unified view on.
    fn unified_enabled(&self) -> bool;
}

/// This computer, for a window's call that stays here.
#[async_trait]
pub trait Local: Send + Sync {
    /// Makes a call on this computer as the person at the window (`handlers[name](...asPerson(name, args))`).
    async fn call(&self, name: &str, args: Vec<Value>) -> Result<Answer>;
    /// The `spaces` the window shows now (merged ones too).
    fn spaces(&self) -> Value;
    /// This computer's settings.
    fn settings(&self) -> Value;
    /// The id this computer's link goes by.
    fn server_id(&self) -> Option<String>;
    /// The main window may talk peer to peer, or no more.
    fn peer_to_peer(&self, on: bool);
    /// Tells the main window's page something, as it is.
    fn tell(&self, channel: &str, value: Value);
}
