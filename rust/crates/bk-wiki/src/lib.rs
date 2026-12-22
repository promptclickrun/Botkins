//! What the workspace can look up: the wiki, past chats, chat titles, the records a message can
//! name, Botkins' own help, and the files people paste, upload and open.
//!
//! [`install`] puts it all in the host.

pub mod calls;
mod collate;
pub mod document;
pub mod exports;
pub mod files;
mod here;
pub mod howto;
pub mod mentions;
pub mod pasted;
pub mod paths;
mod posix;
mod rx;
mod scene;
pub mod search;
pub mod shown;
pub mod titles;
pub mod uploads;
pub mod usage_tool;
pub mod wiki;

pub use calls::{Feature, install};
pub use document::WikiDocument;
