//! Guest links ("channel-guests-v1"): someone without Botkins joins one channel from a browser.
//!
//! Follows desktop/desktop/guests.mjs and keeps its file (`guest-links.json`, and what guests send
//! under `guests/<link id>/`), so either host goes on from the other.
//!
//! This crate is the whole authority. The phone link (bk-gate) only carries sealed requests to
//! [`Guests::enter`] and [`Guests::call`], and each is checked here again: the link is on, it has not
//! expired, its secret was not replaced, and what is asked for is in the link's own channel. Nothing a
//! guest sends names a chat, a file or a page by the workspace's own id: they get handles made from the
//! link's id, and a handle is looked up among the channel's own things and nowhere else.
//!
//! A bot that answers a guest gets no session, no tools, no memory and no profile. It is asked once,
//! with the view that guest already has on their screen, so it has nothing to give away that they could
//! not read themselves. What needs more than an answer goes to the owner as a question.

mod door;
mod folders;
#[cfg(test)]
mod golden;
mod owner;
mod reply;
mod send;
mod store;
mod tools;
mod view;

use std::{
    path::PathBuf,
    sync::{Arc, atomic::AtomicUsize},
};

use bk_base::{Error, Result, Value};
use bk_cards::artifacts::Artifacts;
use bk_core::{BoxFuture, Registry, Workspace};
use bk_wiki::wiki::Wiki;
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

pub use reply::owner_line;
pub use store::secret_hash;

/// What a device or the app may ask for when this computer has guest links.
pub const CAPABILITY: &str = "channel-guests-v1";
/// The six calls. Only the owner's own device may make them.
pub const METHODS: [&str; 6] = ["guestLinks", "createGuestLink", "updateGuestLink", "renewGuestLink", "turnOffGuestLink", "previewGuests"];

pub(crate) const DAY: i64 = 24 * 60 * 60_000;

/// One plain request to a model.
pub struct Ask {
    /// What [`Models::choose`] answered.
    pub choice: Value,
    pub system: String,
    pub prompt: String,
    pub bot_id: String,
    pub chat_id: String,
    /// Fires when the reply is stopped.
    pub cancel: CancellationToken,
}

/// The models a bot answers a guest with. The host answers: guests need nothing else of them.
pub trait Models: Send + Sync {
    /// What a chat's, a bot's or the settings' choice of model means on this computer, or nothing.
    fn choose(&self, ws: &Arc<Workspace>, requested: Value) -> BoxFuture<Result<Option<Value>>>;
    /// The text the model writes. It gets no tools, no session and no files.
    fn ask(&self, ws: &Arc<Workspace>, ask: Ask) -> BoxFuture<Result<String>>;
}

/// What guest links need of the rest of the host.
pub struct Parts {
    pub artifacts: Arc<Artifacts>,
    pub wiki: Arc<Wiki>,
    pub models: Arc<dyn Models>,
}

/// Why a guest's request got no answer.
#[derive(Debug)]
pub enum Fail {
    /// A refusal the guest's page has words for: off, expired, archived, gone, full, name, read, slow,
    /// busy, bad, or files (what was uploaded is not here any more, so it has to be uploaded again).
    /// The words are there when the code alone doesn't say enough.
    Refused(&'static str, Option<&'static str>),
    /// Something of this computer's, which stays here.
    Broken(Error),
}

impl From<Error> for Fail {
    fn from(error: Error) -> Self {
        Self::Broken(error)
    }
}

pub(crate) type Answer<T> = std::result::Result<T, Fail>;

pub(crate) fn refused<T>(code: &'static str) -> Answer<T> {
    Err(Fail::Refused(code, None))
}

pub(crate) fn refused_saying<T>(code: &'static str, words: &'static str) -> Answer<T> {
    Err(Fail::Refused(code, Some(words)))
}

/// The guest links of one workspace.
pub struct Guests {
    pub(crate) parts: Parts,
    pub(crate) file: PathBuf,
    /// Where guests' files go.
    pub(crate) folder: PathBuf,
    /// Held for one step and never across an await.
    pub(crate) kept: Mutex<store::Kept>,
    /// Requests that wait for something new.
    pub(crate) waiting: AtomicUsize,
}

/// Reads the links, answers the six calls, gives the owner's bots their three tools and takes over
/// what a guest's message needs of a turn.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, parts: Parts) -> Arc<Guests> {
    let guests = Arc::new(Guests::open(ws, parts));
    owner::register(registry, &guests);
    registry.tools(Arc::new(tools::GuestTools(guests.clone())));
    ws.put_guests(Arc::new(reply::Port(guests.clone())));
    guests
}
