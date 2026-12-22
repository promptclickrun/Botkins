//! The host's side of the `botkins` command line.
//!
//! The command line talks to a running host over an owner-only Unix socket with plain HTTP and
//! JSON (`desktop/desktop/terminal/socket.mjs`). This crate answers that socket for the Rust host.

pub mod api;
mod areas;
mod botmore;
mod bots;
mod chat;
mod chatmore;
mod chatread;
#[cfg(unix)]
mod client;
pub mod config;
pub mod control;
pub mod coverage;
mod credentials;
mod guarded;
pub mod identity;
pub mod json_error;
pub mod logs;
mod lookup;
mod models;
mod outside;
pub mod paths;
mod plugins;
mod prefs;
mod projects;
pub mod qr;
mod remote;
mod routines;
mod scripts;
mod service;
mod sharing;
mod socket;
mod spaces;
pub mod start;
mod tasks;
mod team;
pub mod terminal;
mod thin;
mod tools;
mod voice;
mod wiki;

#[cfg(unix)]
pub use client::Client;
pub use control::{Control, Options, install};
pub use socket::{API, Dispatch, Info, Listening, MAX_BODY, MAX_SOCKET_PATH, listen};
pub use tasks::Board;
pub use terminal::{
    AgentFiles, Basic, NoAgentFiles, NoScripts, NoSignIns, PhoneLink, Profile, RemoteHosts, Schedules, Scripting, SignIns, TaskBoard, Terminal, ToolOwner,
    Updates,
};
