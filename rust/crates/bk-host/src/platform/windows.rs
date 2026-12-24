//! Windows, which has no signals and no process groups. Each child is put into a job object of its
//! own: what it starts is in the job too, and the job ends all of it when asked, or when this
//! process is gone however it goes. A child is asked to end by closing its input.

use std::{
    fs::File,
    io::{self, Read},
    os::windows::io::{AsRawHandle, FromRawHandle, IntoRawHandle},
};

use bk_base::os::{Event, Job};
use tokio::{
    process::{Child, ChildStdin, Command},
    sync::mpsc::{self, error::TrySendError},
};
use windows_sys::Win32::{
    Foundation::{HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE, SetHandleInformation},
    System::Console::{GetStdHandle, STD_INPUT_HANDLE, SetStdHandle},
};

/// A child and what it started: its job.
pub struct Tree {
    job: Job,
}

impl Tree {
    /// Before the child starts.
    pub fn new(_command: &mut Command) -> io::Result<Self> {
        Ok(Self { job: Job::new()? })
    }

    /// After it started. A process of the host starts nothing of its own this early.
    pub fn hold(&mut self, child: &Child) {
        let Some(handle) = child.raw_handle() else { return };
        // It still ends with this process: its input closes then.
        if let Err(error) = self.job.add(handle) {
            tracing::warn!("a process of the host is in no job: {error}");
        }
    }

    /// Asks it to end.
    pub fn ask(&self, lifeline: &mut Option<ChildStdin>) {
        lifeline.take();
    }

    /// Ends whatever of it still runs.
    pub fn end(&self) {
        self.job.end();
    }

    /// Ends the child itself. Here that takes what it started along.
    pub fn abort(&self) {
        self.job.end();
    }
}

/// Waits until a process of the host asks to have the workspace looked at ([`bk_rt::look`]).
pub struct Asked(Option<mpsc::Receiver<()>>);

impl Asked {
    pub fn listen() -> Self {
        match heard() {
            Ok(calls) => Self(Some(calls)),
            Err(error) => {
                tracing::warn!("a workspace that stops answering won't be noticed: {error}");
                Self(None)
            }
        }
    }

    pub async fn next(&mut self) {
        if let Some(calls) = &mut self.0
            && calls.recv().await.is_some()
        {
            return;
        }
        std::future::pending().await
    }
}

/// What the event tells, from a thread that does nothing but wait for it.
fn heard() -> io::Result<mpsc::Receiver<()>> {
    let event = Event::new(&bk_rt::look::event_name(std::process::id()))?;
    let (tell, calls) = mpsc::channel(1);
    // A thread of its own, which the program doesn't wait for when it ends.
    std::thread::Builder::new().name("look".into()).spawn(move || {
        // One that is not yet read says the same as the next.
        while event.wait().is_ok() && !matches!(tell.try_send(()), Err(TrySendError::Closed(()))) {}
    })?;
    Ok(calls)
}

/// Waits until who started this process is gone, or lets go of it: its standard input closes then.
/// Costs nothing meanwhile.
pub async fn until_orphaned() -> io::Result<()> {
    let mut lifeline = take_input()?;
    let (closed, wait) = tokio::sync::oneshot::channel();
    // A thread of its own, which the program doesn't wait for when it ends.
    std::thread::Builder::new().name("lifeline".into()).spawn(move || {
        let mut nothing = [0; 16];
        let result = loop {
            match lifeline.read(&mut nothing) {
                Ok(0) => break Ok(()),
                Ok(_) => {}
                Err(error) => break Err(error),
            }
        };
        let _ = closed.send(result);
    })?;
    wait.await.unwrap_or(Ok(()))
}

/// Takes this process's standard input for itself and puts the empty device in its place. A read
/// that waits on a pipe here would otherwise hang a program started with that same pipe as its
/// input, at its first question about it.
fn take_input() -> io::Result<File> {
    // SAFETY: `GetStdHandle` only returns the handle this process was given.
    let own = unsafe { GetStdHandle(STD_INPUT_HANDLE) };
    if own.is_null() || own == INVALID_HANDLE_VALUE {
        return Err(io::Error::other("this process has no standard input"));
    }
    let empty = File::open("NUL")?;
    // SAFETY: both handles are open. The empty one is never closed, so the slot stays good.
    if unsafe { SetStdHandle(STD_INPUT_HANDLE, empty.into_raw_handle()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: nothing else has the old handle now, so this file may own and close it.
    let own = unsafe { File::from_raw_handle(own) };
    // SAFETY: an open handle of this process, and two constants.
    if unsafe { SetHandleInformation(own.as_raw_handle(), HANDLE_FLAG_INHERIT, 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(own)
}

/// Waits until the console asks the program to end, and says how: Ctrl-C, Ctrl-Break, or its
/// window closing, by the names Node gives them.
pub async fn until_signal() -> &'static str {
    use tokio::signal::windows::{ctrl_break, ctrl_c, ctrl_close};
    let (Ok(mut interrupt), Ok(mut stop), Ok(mut close)) = (ctrl_c(), ctrl_break(), ctrl_close()) else {
        return std::future::pending().await;
    };
    tokio::select! {
        _ = interrupt.recv() => "SIGINT",
        _ = stop.recv() => "SIGBREAK",
        _ = close.recv() => "SIGHUP",
    }
}
