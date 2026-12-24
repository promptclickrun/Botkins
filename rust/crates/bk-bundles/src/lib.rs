//! The part of a move between computers that touches the workspace: what a bot is made of when it leaves, how a bundle is put
//! back together when it arrives, how it is read back, removed and restored. Follows `node-convert.mjs`.

mod bundles;
mod continuity;
mod export;
mod frames;
mod fsx;
mod goals;
mod hooks;
mod import;
mod inspect;
mod local;
mod notes;
pub mod profile;
mod readback;
pub mod remove;
pub mod restore;
pub mod routines;
pub mod skills;
mod source;
mod view;

pub use bundles::{Bundles, install};
pub use hooks::{Hooks, NoHooks, VaultView};
pub use local::Local;
