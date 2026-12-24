//! How a turn is watched while the engine is quiet (`providers/liveness.mjs`).
//!
//! The person can stop any turn, so a turn is never failed for being quiet. After a quiet spell the
//! engine is asked whether it still has the session; only a "gone" answer ends the turn.

use std::{
    future::Future,
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use bk_base::now_ms;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::failure::Failure;

/// How long a turn is quiet before the engine is asked whether it is still there.
pub const QUIET_CHECK: Duration = Duration::from_secs(2 * 60);
/// How long that question may take. No answer in time is no news, and the turn goes on waiting.
pub const PROBE: Duration = Duration::from_secs(30);

pub type Probe = Arc<dyn Fn() -> Pin<Box<dyn Future<Output = Result<bool, Failure>> + Send>> + Send + Sync>;

/// What a quiet check found, for a turn that nobody has stopped.
pub type OnCheck = Arc<dyn Fn(&'static str, i64) + Send + Sync>;

/// Watches one turn for silence. `touch()` is a sign of life from the engine.
pub struct Quiet {
    signs: AtomicU64,
    wake: Notify,
    stop: CancellationToken,
}

impl Quiet {
    /// Every sign of life starts the quiet spell again.
    pub fn touch(&self) {
        self.signs.fetch_add(1, Ordering::SeqCst);
        self.wake.notify_one();
    }

    pub fn stop(&self) {
        self.stop.cancel();
    }
}

impl Drop for Quiet {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

/// Starts watching. `probe` resolves true for a confirmed session, false when it could not tell,
/// and fails only for an engine that is gone: then `on_dead` is called once with the failure.
pub fn watch_quiet(
    every: Duration,
    probe_limit: Duration,
    probe: Probe,
    on_check: Option<OnCheck>,
    on_dead: impl FnOnce(Failure) + Send + 'static,
) -> Arc<Quiet> {
    let quiet = Arc::new(Quiet { signs: AtomicU64::new(0), wake: Notify::new(), stop: CancellationToken::new() });
    let watcher = quiet.clone();
    let every = every.max(Duration::from_millis(1));
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = watcher.stop.cancelled() => return,
                _ = watcher.wake.notified() => continue,
                _ = tokio::time::sleep(every) => {}
            }
            let before = watcher.signs.load(Ordering::SeqCst);
            let started = now_ms();
            let answer = tokio::select! {
                _ = watcher.stop.cancelled() => return,
                answer = tokio::time::timeout(probe_limit.max(Duration::from_millis(1)), probe()) => answer,
            };
            if watcher.stop.is_cancelled() {
                return;
            }
            let (connected, gone) = match answer {
                Ok(Ok(connected)) => (connected, None),
                Ok(Err(failure)) => (false, Some(failure)),
                Err(_) => (false, None),
            };
            let quiet_still = watcher.signs.load(Ordering::SeqCst) == before;
            // A sign of life while the question was out: the engine was there a moment ago.
            if let Some(failure) = gone
                && quiet_still
            {
                watcher.stop.cancel();
                on_dead(failure);
                return;
            }
            if quiet_still && let Some(on_check) = &on_check {
                on_check(if connected { "connected" } else { "unknown" }, started);
            }
        }
    });
    quiet
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;
    use crate::failure::PROVIDER_EXIT;

    fn probe(results: Vec<Result<bool, Failure>>) -> (Probe, Arc<Mutex<usize>>) {
        let asked = Arc::new(Mutex::new(0));
        let queue = Arc::new(Mutex::new(results));
        let counter = asked.clone();
        let probe: Probe = Arc::new(move || {
            *counter.lock().unwrap() += 1;
            let next = {
                let mut queue = queue.lock().unwrap();
                if queue.len() > 1 { queue.remove(0) } else { queue[0].clone() }
            };
            Box::pin(async move { next })
        });
        (probe, asked)
    }

    #[tokio::test(start_paused = true)]
    async fn a_live_engine_is_asked_again_and_again_and_the_turn_is_never_failed() {
        let (probe, asked) = probe(vec![Ok(true)]);
        let checks = Arc::new(Mutex::new(Vec::new()));
        let seen = checks.clone();
        let quiet = watch_quiet(Duration::from_secs(10), PROBE, probe, Some(Arc::new(move |status, _| seen.lock().unwrap().push(status))), |_| {
            panic!("the engine is not gone")
        });
        tokio::time::sleep(Duration::from_secs(35)).await;
        assert_eq!(*asked.lock().unwrap(), 3);
        assert_eq!(*checks.lock().unwrap(), ["connected", "connected", "connected"]);
        quiet.stop();
    }

    #[tokio::test(start_paused = true)]
    async fn a_gone_engine_ends_the_turn_once_and_a_sign_of_life_pushes_the_check_back() {
        let (probe, asked) = probe(vec![Err(Failure::engine_gone("The Botkins harness"))]);
        let dead = Arc::new(Mutex::new(Vec::new()));
        let ended = dead.clone();
        let quiet = watch_quiet(Duration::from_secs(10), PROBE, probe, None, move |failure| ended.lock().unwrap().push(failure));
        tokio::time::sleep(Duration::from_secs(8)).await;
        quiet.touch();
        tokio::time::sleep(Duration::from_secs(8)).await;
        assert_eq!(*asked.lock().unwrap(), 0);
        tokio::time::sleep(Duration::from_secs(5)).await;
        tokio::time::sleep(Duration::from_secs(30)).await;
        assert_eq!(dead.lock().unwrap().len(), 1);
        assert_eq!(dead.lock().unwrap()[0].code.as_deref(), Some(PROVIDER_EXIT));
        assert_eq!(*asked.lock().unwrap(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn an_unanswered_question_is_no_news() {
        let probe: Probe = Arc::new(|| Box::pin(std::future::pending()));
        let checks = Arc::new(Mutex::new(Vec::new()));
        let seen = checks.clone();
        let quiet =
            watch_quiet(Duration::from_secs(10), Duration::from_secs(5), probe, Some(Arc::new(move |status, _| seen.lock().unwrap().push(status))), |_| {
                panic!("no answer is not gone")
            });
        tokio::time::sleep(Duration::from_secs(17)).await;
        assert_eq!(*checks.lock().unwrap(), ["unknown"]);
        quiet.stop();
    }
}
