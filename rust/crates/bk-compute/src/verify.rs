//! Syntax checks of captured text, shared while they are the same (`compute/verify.mjs`).
//!
//! Only a syntax check on text that was captured is pure: no project imports, no test discovery, no
//! preloads, no package scripts, no inherited environment, no cache on disk. Two callers who ask for
//! the same check wait for one run; each can stop waiting without stopping the other, and the run
//! ends when the last one has gone.

use std::{collections::HashMap, path::PathBuf, sync::Arc};

use bk_base::{Error, Result};
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use crate::{BoxFuture, host::aborted};

/// What is checked: the text, where its imports would resolve, and how it is read.
#[derive(Clone, Debug)]
pub struct Check {
    pub cwd: PathBuf,
    pub source: Vec<u8>,
    /// "module" or "commonjs".
    pub mode: String,
}

/// Runs one check: the exit code of the syntax check. Gives up when the token ends.
pub type Run = Arc<dyn Fn(CancellationToken, Check) -> BoxFuture<Result<i32>> + Send + Sync>;

struct Item {
    cancel: CancellationToken,
    result: watch::Receiver<Option<Result<i32>>>,
    waiting: usize,
}

/// The checks under way.
pub struct Verification {
    run: Run,
    pending: Arc<Mutex<HashMap<String, Item>>>,
}

impl Verification {
    pub fn new(run: Run) -> Self {
        Self { run, pending: Arc::default() }
    }

    /// How many checks are under way.
    pub fn pending(&self) -> usize {
        self.pending.lock().len()
    }

    /// The exit code of the syntax check of `check`, or an error. `cancel` ends this caller's wait only.
    pub async fn check(&self, check: Check, cancel: Option<&CancellationToken>) -> Result<i32> {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(aborted());
        }
        if !["module", "commonjs"].contains(&check.mode.as_str()) {
            return Err(Error::new("Specify the input format."));
        }
        let cwd = std::path::absolute(&check.cwd).unwrap_or_else(|_| check.cwd.clone());
        let real = bk_base::os::realpath(&cwd).map_err(|error| Error::system(error.to_string()))?;
        let mut digest = Sha256::new();
        digest.update(bk_base::js::stringify(&bk_base::json!([
            "syntax",
            check.mode,
            cwd.to_string_lossy(),
            real.to_string_lossy(),
            std::env::consts::OS,
            std::env::consts::ARCH
        ])));
        digest.update(&check.source);
        let id = digest.finalize().iter().map(|byte| format!("{byte:02x}")).collect::<String>();
        let mut result = {
            let mut pending = self.pending.lock();
            let item = pending.entry(id.clone()).or_insert_with(|| {
                let cancel = CancellationToken::new();
                let (tell, result) = watch::channel(None);
                let running = (self.run)(cancel.clone(), Check { cwd: cwd.clone(), ..check.clone() });
                let forget = (self.pending.clone(), id.clone());
                tokio::spawn(async move {
                    let done = running.await;
                    let _ = tell.send(Some(done));
                    // A result that nobody waits for is dropped too.
                    forget.0.lock().remove(&forget.1);
                });
                Item { cancel, result, waiting: 0 }
            });
            item.waiting += 1;
            item.result.clone()
        };
        let waited = async {
            loop {
                if let Some(done) = result.borrow_and_update().clone() {
                    return done;
                }
                if result.changed().await.is_err() {
                    return Err(Error::new("Syntax check could not finish."));
                }
            }
        };
        let answer = match cancel {
            Some(cancel) => tokio::select! { done = waited => done, () = cancel.cancelled() => Err(aborted()) },
            None => waited.await,
        };
        let mut pending = self.pending.lock();
        if let Some(item) = pending.get_mut(&id) {
            item.waiting -= 1;
            if item.waiting == 0 {
                item.cancel.cancel();
                pending.remove(&id);
            }
        }
        answer
    }
}

/// The program that checks syntax, found on the person's `PATH`.
pub fn node_program(path: &str, dir: &std::path::Path) -> Option<PathBuf> {
    crate::launch::resolve_tool(path, if cfg!(windows) { "node.exe" } else { "node" }, &dir.join("compute").join("bin"))
}
