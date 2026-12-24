//! Runs the Botkins roles as separate operating-system processes and keeps them alive.
//!
//! Each child is a tree of its own ([`crate::platform::Tree`]), so stopping it stops everything it
//! started (an engine, a shell). A child that dies is started again after a pause that grows from half a second to
//! half a minute and resets once it has stayed up for a minute. A workspace that exits cleanly
//! (status 0) means "stop the host": the others are stopped too. Any other role that exits with
//! status 0 was told the host is stopping, so it is not started again. A child that stays and no
//! longer answers is ended, and started again like one that died ([`Watch`]).

use std::{
    path::PathBuf,
    process::Stdio,
    sync::Arc,
    time::{Duration, Instant},
};

use bk_ipc::BoxFuture;
use tokio::{
    process::{Child, ChildStdin, Command},
    sync::watch,
    task::JoinSet,
};
use tokio_util::sync::CancellationToken;

use crate::platform::Tree;
pub use crate::platform::until_orphaned;

/// The workspace's exit status when it could not start: the host ends instead of trying again.
pub const CANNOT_START: i32 = 78;

#[derive(Clone, Debug)]
pub struct ChildSpec {
    /// A name for logs (`workspace`, `link`, `harness`).
    pub name: String,
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    /// When this child exits with status 0, the whole host stops.
    pub stops_host: bool,
    pub watch: Option<Watch>,
}

/// How it is noticed that a child runs and no longer answers. It is only looked at when somebody who waits for it asks.
#[derive(Clone)]
pub struct Watch {
    /// Sent to when somebody has waited for long.
    pub asked: watch::Sender<()>,
    /// Asks the child something it always answers. False when there was no answer in time.
    pub answers: Arc<dyn Fn() -> BoxFuture<bool> + Send + Sync>,
}

impl std::fmt::Debug for Watch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Watch")
    }
}

impl Watch {
    /// Returns when the child that has just started no longer answers.
    async fn stuck(&self, between: Duration) {
        // What was asked about the one before it doesn't count.
        let mut asked = self.asked.subscribe();
        while asked.changed().await.is_ok() {
            if !(self.answers)().await {
                return;
            }
            // Each call that waits asks for itself. One look is for all of them.
            tokio::time::sleep(between).await;
        }
        std::future::pending().await
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Timing {
    pub first_backoff: Duration,
    pub max_backoff: Duration,
    /// A child that stays up this long starts over with the first backoff.
    pub healthy_after: Duration,
    /// How long a stopped child gets to exit before it is killed.
    pub grace: Duration,
    /// How long after a look at a child the next one may be.
    pub between_looks: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            first_backoff: Duration::from_millis(500),
            max_backoff: Duration::from_secs(30),
            healthy_after: Duration::from_secs(60),
            grace: Duration::from_secs(5),
            between_looks: Duration::from_secs(60),
        }
    }
}

pub struct Supervisor {
    specs: Vec<ChildSpec>,
    timing: Timing,
    stop: CancellationToken,
}

impl Supervisor {
    pub fn new(specs: Vec<ChildSpec>, timing: Timing) -> Self {
        Self { specs, timing, stop: CancellationToken::new() }
    }

    /// Asks everything to stop; `run` returns once the children are gone.
    pub fn stopper(&self) -> CancellationToken {
        self.stop.clone()
    }

    /// Starts the children in order (the first is given a head start) and returns when the host stops.
    /// True when it stopped because the workspace could not start.
    pub async fn run(self, head_start: Duration) -> bool {
        let mut tasks = JoinSet::new();
        for (index, spec) in self.specs.iter().cloned().enumerate() {
            let stop = self.stop.clone();
            let timing = self.timing;
            tasks.spawn(async move {
                if index > 0 && !head_start.is_zero() {
                    tokio::select! {
                        _ = tokio::time::sleep(head_start) => {}
                        _ = stop.cancelled() => return false,
                    }
                }
                keep_alive(spec, timing, stop).await
            });
        }
        let mut failed = false;
        while let Some(ended) = tasks.join_next().await {
            failed |= ended.unwrap_or(false);
        }
        failed
    }
}

