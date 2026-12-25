//! What the workspace holds, and how it is kept.
//!
//! [`Store`] opens the app's database and hands out the [`State`]: read it with [`Store::read`],
//! change it with [`Store::write`]. When a change is done, what differs from the database is worked
//! out at once and written by a thread of its own, so a turn never waits for the disk.

mod doc;
mod list;
mod model;
pub mod older;
mod rows;
mod schema;
mod state;
mod store;
mod waiting;
mod writer;

pub use doc::{Doc, Field};
pub use list::{Each, Keys, List};
pub use model::{Bot, Chat, Message, Run, Step};
pub use rows::{Iter, Rows, Source};
pub use state::{Changes, Docs, State};
pub use store::{Inner, Options, Reading, Scrub, Store, Writing, end_on_a_half_change};
