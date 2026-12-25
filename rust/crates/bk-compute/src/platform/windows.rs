//! The named pipe and the job object of Windows.
//!
//! The JavaScript ends only the shell it started there. Here the guard puts itself into a job before
//! the command starts, so ending the command ends everything it started, and so does the guard ending
//! in any other way.

use std::process::ExitStatus;

use bk_base::{Error, Result, os};
use tokio::{
    net::windows::named_pipe::{ClientOptions, ServerOptions},
    process::{Child, Command},
};

use super::{Reader, Started, Writer};
use crate::system::Identity;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Starts the guard below normal priority and waits for it to open the pipe it is given the name of.
pub(crate) async fn start_guard(mut guard: Command, inherit: bool) -> Result<Started> {
    // A new name each time, one instance of it, for the person alone and only from this computer.
    let name = format!(r"\\.\pipe\botkins-guard-{}", bk_base::uuid());
    let server = {
        let mut private = os::Private::new()?;
        let mut options = ServerOptions::new();
        options.first_pipe_instance(true).reject_remote_clients(true).max_instances(1);
        // SAFETY: the attributes are good while `private` is, which outlives the call.
        unsafe { options.create_with_security_attributes_raw(&name, private.attributes()) }?
    };
    // The guard passes these on to the command, as the JavaScript's does.
    os::complete_environment(guard.as_std_mut());
    // With its streams its own it gets a console that has no window; a command that shares ours must not.
    if !inherit {
        guard.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = guard.arg(&name).spawn().map_err(|error| Error::system(error.to_string()))?;
    if let Some(pid) = child.id() {
        os::lower_priority(pid);
    }
    tokio::select! {
        connected = server.connect() => connected?,
        _ = child.wait() => return Err(Error::system("the guard ended before it started".to_owned())),
    }
    let (reader, writer) = tokio::io::split(server);
    Ok(Started { child, reader: Box::new(reader), writer: Box::new(writer) })
}

/// The guard's side of the channel. The handle is not one a command inherits.
pub(crate) fn channel(args: &[String]) -> Option<(Reader, Writer)> {
    let pipe = ClientOptions::new().open(args.first()?).ok()?;
    let (reader, writer) = tokio::io::split(pipe);
    Some((Box::new(reader), Box::new(writer)))
}

/// There is no signal that asks a process to end.
pub(crate) struct Terminate;

impl Terminate {
    pub(crate) fn new() -> std::io::Result<Self> {
        Ok(Self)
    }

    pub(crate) async fn recv(&mut self) {
        std::future::pending().await
    }
}

/// How a process ended, as Node says it: its code, which Windows counts without a sign.
pub(crate) fn ended(status: ExitStatus) -> (Option<i64>, Option<String>) {
    (status.code().map(|code| i64::from(code as u32)), None)
}

/// The job the command and everything it starts are in, the guard first.
#[derive(Default)]
pub(crate) struct Group {
    job: Option<os::Job>,
    /// A background command ended well: what it left behind is meant to stay.
    handed_off: bool,
}

impl Group {
    /// Puts this process into a job of its own. No process is recorded as leading it.
    pub(crate) async fn lead(&mut self) -> Option<Option<Identity>> {
        let job = os::Job::new().ok()?;
        job.add_own().ok()?;
        self.job = Some(job);
        Some(None)
    }

    /// There are no control groups.
    pub(crate) fn enter_scope(&mut self, _id: &str) -> bool {
        false
    }

    /// Ends the command: every process of the job, the guard with them.
    pub(crate) fn end(&mut self, child: Option<&mut Child>) {
        if self.handed_off {
            std::process::exit(1);
        }
        match (&self.job, child) {
            (Some(job), _) => job.end(),
            (None, Some(child)) => {
                let _ = child.start_kill();
            }
            (None, None) => std::process::exit(1),
        }
    }

    /// The guard never stays: a service that a background command left runs on without it.
    pub(crate) async fn waits_for_service(&mut self) -> bool {
        if let Some(job) = &self.job {
            self.handed_off = job.release().is_ok();
        }
        false
    }
}

/// A guard here goes with its supervisor, and its job object with both: there is none left to ask.
pub(crate) fn ask_to_end(_guard: i64) {}