async fn keep_alive(spec: ChildSpec, timing: Timing, stop: CancellationToken) -> bool {
    let mut backoff = timing.first_backoff;
    loop {
        if stop.is_cancelled() {
            return false;
        }
        let started = Instant::now();
        let mut command = Command::new(&spec.program);
        command.args(&spec.args).envs(bk_base::os::FRUGAL.iter().copied()).envs(spec.env.iter().cloned()).stdin(Stdio::piped()).kill_on_drop(true);
        let (mut child, mut tree) = match Tree::new(&mut command).and_then(|tree| Ok((command.spawn()?, tree))) {
            Ok(started) => started,
            Err(error) => {
                tracing::error!(role = %spec.name, %error, "could not start");
                if !pause(backoff, &stop).await {
                    return false;
                }
                backoff = (backoff * 2).min(timing.max_backoff);
                continue;
            }
        };
        tree.hold(&child);
        let pid = child.id();
        // Nothing is ever written to it. It ends with this process, however this process ends, and
        // so a child learns that nobody looks after it any more ([`until_orphaned`]).
        let mut lifeline = child.stdin.take();
        tracing::info!(role = %spec.name, pid, "started");
        let stuck = async {
            match &spec.watch {
                Some(watch) => watch.stuck(timing.between_looks).await,
                None => std::future::pending().await,
            }
        };
        let status = tokio::select! {
            status = child.wait() => status,
            () = stuck => {
                tracing::error!(role = %spec.name, pid, "runs and no longer answers; ending it");
                tree.abort();
                // The system may be writing down where it stood.
                match tokio::time::timeout(timing.grace, child.wait()).await {
                    Ok(status) => status,
                    Err(_) => {
                        tree.end();
                        child.wait().await
                    }
                }
            }
            _ = stop.cancelled() => {
                terminate(&mut child, &tree, &mut lifeline, timing.grace).await;
                tracing::info!(role = %spec.name, "stopped");
                return false;
            }
        };
        match status {
            Ok(status) if status.success() && spec.stops_host => {
                tracing::info!(role = %spec.name, "exited cleanly; stopping the host");
                stop.cancel();
                return false;
            }
            // It has said why it can't start: starting it again would only have it say it again.
            Ok(status) if spec.stops_host && status.code() == Some(CANNOT_START) => {
                stop.cancel();
                return true;
            }
            // A role ends with status 0 only when it was told the host is stopping (or was asked to
            // stop): starting it again would only have it wait for a workspace that is going away.
            Ok(status) if status.success() => {
                tracing::info!(role = %spec.name, "exited cleanly; not starting it again");
                return false;
            }
            Ok(status) => tracing::warn!(role = %spec.name, %status, "exited; restarting"),
            Err(error) => tracing::warn!(role = %spec.name, %error, "lost track of the process; restarting"),
        }
        // Whatever it left behind goes with it.
        tree.end();
        if started.elapsed() >= timing.healthy_after {
            backoff = timing.first_backoff;
        }
        if !pause(backoff, &stop).await {
            return false;
        }
        backoff = (backoff * 2).min(timing.max_backoff);
    }
}

/// Waits `delay`, or less if the host is stopping. False means stop.
async fn pause(delay: Duration, stop: &CancellationToken) -> bool {
    tokio::select! {
        _ = tokio::time::sleep(delay) => true,
        _ = stop.cancelled() => false,
    }
}

