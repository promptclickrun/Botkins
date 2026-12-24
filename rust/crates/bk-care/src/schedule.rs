//! Background update checks for an installed host (`scheduleUpdateChecks` of updates.mjs): shortly
//! after startup, every 15 minutes, shortly after waking from sleep (throttled), and with bounded
//! retry backoff when a check fails (for example before the network settles on boot).

use std::{sync::Arc, time::Duration};

use tokio::{sync::mpsc, time::Instant};

use crate::updates::AppUpdates;

/// How often installed hosts poll GitHub Releases for a newer stable version.
pub const UPDATE_CHECK: Duration = Duration::from_secs(15 * 60);
const INITIAL: Duration = Duration::from_secs(12);
const RETRY: [Duration; 2] = [Duration::from_secs(60), Duration::from_secs(3 * 60)];
const RESUME_DELAY: Duration = Duration::from_secs(5);
const RESUME_MIN_GAP: Duration = Duration::from_secs(2 * 60);

/// The computer waking from sleep.
pub trait Power: Send + Sync {
    fn on_resume(&self, listener: Box<dyn Fn() + Send + Sync>);
}

#[derive(Clone, Debug)]
pub struct Schedule {
    pub initial: Duration,
    pub interval: Duration,
    pub retry: Vec<Duration>,
    pub resume_delay: Duration,
    pub resume_min_gap: Duration,
}

impl Default for Schedule {
    fn default() -> Self {
        Self { initial: INITIAL, interval: UPDATE_CHECK, retry: RETRY.to_vec(), resume_delay: RESUME_DELAY, resume_min_gap: RESUME_MIN_GAP }
    }
}

enum Message {
    Resumed,
    Done(bool),
}

/// Stops the checks when dropped, or by `stop()`.
pub struct Checks {
    task: tokio::task::JoinHandle<()>,
}

impl Checks {
    pub fn stop(self) {
        self.task.abort();
    }
}

impl Drop for Checks {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn at(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}

/// Starts the checks. Only this one task runs, and it sleeps until the soonest of its times.
pub fn schedule_update_checks(updates: &Arc<AppUpdates>, power: Option<&dyn Power>, schedule: Schedule) -> Checks {
    let (send, mut receive) = mpsc::unbounded_channel();
    if let Some(power) = power {
        let send = send.clone();
        power.on_resume(Box::new(move || {
            let _ = send.send(Message::Resumed);
        }));
    }
    let updates = updates.clone();
    let task = tokio::spawn(async move {
        let mut initial = Some(Instant::now() + schedule.initial);
        let mut periodic = Instant::now() + schedule.interval;
        let (mut retry_at, mut resume_at): (Option<Instant>, Option<Instant>) = (None, None);
        let (mut retries, mut last_success): (usize, Option<Instant>) = (0, None);
        let recent = |last: Option<Instant>| last.is_some_and(|last| last.elapsed() < schedule.resume_min_gap);
        loop {
            let run = tokio::select! {
                () = at(initial) => { initial = None; true }
                () = tokio::time::sleep_until(periodic) => { periodic = Instant::now() + schedule.interval; true }
                () = at(retry_at) => { retry_at = None; true }
                () = at(resume_at) => {
                    resume_at = None;
                    !recent(last_success)
                }
                message = receive.recv() => match message {
                    Some(Message::Resumed) => {
                        if !recent(last_success) {
                            resume_at = Some(Instant::now() + schedule.resume_delay);
                        }
                        false
                    }
                    Some(Message::Done(true)) => { retries = 0; last_success = Some(Instant::now()); false }
                    Some(Message::Done(false)) => {
                        if let Some(delay) = schedule.retry.get(retries) {
                            retries += 1;
                            retry_at = Some(Instant::now() + *delay);
                        }
                        false
                    }
                    None => return,
                }
            };
            if run {
                retry_at = None;
                let (updates, send) = (updates.clone(), send.clone());
                tokio::spawn(async move {
                    let _ = send.send(Message::Done(updates.check().await.is_ok()));
                });
            }
        }
    });
    Checks { task }
}
