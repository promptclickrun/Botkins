//! macOS and Linux: the pipe is on descriptors 3 and 4, and the browser leads a process group of
//! its own, so that its helpers can be ended with it.

use std::{path::Path, process::Stdio};

use bk_base::{Error, Result};
use command_fds::{CommandFdExt, FdMapping};
use rustix::{
    io::{FdFlags, fcntl_setfd},
    pipe::pipe,
    process::{Pid, Signal, kill_process_group},
};
use tokio::net::unix::pipe::{Receiver, Sender};

use super::ChildHandle;

pub(super) struct Tree(u32);

impl Tree {
    /// Sends SIGTERM, or SIGKILL, to the browser and its helpers.
    pub(super) fn signal(&self, hard: bool) {
        if let Some(pid) = i32::try_from(self.0).ok().and_then(Pid::from_raw) {
            let _ = kill_process_group(pid, if hard { Signal::KILL } else { Signal::TERM });
        }
    }
}

/// Starts the browser with the DevTools pipe on descriptors 3 (commands in) and 4 (answers out).
/// A dropped child is killed, and the browser exits by itself when its pipe closes.
pub(crate) async fn spawn(executable: &Path, args: &[String], env: &[(String, String)]) -> Result<(ChildHandle, Receiver, Sender)> {
    let system = |error: std::io::Error| Error::system(error.to_string());
    // Neither end may reach another process that is started meanwhile; the mapping gives the
    // browser its own copies on 3 and 4.
    let made = || -> Result<_> {
        let (read, write) = pipe().map_err(|error| Error::system(error.to_string()))?;
        for end in [&read, &write] {
            fcntl_setfd(end, FdFlags::CLOEXEC).map_err(|error| Error::system(error.to_string()))?;
        }
        Ok((read, write))
    };
    let (commands_in, commands_out) = made()?;
    let (answers_in, answers_out) = made()?;
    let mut command = tokio::process::Command::new(executable);
    command
        .args(args)
        .env_clear()
        .envs(env.iter().map(|(key, value)| (key, value)))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .process_group(0);
    command
        .fd_mappings(vec![FdMapping { parent_fd: commands_in, child_fd: 3 }, FdMapping { parent_fd: answers_out, child_fd: 4 }])
        .map_err(|error| Error::system(error.to_string()))?;
    let child = command.spawn().map_err(system)?;
    drop(command);
    let writer = Sender::from_file(std::fs::File::from(commands_out)).map_err(system)?;
    let reader = Receiver::from_file(std::fs::File::from(answers_in)).map_err(system)?;
    let tree = Tree(child.id().unwrap_or(0));
    Ok((ChildHandle::new(child, tree), reader, writer))
}