async fn terminate(child: &mut Child, tree: &Tree, lifeline: &mut Option<ChildStdin>, grace: Duration) {
    let pid = child.id();
    tree.ask(lifeline);
    if tokio::time::timeout(grace, child.wait()).await.is_err() {
        tracing::warn!(?pid, "did not stop in time; killing it");
        tree.end();
        let _ = child.wait().await;
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    use super::*;

    fn quick() -> Timing {
        Timing {
            first_backoff: Duration::from_millis(20),
            max_backoff: Duration::from_millis(80),
            healthy_after: Duration::from_secs(60),
            grace: Duration::from_millis(500),
            between_looks: Duration::from_millis(100),
        }
    }

    fn sh(name: &str, script: &str, stops_host: bool) -> ChildSpec {
        ChildSpec { name: name.into(), program: "/bin/sh".into(), args: vec!["-c".into(), script.into()], env: vec![], stops_host, watch: None }
    }

    #[tokio::test]
    async fn a_crashing_child_is_restarted_and_a_clean_workspace_exit_stops_the_host() {
        let dir = std::env::temp_dir().join(format!("bk-sup-{}", bk_rt::uuid()));
        std::fs::create_dir_all(&dir).unwrap();
        let counter = dir.join("count");
        // The crasher appends a line each start and fails; the workspace waits for three starts, then exits cleanly.
        let crasher = sh("crasher", &format!("echo x >> {} ; exit 3", counter.display()), false);
        let boss = sh("workspace", &format!("while [ $(wc -l < {0} 2>/dev/null || echo 0) -lt 3 ]; do sleep 0.02; done; exit 0", counter.display()), true);
        let supervisor = Supervisor::new(vec![boss, crasher], quick());
        tokio::time::timeout(Duration::from_secs(10), supervisor.run(Duration::ZERO)).await.expect("the host stopped by itself");
        assert!(std::fs::read_to_string(&counter).unwrap().lines().count() >= 3);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_child_that_ends_cleanly_is_not_started_again() {
        let dir = std::env::temp_dir().join(format!("bk-sup-{}", bk_rt::uuid()));
        std::fs::create_dir_all(&dir).unwrap();
        let log = dir.join("starts");
        let quiet = sh("quiet", &format!("echo x >> {} ; exit 0", log.display()), false);
        let supervisor = Supervisor::new(vec![quiet], quick());
        // With nothing left to supervise, `run` returns on its own.
        tokio::time::timeout(Duration::from_secs(5), supervisor.run(Duration::ZERO)).await.expect("the supervisor had nothing left to keep alive");
        assert_eq!(std::fs::read_to_string(&log).unwrap().lines().count(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_child_is_looked_at_when_it_is_asked_for_and_replaced_when_it_does_not_answer() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("starts");
        let starts = || std::fs::read_to_string(&log).unwrap_or_default().lines().count();
        let (looks, well) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(1)));
        let answers: Arc<dyn Fn() -> BoxFuture<bool> + Send + Sync> = {
            let (looks, well) = (looks.clone(), well.clone());
            Arc::new(move || {
                looks.fetch_add(1, Ordering::SeqCst);
                let well = well.load(Ordering::SeqCst) == 1;
                Box::pin(async move { well })
            })
        };
        let asked = watch::Sender::new(());
        let mut child = sh("workspace", &format!("echo x >> {} ; exec sleep 300", log.display()), true);
        child.watch = Some(Watch { asked: asked.clone(), answers });
        // Asked before it runs: that was about another one.
        asked.send_replace(());
        let supervisor = Supervisor::new(vec![child], quick());
        let stopper = supervisor.stopper();
        let running = tokio::spawn(supervisor.run(Duration::ZERO));
        let until = async |what: &str, fits: &dyn Fn() -> bool| {
            let begun = Instant::now();
            while !fits() {
                assert!(begun.elapsed() < Duration::from_secs(10), "{what}: not in time");
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        until("it runs", &|| starts() == 1).await;
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(looks.load(Ordering::SeqCst), 0, "nobody asked");
        // Many that wait are one look now, and one for those who came since.
        asked.send_replace(());
        until("the first look", &|| looks.load(Ordering::SeqCst) == 1).await;
        // All at once: on a slow computer a pause between them would be long enough for another look.
        for _ in 0..20 {
            asked.send_replace(());
        }
        until("the second look", &|| looks.load(Ordering::SeqCst) == 2).await;
        tokio::time::sleep(Duration::from_millis(250)).await;
        assert_eq!((looks.load(Ordering::SeqCst), starts()), (2, 1), "it answers, so it stays");
        well.store(0, Ordering::SeqCst);
        asked.send_replace(());
        until("it is started again", &|| starts() == 2).await;
        stopper.cancel();
        tokio::time::timeout(Duration::from_secs(5), running).await.expect("stopped").unwrap();
    }

    #[tokio::test]
    async fn stopping_takes_the_children_and_what_they_started() {
        let dir = std::env::temp_dir().join(format!("bk-sup-{}", bk_rt::uuid()));
        std::fs::create_dir_all(&dir).unwrap();
        let pidfile = dir.join("grandchild.pid");
        // A child that starts a grandchild sleeping a long time and records its pid.
        let parent = sh("parent", &format!("sleep 300 & echo $! > {} ; wait", pidfile.display()), false);
        let supervisor = Supervisor::new(vec![parent], quick());
        let stopper = supervisor.stopper();
        let running = tokio::spawn(supervisor.run(Duration::ZERO));
        let pid: i32 = loop {
            if let Ok(text) = std::fs::read_to_string(&pidfile)
                && let Ok(pid) = text.trim().parse()
            {
                break pid;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        // SAFETY: signal 0 only checks that the process exists.
        assert_eq!(unsafe { libc::kill(pid, 0) }, 0, "the grandchild runs");
        stopper.cancel();
        tokio::time::timeout(Duration::from_secs(5), running).await.expect("stopped").unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        // SAFETY: as above.
        assert_ne!(unsafe { libc::kill(pid, 0) }, 0, "the grandchild is gone with its group");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn backoff_grows_between_restarts() {
        let starts = Arc::new(AtomicUsize::new(0));
        let dir = std::env::temp_dir().join(format!("bk-sup-{}", bk_rt::uuid()));
        std::fs::create_dir_all(&dir).unwrap();
        let log = dir.join("times");
        let flapper = sh("flapper", &format!("date +%s%N >> {} ; exit 1", log.display()), false);
        let supervisor = Supervisor::new(vec![flapper], quick());
        let stopper = supervisor.stopper();
        let running = tokio::spawn(supervisor.run(Duration::ZERO));
        tokio::time::sleep(Duration::from_millis(600)).await;
        stopper.cancel();
        running.await.unwrap();
        starts.store(std::fs::read_to_string(&log).unwrap().lines().count(), Ordering::SeqCst);
        // 20, 40, 80, 80, … ms pauses: far fewer starts than a tight loop would make in 600 ms.
        let count = starts.load(Ordering::SeqCst);
        assert!((3..=15).contains(&count), "started {count} times");
        let _ = std::fs::remove_dir_all(dir);
    }
}
