//! The browser bots use: a Chromium that Botkins starts, or the app's own browser pane.

// Errors here are rare and cold (a refused call, a closed pipe): their size costs nothing, and boxing them would make every `?` clumsy.
#![allow(clippy::result_large_err)]

pub mod actions;
pub mod ax;
pub mod cdp;
pub mod chromium;
pub mod engine;
pub mod execution;
pub mod extension;
pub mod feature;
pub mod guard;
pub mod input;
pub mod keys;
pub mod pane;
pub mod policy;
mod process;
pub mod readiness;
pub mod router;
pub mod screen_tab;
pub mod scripts;
pub mod secure;
pub mod tools;
pub mod working;
