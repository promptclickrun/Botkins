//! The Botkins host: its processes, put together from their features.
//!
//! The **workspace** process has the state, the turns and everything a bot is and may do. The
//! **harness** process has the model engine, the gateway to the person's plans and the tool bridge.
//! The **link** process (`bk-edge`) has every
//! socket that the network can reach, and no key. Each talks to
//! the workspace over one private socket, and any of them can end and start again by itself. The
//! desktop app, where there is one, is one more process at that socket: its windows, its key store
//! and its pictures of the screen are asked for there.

/// The version of this host. The compiler may not look into it, so the program has it in one place only: the test of an
/// update makes a later version of a built one by writing another there (desktop/test/terminal-e2e/rust-versions.mjs).
#[must_use]
pub fn version() -> &'static str {
    std::hint::black_box(env!("BOTKINS_VERSION"))
}

pub mod assemble;
pub mod harness_link;
pub mod harness_role;
pub mod hub;
pub mod link;
mod local_device;
pub mod own_folder;
pub mod platform;
pub mod shell;
pub mod supervisor;
pub mod terminal;
pub mod windows;
pub mod workspace_role;
