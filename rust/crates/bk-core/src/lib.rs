//! The workspace every feature is built on.
//!
//! A feature is a crate of its own. When the host starts it is made once, put among the
//! [`Services`], and writes in the [`Registry`] which calls it answers, which tools it gives a bot
//! and what it shows. It reads and changes the [`State`](bk_state::State) through the
//! [`Workspace`], listens to [`Events`], and finds other features by their type.
//!
//! The state is held only for moments, and never across an `await`: functions that work on it take
//! `&State` or `&mut State`, and whoever calls them from outside asks the workspace for it once.

pub mod ai_sharing;
pub mod approval_mode;
mod aside;
mod asks;
pub mod assets;
mod caller;
pub mod channel;
pub mod chat_model;
mod events;
mod features;
pub mod heads;
mod host;
mod instruction;
mod notices;
pub mod objective;
pub mod operations;
pub mod people;
mod registry;
pub mod rules;
mod services;
mod tools;
mod turns;
pub use instruction::{Instruction, Instructions};
pub mod work;
mod workspace;

pub use aside::aside;
pub use asks::{Asking, Asks, DETACHED_NOTE, Item, Responder, Stage};
pub use caller::{Args, Call, Caller, Device, OWNER};
pub use channel::GuestLink;
pub use events::{Event, Events, Listening};
pub use features::*;
pub use host::{Headless, Host, unavailable, x_display};
pub use notices::{Following, Marks, Notices};
pub use people::{Access, OUTSIDE_MESSAGE, People, Said, Sender};
pub use registry::{BoxFuture, Prompting, Registry, Sending, Shown};
pub use services::Services;
pub use tools::{Answer, Defer, Prepared, Tool, ToolSource, Use};
pub use turns::{Active, BACKGROUND_JOBS, Begin, QUEUES, Restore, Steer, Turn, TurnHeld, TurnState, queued};
pub use workspace::{AroundCalls, Opening, Workspace};

/// This computer's system by the name the apps know ("darwin", "linux", "win32").
pub fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

/// Read at the beginning and end of a turn. The home host owns consent and
/// can withdraw it while the model is busy. Nothing here sends diagnostics.
pub struct OutcomeDiagnostics(pub Box<dyn Fn() -> bool + Send + Sync>);
