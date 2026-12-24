//! A workspace that no longer answers.
//!
//! Two parts of it that wait for each other make no error. The process stays, so nobody starts it again, and whoever asks it
//! waits for ever. Who waits is in a process of its own and well: a phone's call is with the link, a turn with the harness, a
//! window with the desktop app. When one of them has waited for long, it asks the supervisor to look, and the supervisor ends
//! a workspace that has no answer for it either and starts it again.
//!
//! Nothing wakes up for this while nobody waits.

use std::time::Duration;

use bk_ipc::Peer;

/// How long a call may wait before somebody looks. Many take longer by their nature, and a look costs next to nothing. A
/// phone gives up on a call after half a minute.
const PATIENCE: Duration = Duration::from_secs(10);
/// How long a workspace has for the supervisor's own question.
const ANSWER: Duration = Duration::from_secs(60);

/// A debug build takes other times, so that a test doesn't wait for minutes.
fn time(name: &str, usual: Duration) -> Duration {
    let given = cfg!(debug_assertions).then(|| std::env::var(name).ok()).flatten();
    given.and_then(|text| text.parse().ok()).map_or(usual, Duration::from_millis)
}

/// How long the supervisor waits for the workspace's answer.
pub fn answer_wait() -> Duration {
    time("BOTKINS_ANSWER_MS", ANSWER)
}

/// Asks the supervisor to look at the workspace whenever a call on this connection to it waits for long.
pub fn while_waiting(workspace: &Peer) {
    workspace.on_slow(time("BOTKINS_PATIENCE_MS", PATIENCE), |method| {
        tracing::debug!(method, "the workspace is slow to answer");
        ask();
    });
}

/// Asks whoever supervises this process.
#[cfg(unix)]
fn ask() {
    // Only the supervisor knows what the signal is for: it would end any other program.
    if std::env::var_os("BOTKINS_SUPERVISED").is_none() {
        return;
    }
    // SAFETY: getppid(2) and kill(2) take and give plain integers. A supervisor that ended left this process to pid 1.
    unsafe {
        let parent = libc::getppid();
        if parent > 1 {
            libc::kill(parent, libc::SIGUSR1);
        }
    }
}

/// The event on which the supervisor with this process number hears that it should look.
#[cfg(windows)]
pub fn event_name(supervisor: u32) -> String {
    format!("Local\\botkins-look-{supervisor}")
}

#[cfg(windows)]
fn ask() {
    if let Some(supervisor) = std::env::var("BOTKINS_SUPERVISED").ok().and_then(|text| text.parse().ok()) {
        bk_base::os::Event::set(&event_name(supervisor));
    }
}
