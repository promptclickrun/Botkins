//! One heartbeat for everything that watches the runtime.
//!
//! JavaScript has one event loop, and its watchers measure how late a timer fires. Here the same
//! question is whether a sleeping task gets its turn on time: when every worker of the
//! tokio runtime is busy (or blocked), it doesn't. A single task beats for the perf monitor, the
//! stall watch and the hang report together, and only while one of them listens.

use std::{
    sync::Arc,
    time::{Duration, Instant, SystemTime},
};

use parking_lot::Mutex;
use tokio::{sync::watch, task::JoinHandle};

/// How often the heartbeat is due.
pub const PERIOD: Duration = Duration::from_millis(100);
// Still watch for a hung runtime while idle, without taking a workspace
// snapshot ten times a second when no turn is running or waiting.
const IDLE_PERIOD: Duration = Duration::from_secs(1);

/// One beat.
#[derive(Clone, Copy, Debug)]
pub struct Tick {
    /// How much later than due it came on the runtime's own clock.
    pub late: Duration,
    /// How much of the wall clock went by without the runtime's clock: the computer slept.
    pub slept: Duration,
}

type Listener = Arc<dyn Fn(Tick) + Send + Sync>;

#[derive(Default)]
struct Inner {
    listeners: Vec<(u64, Listener)>,
    task: Option<JoinHandle<()>>,
    activity: Option<watch::Receiver<bool>>,
    last: u64,
}

/// Shared by whoever listens.
#[derive(Clone, Default)]
pub struct Beat(Arc<Mutex<Inner>>);

/// Listens until it is dropped. The heartbeat stops with the last one.
pub struct Listening {
    beat: Beat,
    id: u64,
}

impl Drop for Listening {
    fn drop(&mut self) {
        let mut inner = self.beat.0.lock();
        inner.listeners.retain(|(id, _)| *id != self.id);
        if inner.listeners.is_empty()
            && let Some(task) = inner.task.take()
        {
            task.abort();
        }
    }
}

impl Beat {
    pub fn new() -> Self {
        Self::default()
    }

    pub(crate) fn for_work(activity: watch::Receiver<bool>) -> Self {
        Self(Arc::new(Mutex::new(Inner { activity: Some(activity), ..Inner::default() })))
    }

    /// Calls `listener` on each beat. The first listener starts the heartbeat. Must be called
    /// where there is a runtime.
    pub fn listen(&self, listener: impl Fn(Tick) + Send + Sync + 'static) -> Listening {
        let mut inner = self.0.lock();
        inner.last += 1;
        let id = inner.last;
        inner.listeners.push((id, Arc::new(listener)));
        if inner.task.is_none() {
            let shared = self.0.clone();
            let mut activity = inner.activity.clone();
            inner.task = Some(tokio::spawn(async move {
                loop {
                    let (started, wall) = (Instant::now(), SystemTime::now());
                    let idle = activity.as_mut().filter(|watch| !*watch.borrow());
                    let period = if let Some(watch) = idle {
                        // Cancel the idle deadline on admission. Measure the first
                        // busy beat from admission, never from the start of idle.
                        tokio::select! {
                            _ = tokio::time::sleep(IDLE_PERIOD) => IDLE_PERIOD,
                            result = watch.wait_for(|busy| *busy) => {
                                if result.is_err() {
                                    break;
                                }
                                continue;
                            }
                        }
                    } else {
                        tokio::time::sleep(PERIOD).await;
                        PERIOD
                    };
                    let took = started.elapsed();
                    let wall_took = wall.elapsed().unwrap_or(took);
                    let tick = Tick { late: took.saturating_sub(period), slept: wall_took.saturating_sub(took) };
                    let listeners: Vec<Listener> = shared.lock().listeners.iter().map(|(_, listener)| listener.clone()).collect();
                    for listener in listeners {
                        listener(tick);
                    }
                }
            }));
        }
        Listening { beat: self.clone(), id }
    }

    /// Whether the heartbeat is running now.
    pub fn is_beating(&self) -> bool {
        self.0.lock().task.as_ref().is_some_and(|task| !task.is_finished())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::time::advance;

    async fn elapse(ms: u64) {
        advance(Duration::from_millis(ms)).await;
        tokio::task::yield_now().await;
    }

    #[tokio::test(start_paused = true)]
    async fn a_turn_shortens_the_idle_wait_and_every_listener_shares_the_same_beat() {
        let (activity, changes) = watch::channel(false);
        let beat = Beat::for_work(changes);
        let ticks = Arc::new(AtomicUsize::default());
        let count = || ticks.load(Ordering::Relaxed);
        let listen = || {
            let ticks = ticks.clone();
            beat.listen(move |_| {
                ticks.fetch_add(1, Ordering::Relaxed);
            })
        };
        let first = listen();
        let second = listen();
        tokio::task::yield_now().await;
        elapse(900).await;
        assert_eq!(count(), 0);
        elapse(100).await;
        assert_eq!(count(), 2);
        elapse(200).await;
        activity.send(true).unwrap();
        tokio::task::yield_now().await;
        elapse(100).await;
        assert_eq!(count(), 4);
        drop(first);
        elapse(100).await;
        assert_eq!(count(), 5);
        activity.send(false).unwrap();
        elapse(100).await;
        assert_eq!(count(), 6);
        elapse(900).await;
        assert_eq!(count(), 6);
        drop(second);
        assert!(!beat.is_beating());
        activity.send(true).unwrap();
        elapse(1000).await;
        assert_eq!(count(), 6);
    }
}
