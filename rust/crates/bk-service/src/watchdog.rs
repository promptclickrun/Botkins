//! The host's own watchdog. Follows `desktop/desktop/terminal/host-watchdog.mjs`.
//!
//! A timer on a stalled thread cannot recover a deadlock, so the check is made from another one.
//! The JavaScript counted ticks of its main thread. Here the count goes up only when a real probe of
//! the host (a call to its own control socket, say) has been answered: a host whose threads run but
//! whose work is wedged is as dead as one whose threads don't. After [`LIMIT`] checks in a row with no
//! progress the process is killed, and systemd (`Restart=on-failure`) starts it again.
//!
//! Only the packaged systemd service has `Restart=on-failure`: never kill a foreground command, the
//! desktop app, a trial host or any other process this way. [`managed_service`] says which one this is.
//!
//! The wirer provides the probe (it must answer from the host's own work, not the phone link or the
//! relay: losing the relay alone is not a hang) and the way to kill.

use std::{
    collections::BTreeMap,
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicI64, Ordering},
    },
    thread::JoinHandle,
    time::Duration,
};

use regex::Regex;

/// How many checks in a row without a beat make the host hung: 12 checks of 5 s are a minute.
pub const LIMIT: u32 = 12;
/// How often the count is looked at.
pub const CHECK: Duration = Duration::from_secs(5);
/// How often the host is asked.
pub const BEAT: Duration = Duration::from_secs(1);

/// Is this process the packaged systemd service (on Linux, started by systemd, in `botkins.service`'s
/// own control group)? `cgroup` is the text of `/proc/self/cgroup`, when it could be read.
pub fn managed_service(platform: &str, env: &BTreeMap<String, String>, cgroup: Option<&str>) -> bool {
    if platform != "linux" || env.get("INVOCATION_ID").is_none_or(String::is_empty) {
        return false;
    }
    let Some(cgroup) = cgroup else { return false };
    Regex::new(r"(?m)/botkins\.service$").is_ok_and(|pattern| pattern.is_match(cgroup))
}

/// [`managed_service`] for this process: reads its own control group.
pub fn managed_here(env: &BTreeMap<String, String>) -> bool {
    managed_service(std::env::consts::OS, env, std::fs::read_to_string("/proc/self/cgroup").ok().as_deref())
}

/// Says when a count has stood still `limit` checks in a row.
pub struct MissedBeats {
    limit: u32,
    last: Option<i64>,
    misses: u32,
}

impl MissedBeats {
    pub fn new(limit: u32) -> Self {
        Self { limit, last: None, misses: 0 }
    }
    /// Looks at the count: true when it hasn't moved for `limit` looks.
    pub fn look(&mut self, beat: i64) -> bool {
        self.misses = if Some(beat) == self.last { self.misses + 1 } else { 0 };
        self.last = Some(beat);
        self.misses >= self.limit
    }
}

/// What the watchdog depends on.
pub struct Setup {
    /// Asks the host something only a working host answers. Waits for the answer, however long it
    /// takes: a probe that never comes back is what stops the count.
    pub probe: Arc<dyn Fn() -> bool + Send + Sync>,
    /// Ends this process, with nothing run on the way (SIGKILL on itself, never its process group).
    pub kill: Arc<dyn Fn() + Send + Sync>,
    /// Where a word goes before the kill (the service's own error output).
    pub warn: Arc<dyn Fn(&str) + Send + Sync>,
    pub beat: Duration,
    pub check: Duration,
    pub limit: u32,
}

impl Setup {
    /// The usual times, with SIGKILL on this process and its error output.
    pub fn new(probe: Arc<dyn Fn() -> bool + Send + Sync>) -> Self {
        Self {
            probe,
            kill: Arc::new(|| {
                // SAFETY: `kill` of our own pid with SIGKILL touches no memory.
                unsafe {
                    libc::kill(libc::getpid(), libc::SIGKILL);
                }
            }),
            warn: Arc::new(|text| eprint!("{text}")),
            beat: BEAT,
            check: CHECK,
            limit: LIMIT,
        }
    }
}

/// A running watchdog. Stop it with [`Watchdog::stop`] (also when it is dropped).
pub struct Watchdog {
    beats: Arc<AtomicI64>,
    ending: Arc<(Mutex<bool>, Condvar)>,
    threads: Vec<JoinHandle<()>>,
}

/// Waits `time`, or less when the watchdog is stopped. True when it was.
fn nap(ending: &(Mutex<bool>, Condvar), time: Duration) -> bool {
    let (flag, wake) = ending;
    let Ok(guard) = flag.lock() else { return true };
    wake.wait_timeout_while(guard, time, |ended| !*ended).map(|(ended, _)| *ended).unwrap_or(true)
}

impl Watchdog {
    /// Starts the two threads: one asks the host and counts the answers, the other looks at the count.
    pub fn start(setup: Setup) -> Self {
        let beats = Arc::new(AtomicI64::new(0));
        let ending = Arc::new((Mutex::new(false), Condvar::new()));
        let mut threads = Vec::new();
        {
            let (beats, ending, probe, beat) = (beats.clone(), ending.clone(), setup.probe.clone(), setup.beat);
            threads.push(std::thread::spawn(move || {
                while !nap(&ending, beat) {
                    // A question that can't be asked says nothing of the host: then nobody is watched, and nobody killed.
                    let Ok(answered) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| probe())) else {
                        beats.store(-1, Ordering::SeqCst);
                        return;
                    };
                    // Only an answer counts. After a stop the count is -1 and stays there.
                    if answered {
                        #[allow(deprecated)] // `try_update` is newer than the oldest Rust this builds with.
                        let _ = beats.fetch_update(Ordering::SeqCst, Ordering::SeqCst, |now| (now >= 0).then_some(now + 1));
                    }
                }
            }));
        }
        {
            let (beats, ending, check, limit) = (beats.clone(), ending.clone(), setup.check, setup.limit);
            let (kill, warn) = (setup.kill.clone(), setup.warn.clone());
            threads.push(std::thread::spawn(move || {
                let mut hung = MissedBeats::new(limit);
                while !nap(&ending, check) {
                    let value = beats.load(Ordering::SeqCst);
                    if value == -1 || !hung.look(value) {
                        continue;
                    }
                    // Recheck immediately before signalling. A slow clock or a suspend is not a hang.
                    if beats.load(Ordering::SeqCst) != value {
                        continue;
                    }
                    warn(&format!("[watchdog] The host has not answered for {}s; restarting via systemd.\n", (check * limit).as_secs()));
                    if beats.load(Ordering::SeqCst) == value {
                        kill();
                        return;
                    }
                }
            }));
        }
        Self { beats, ending, threads }
    }

    /// How many answers there have been (-1 once stopped).
    pub fn beats(&self) -> i64 {
        self.beats.load(Ordering::SeqCst)
    }

    /// Stops both threads. A probe that is still waiting for its answer is left to end on its own.
    pub fn stop(&mut self) {
        self.beats.store(-1, Ordering::SeqCst);
        if let Ok(mut flag) = self.ending.0.lock() {
            *flag = true;
        }
        self.ending.1.notify_all();
        // The checking thread ends at once; the asking thread may be inside a probe that never returns.
        for thread in self.threads.drain(..) {
            if thread.is_finished() {
                let _ = thread.join();
            }
        }
    }
}

impl Drop for Watchdog {
    fn drop(&mut self) {
        self.stop();
    }
}
