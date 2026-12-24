//! macOS and Linux: each child leads a process group of its own, so it is asked and ended together
//! with everything it started, and signals say when to end.

use std::io;

use tokio::process::{Child, ChildStdin, Command};

/// A child and what it started: its process group.
pub struct Tree {
    pid: Option<u32>,
}

impl Tree {
    /// Before the child starts.
    pub fn new(command: &mut Command) -> io::Result<Self> {
        command.process_group(0);
        Ok(Self { pid: None })
    }

    /// After it started.
    pub fn hold(&mut self, child: &Child) {
        self.pid = child.id();
    }

    /// Asks all of it to end. The child's input stays open.
    pub fn ask(&self, _lifeline: &mut Option<ChildStdin>) {
        self.signal(libc::SIGTERM);
    }

    /// Ends whatever of it still runs.
    pub fn end(&self) {
        self.signal(libc::SIGKILL);
    }

    /// Ends the child itself in a way that the system writes down where each of its threads was.
    pub fn abort(&self) {
        let Some(pid) = self.pid else { return };
        // SAFETY: kill(2) takes plain integers.
        unsafe {
            libc::kill(pid as i32, libc::SIGABRT);
        }
    }

    fn signal(&self, signal: libc::c_int) {
        let Some(pid) = self.pid else { return };
        // SAFETY: kill(2) takes plain integers. A negative pid names the group the child leads.
        unsafe {
            libc::kill(-(pid as i32), signal);
        }
    }
}

/// Waits until who started this process is gone, or lets go of it: its standard input closes then.
/// Costs nothing meanwhile.
pub async fn until_orphaned() -> io::Result<()> {
    use std::os::{fd::AsFd, unix::fs::FileTypeExt};
    let own = std::fs::File::from(std::io::stdin().as_fd().try_clone_to_owned()?);
    let mut nothing = [0; 16];
    let ended = |read: std::io::Result<usize>| match read {
        Ok(read) => Ok(read == 0),
        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => Ok(false),
        Err(error) => Err(error),
    };
    // Node gives its children one end of a socket, not a pipe.
    if own.metadata()?.file_type().is_socket() {
        let lifeline = std::os::unix::net::UnixStream::from(std::os::fd::OwnedFd::from(own));
        lifeline.set_nonblocking(true)?;
        let lifeline = tokio::net::UnixStream::from_std(lifeline)?;
        loop {
            lifeline.readable().await?;
            if ended(lifeline.try_read(&mut nothing))? {
                return Ok(());
            }
        }
    }
    let lifeline = tokio::net::unix::pipe::Receiver::from_owned_fd(own.into())?;
    loop {
        lifeline.readable().await?;
        if ended(lifeline.try_read(&mut nothing))? {
            return Ok(());
        }
    }
}

/// Waits until a process of the host asks to have the workspace looked at ([`bk_rt::look`]).
pub struct Asked(Option<tokio::signal::unix::Signal>);

impl Asked {
    /// From here on the signal no longer ends this process.
    pub fn listen() -> Self {
        Self(tokio::signal::unix::signal(tokio::signal::unix::SignalKind::user_defined1()).ok())
    }

    pub async fn next(&mut self) {
        match &mut self.0 {
            Some(signal) => {
                signal.recv().await;
            }
            None => std::future::pending().await,
        }
    }
}

/// Waits for the first signal that asks the program to end, and says which.
pub async fn until_signal() -> &'static str {
    use tokio::signal::unix::{SignalKind, signal};
    let kinds = [(SignalKind::terminate(), "SIGTERM"), (SignalKind::interrupt(), "SIGINT"), (SignalKind::hangup(), "SIGHUP")];
    let mut signals: Vec<_> = kinds.into_iter().filter_map(|(kind, name)| Some((signal(kind).ok()?, name))).collect();
    let heard = futures_util::future::select_all(signals.iter_mut().map(|(signal, name)| Box::pin(async move { signal.recv().await.map(|()| *name) })));
    heard.await.0.unwrap_or_default()
}
