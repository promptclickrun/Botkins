//! Windows: the pipe is two named pipes. Our ends are read and written without blocking. The
//! browser's ends are handles that it inherits and that its command line names
//! (`--remote-debugging-io-pipes`: the one it reads, then the one it writes), which stands for
//! descriptors 3 and 4. The browser and its helpers are in one job.

use std::{
    fs::{File, OpenOptions},
    io,
    os::windows::io::AsRawHandle,
    path::Path,
    process::Stdio,
};

use bk_base::{
    Error, Result,
    os::{Job, Private},
};
use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
use windows_sys::Win32::Foundation::{HANDLE_FLAG_INHERIT, SetHandleInformation};

use super::ChildHandle;

/// The browser and its helpers, which also end when this process is gone, however it goes.
pub(super) struct Tree(Job);

impl Tree {
    /// Windows can't ask a program like this one to end: Node ends it at once, soft or hard.
    pub(super) fn signal(&self, _hard: bool) {
        self.0.end();
    }
}

/// One direction of the protocol: our end, and the browser's, which it inherits.
fn pipe(browser_reads: bool) -> io::Result<(NamedPipeServer, File)> {
    let id: String = bk_base::random_bytes::<16>().iter().map(|byte| format!("{byte:02x}")).collect();
    let name = format!(r"\\.\pipe\botkins-browser-{id}");
    let mut private = Private::new()?;
    let mut options = ServerOptions::new();
    options.first_pipe_instance(true).reject_remote_clients(true).max_instances(1).access_inbound(!browser_reads).access_outbound(browser_reads);
    // SAFETY: the attributes are good while `private` is, which is past the call.
    let ours = unsafe { options.create_with_security_attributes_raw(&name, private.attributes())? };
    let theirs = OpenOptions::new().read(browser_reads).write(!browser_reads).open(&name)?;
    // SAFETY: an open handle of ours and two constants.
    if unsafe { SetHandleInformation(theirs.as_raw_handle(), HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((ours, theirs))
}

/// Starts the browser with the DevTools pipe. A dropped child is killed, and the browser exits by
/// itself when its pipe closes.
pub(crate) async fn spawn(executable: &Path, args: &[String], env: &[(String, String)]) -> Result<(ChildHandle, NamedPipeServer, NamedPipeServer)> {
    let system = |error: io::Error| Error::system(error.to_string());
    let (writer, commands) = pipe(true).map_err(system)?;
    let (reader, answers) = pipe(false).map_err(system)?;
    // The browser's ends are open already.
    writer.connect().await.map_err(system)?;
    reader.connect().await.map_err(system)?;
    let job = Job::new().map_err(system)?;
    let mut command = tokio::process::Command::new(executable);
    command
        .args(args)
        .arg(format!("--remote-debugging-io-pipes={},{}", commands.as_raw_handle() as usize, answers.as_raw_handle() as usize))
        .env_clear()
        .envs(env.iter().map(|(key, value)| (key, value)))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    bk_base::os::complete_environment(command.as_std_mut());
    let child = command.spawn().map_err(system)?;
    // Only the browser holds them from here on, so its end of the answers closes when it goes.
    drop((commands, answers));
    if let Some(handle) = child.raw_handle() {
        job.add(handle).map_err(system)?;
    }
    Ok((ChildHandle::new(child, Tree(job)), reader, writer))
}
