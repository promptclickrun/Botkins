//! One-shot timers for work that must not keep the host alive: they run on the host's runtime when
//! there is one, else on a thread of their own.

use std::time::Duration;

/// Runs `work` once after `after`.
pub(crate) fn later(after: Duration, work: impl FnOnce() + Send + 'static) {
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => {
            handle.spawn(async move {
                tokio::time::sleep(after).await;
                work();
            });
        }
        Err(_) => {
            std::thread::spawn(move || {
                std::thread::sleep(after);
                work();
            });
        }
    }
}
