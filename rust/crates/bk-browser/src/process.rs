//! The browser's process and the DevTools pipe to it, as each system gives them. Follows the
//! spawn of `desktop/desktop/browser/native-engine.mjs`, where Node passes the pipe to the
//! browser as descriptors 3 and 4 on every system.

#[cfg(unix)]
mod unix;
#[cfg(unix)]
use unix::Tree;
#[cfg(unix)]
pub(crate) use unix::spawn;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows::Tree;
#[cfg(windows)]
pub(crate) use windows::spawn;

use tokio::sync::watch;

/// The browser and its helpers (renderers, network service), which end together.
pub(crate) struct ChildHandle {
    pub(crate) pid: u32,
    pub(crate) exited: watch::Receiver<bool>,
    tree: Tree,
}

impl ChildHandle {
    fn new(mut child: tokio::process::Child, tree: Tree) -> Self {
        let pid = child.id().unwrap_or(0);
        let (exited_tx, exited) = watch::channel(false);
        tokio::spawn(async move {
            let _ = child.wait().await;
            let _ = exited_tx.send(true);
        });
        Self { pid, exited, tree }
    }

    /// Asks them to end, or ends them when `hard`. Windows has only the second.
    pub(crate) fn signal(&self, hard: bool) {
        self.tree.signal(hard);
    }
}

impl Drop for ChildHandle {
    fn drop(&mut self) {
        // The host is going: no browser process may outlive it.
        if !*self.exited.borrow() {
            self.signal(true);
        }
    }
}
