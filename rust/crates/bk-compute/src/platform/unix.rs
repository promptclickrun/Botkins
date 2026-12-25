//! The socket and the process group of macOS and Linux.

use std::{
    os::{
        fd::{AsRawFd, FromRawFd, RawFd},
        unix::{net::UnixStream as StdStream, process::ExitStatusExt},
    },
    process::ExitStatus,
};

use bk_base::{Error, Result};
use tokio::{
    net::UnixStream,
    process::{Child, Command},
    signal::unix::{Signal, SignalKind, signal},
};

use super::{Reader, Started, Writer};
use crate::system::{self, Identity};

/// The file the supervisor's end of the socket is, in the guard.
const SOCKET_FD: RawFd = 3;

/// Starts the guard, leader of a session of its own, below normal priority.
pub(crate) async fn start_guard(mut guard: Command, _inherit: bool) -> Result<Started> {
    let (mine, theirs) = StdStream::pair()?;
    let fd = theirs.as_raw_fd();
    // SAFETY: the closure runs between fork and exec and uses only `setsid`, `dup2` and `fcntl`, which are
    // safe to call there and touch no memory. The guard leads a session and group of its own and has the socket as file 3.
    unsafe {
        guard.pre_exec(move || {
            if libc::setsid() < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if fd == SOCKET_FD {
                libc::fcntl(SOCKET_FD, libc::F_SETFD, 0);
            } else if libc::dup2(fd, SOCKET_FD) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = guard.spawn().map_err(|error| Error::system(error.to_string()))?;
    drop(theirs);
    lower_priority(child.id());
    mine.set_nonblocking(true)?;
    let (reader, writer) = UnixStream::from_std(mine)?.into_split();
    Ok(Started { child, reader: Box::new(reader), writer: Box::new(writer) })
}

/// Runs the command below normal priority, as every command of an agent is. Only a process of ours.
fn lower_priority(pid: Option<u32>) {
    let Some(pid) = pid.and_then(|pid| libc::id_t::try_from(pid).ok()) else { return };
    // SAFETY: both calls only read or set the priority of the process just started, which is ours.
    unsafe {
        if libc::getpriority(libc::PRIO_PROCESS, pid) < 10 {
            libc::setpriority(libc::PRIO_PROCESS, pid, 10);
        }
    }
}

/// The guard's side of the channel.
pub(crate) fn channel(_args: &[String]) -> Option<(Reader, Writer)> {
    // The command must not inherit the socket: the supervisor's end closing is how the guard knows it is gone.
    // SAFETY: file 3 was set up by the supervisor for this process alone; `fcntl` only changes a flag on it.
    unsafe { libc::fcntl(SOCKET_FD, libc::F_SETFD, libc::FD_CLOEXEC) };
    // SAFETY: the supervisor gave this process the socket as file 3, which nothing else here owns.
    let socket = unsafe { StdStream::from_raw_fd(SOCKET_FD) };
    socket.set_nonblocking(true).ok()?;
    let (reader, writer) = UnixStream::from_std(socket).ok()?.into_split();
    Some((Box::new(reader), Box::new(writer)))
}

/// Being told to end, by the system.
pub(crate) struct Terminate(Signal);

impl Terminate {
    pub(crate) fn new() -> std::io::Result<Self> {
        signal(SignalKind::terminate()).map(Self)
    }

    pub(crate) async fn recv(&mut self) {
        self.0.recv().await;
    }
}

/// How a process ended, as Node says it: its code, or the name of the signal that ended it.
pub(crate) fn ended(status: ExitStatus) -> (Option<i64>, Option<String>) {
    (status.code().map(i64::from), status.signal().map(signal_name))
}

/// The name of a signal, as Node says it.
fn signal_name(number: i32) -> String {
    let known: [(i32, &str); 20] = [
        (libc::SIGHUP, "SIGHUP"),
        (libc::SIGINT, "SIGINT"),
        (libc::SIGQUIT, "SIGQUIT"),
        (libc::SIGILL, "SIGILL"),
        (libc::SIGTRAP, "SIGTRAP"),
        (libc::SIGABRT, "SIGABRT"),
        (libc::SIGBUS, "SIGBUS"),
        (libc::SIGFPE, "SIGFPE"),
        (libc::SIGKILL, "SIGKILL"),
        (libc::SIGUSR1, "SIGUSR1"),
        (libc::SIGSEGV, "SIGSEGV"),
        (libc::SIGUSR2, "SIGUSR2"),
        (libc::SIGPIPE, "SIGPIPE"),
        (libc::SIGALRM, "SIGALRM"),
        (libc::SIGTERM, "SIGTERM"),
        (libc::SIGCHLD, "SIGCHLD"),
        (libc::SIGCONT, "SIGCONT"),
        (libc::SIGSTOP, "SIGSTOP"),
        (libc::SIGTSTP, "SIGTSTP"),
        (libc::SIGSYS, "SIGSYS"),
    ];
    known.iter().find(|(each, _)| *each == number).map_or_else(|| format!("SIG{number}"), |(_, name)| (*name).to_owned())
}

/// The guard's own process group, which the command and everything it starts are in.
#[derive(Default)]
pub(crate) struct Group {
    led: bool,
    scope: Option<String>,
}

impl Group {
    /// Makes sure this process leads a group, and says which process leads it. Nothing when it doesn't.
    pub(crate) async fn lead(&mut self) -> Option<Option<Identity>> {
        // SAFETY: both calls only read this process's own identifiers.
        let leader = unsafe { libc::getpgrp() == libc::getpid() };
        let own = i64::from(std::process::id());
        let root = system::processes(Some(own)).await.ok().and_then(|rows| rows.into_iter().next());
        if !leader || root.as_ref().is_none_or(|row| row.group != Some(own)) {
            return None;
        }
        self.led = true;
        Some(root.as_ref().map(Identity::of))
    }

    /// Moves this process into a control group of its own, where the computer has them.
    pub(crate) fn enter_scope(&mut self, id: &str) -> bool {
        let entered = system::enter_scope(id);
        if entered {
            self.scope = Some(id.to_owned());
        }
        entered
    }

    /// Ends the command: its scope, then every process of the group, the guard with them.
    pub(crate) fn end(&mut self, child: Option<&mut Child>) {
        if let Some(id) = &self.scope {
            system::stop_scope(id);
        }
        if self.led {
            // SAFETY: signal 0 means the caller's own process group, which this process leads; the
            // call touches no memory.
            unsafe { libc::kill(0, libc::SIGKILL) };
        } else if let Some(child) = child {
            let _ = child.start_kill();
        } else {
            std::process::exit(1);
        }
    }

    /// Whether the guard stays for background work whose shell ended well: a service it handed off on
    /// purpose may still be in the group, one the guard did not start itself.
    pub(crate) async fn waits_for_service(&mut self) -> bool {
        let own = i64::from(std::process::id());
        self.led && system::processes(None).await.unwrap_or_default().iter().any(|row| row.group == Some(own) && row.pid != own && row.parent != own)
    }
}

/// Asks a guard to end: it ends its group and then itself.
pub(crate) fn ask_to_end(guard: i64) {
    if let Ok(pid) = libc::pid_t::try_from(guard)
        && pid > 1
    {
        // SAFETY: kill(2) takes plain integers.
        unsafe { libc::kill(pid, libc::SIGTERM) };
    }
}
