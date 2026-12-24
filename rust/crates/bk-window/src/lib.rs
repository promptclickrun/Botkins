//! What the app's window is shown, and where its calls go. It follows the window's half of
//! `desktop/desktop/main.mjs` (`appSnapshot`, the `handlers` table, `ipcMain.handle`), together
//! with `window-push.mjs`, `remote-window.mjs`, `admin-view.mjs` and `chat-sections-ipc.mjs`.
//!
//! The Electron shell only draws pages. This crate holds what the page shows: this computer's
//! workspace, another computer in use, or all of them in one view. It sends the shell only what
//! changed ([`bk_proto::shell::Patch`]), and it routes each call of a page to the computer it was
//! meant for, or to none.

pub mod around;
mod build;
pub mod call;
pub mod fleet;
mod handlers;
pub mod held;
mod here;
mod history;
mod merged;
pub mod push;
pub mod seams;
pub mod ser;
mod unify;
mod windows;

pub use around::{Around, Bare, Pages, Parts, Sections};
pub use fleet::{FleetSetup, Signal, open};
pub use windows::{Sink, Windows, install};
