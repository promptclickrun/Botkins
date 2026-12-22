//! Claude artifacts for every harness (`desktop/desktop/claude-artifacts.mjs`).
//!
//! A bot, whatever harness it runs on, publishes, updates, lists and reads private Claude artifacts on claude.ai through the person's
//! own Claude Code and its claude.ai sign-in. Nothing here reads a credential: the program is started the way `bk-claude` starts it
//! and does its own signing in.
//!
//! What is held to:
//! - The program gets the fixed prompt and arguments of [`prompt`]. A bot's words enter it only as a quoted, single-line title or
//!   icon, and the page itself only as the content of the staged file.
//! - Every write is authorised before the upload by [`permission`]: one write, of the staged file, to the requested place, and the
//!   place is private. A request beyond that is refused.
//! - What goes out is searched for secrets first ([`secrets`]); one that is found stops the call before anything starts.
//! - What it became is told as it was verified, never as it was hoped.

pub mod account;
pub mod feature;
pub mod parse;
pub mod permission;
pub mod prompt;
pub mod runner;
pub mod secrets;
pub mod text;

pub use account::{Account, Availability, CliAccount};
pub use feature::{ClaudeArtifacts, Links, NoLinks, Options, Recorded, install};
pub use runner::{Process, RunOutput, RunRequest, Runner};
