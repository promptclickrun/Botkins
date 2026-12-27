//! What a paired device is sent as the workspace changes, and how its calls are answered.
//!
//! The workspace is shown to a device as named parts, each with a version. A device says which
//! versions it holds, and is sent what differs, cut to what its person may see. While it watches a
//! chat it is sent the reply as it is written.
//!
//! Follows desktop/desktop/link/{server,parts}.mjs.

pub mod dispatch;
mod found;
pub mod inbox;
mod member;
mod news;
mod pages;
pub mod parts;
pub mod session;
pub mod side;
pub mod summaries;
pub mod sync;
pub mod text;
pub mod turns;
pub mod views;
