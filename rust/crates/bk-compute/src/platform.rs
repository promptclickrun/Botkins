//! What differs between systems in running a command under supervision (`compute/supervise.mjs`,
//! `guard.mjs`): the private channel between the supervisor and the guard, and what the command and
//! everything it starts is ended by.
//!
//! On macOS and Linux the channel is a socket the guard has as its file 3, and the guard leads a
//! process group. On Windows the channel is a named pipe that only the person can open, and the guard
//! is the first process of a job object, which ends its processes when the guard ends in any way.

use tokio::{
    io::{AsyncRead, AsyncWrite},
    process::Child,
};

#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub(crate) use unix::{Group, Terminate, ask_to_end, channel, ended, start_guard};

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub(crate) use windows::{Group, Terminate, ask_to_end, channel, ended, start_guard};

/// What one side of the channel reads.
pub(crate) type Reader = Box<dyn AsyncRead + Send + Unpin>;
/// What one side of the channel writes.
pub(crate) type Writer = Box<dyn AsyncWrite + Send + Unpin>;

/// The guard that was started, and the supervisor's side of its channel.
pub(crate) struct Started {
    pub child: Child,
    pub reader: Reader,
    pub writer: Writer,
}
