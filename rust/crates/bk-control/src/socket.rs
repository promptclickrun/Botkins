//! The control socket: how the `botkins` command line (and its dashboard) talks to the running host.
//! Follows `desktop/desktop/terminal/socket.mjs`.
//!
//! A Unix socket in the host's own folder, mode 0600 inside a folder of mode 0700, so only the user
//! the host runs as (and root) can connect: the kernel checks it on every connection. Whoever
//! connects is the owner. The wire is plain HTTP with JSON both ways:
//!
//! ```text
//! POST /v1/call   { "method": "status", "args": [] }
//! 200             { "ok": true, "value": … }
//! 200             { "ok": false, "error": { "message": "…", "code": "…" } }
//! GET  /v1/hello  { "app": "botkins", "api": 1, "version": …, "pid": … }
//! ```
//!
//! A call may wait; a caller that goes away ends its call's wait (the call's `cancel` token).

use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use bk_base::{Map, Result, Value};
use bk_core::BoxFuture;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub(crate) use unix::body;
#[cfg(unix)]
pub use unix::listen;

/// Raised when the calls a command line knows change in a way an older host can't answer.
pub const API: i64 = 1;
/// The most a request may carry.
pub const MAX_BODY: usize = 8 * 1024 * 1024;
/// A Unix socket's path has to fit in the kernel's address (104 bytes on macOS, 108 on Linux).
pub const MAX_SOCKET_PATH: usize = 100;

/// What answers the calls that come over the socket.
pub trait Dispatch: Send + Sync + 'static {
    /// The value of a call, or why there is none. `cancel` ends when the caller goes away.
    fn call(&self, method: String, args: Vec<Value>, cancel: CancellationToken) -> BoxFuture<Result<Value>>;
}

/// What `/v1/hello` adds to `{ app, api }`: `{ version, pid }`.
pub type Info = Arc<dyn Fn() -> Map + Send + Sync>;

/// A host that listens on the control socket.
pub struct Listening {
    path: PathBuf,
    stop: CancellationToken,
    accepting: JoinHandle<()>,
}

impl Listening {
    /// Where it listens.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Stops listening, ends every connection and removes the socket.
    pub async fn close(self) {
        self.stop.cancel();
        let _ = self.accepting.await;
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Windows has no control socket: [`crate::start`] says so to the person and never comes here.
#[cfg(not(unix))]
pub async fn listen(_path: &Path, _dispatch: Arc<dyn Dispatch>, _info: Info) -> Result<Listening> {
    Err(bk_base::Error::coded("UNSUPPORTED", "Control socket: not available on Windows, so a bot's shell has no `botkins` command here."))
}
