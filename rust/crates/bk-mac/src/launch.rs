//! Running a program with an argument array, no shell, never waiting on its input
//! (`desktop/desktop/mactools.mjs`: `launchProgram`).

use std::{process::Stdio, time::Duration};

use bk_core::BoxFuture;
use tokio::{io::AsyncReadExt, process::Command};

/// What a program did.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Run {
    /// The exit code; 1 for anything that is not an exit code (a signal, a program that did not start).
    pub code: i64,
    pub stdout: String,
    pub stderr: String,
    /// The program is not there.
    pub missing: bool,
    /// It was stopped for taking too long or for saying too much.
    pub timed_out: bool,
    /// It said more than [`MAX_OUTPUT`].
    pub too_big: bool,
}

impl Run {
    /// A program that ended well, with this output.
    pub fn ok(stdout: impl Into<String>) -> Self {
        Self { stdout: stdout.into(), ..Self::default() }
    }
}

/// What a program may print before it is stopped, in bytes.
pub const MAX_OUTPUT: usize = 8 * 1024 * 1024;

/// How a program is run. The host's own runs the real one; a test gives a stand-in that records.
pub trait Launcher: Send + Sync {
    fn launch(&self, file: &str, args: &[String], timeout: Duration) -> BoxFuture<Run>;
}

/// Runs real programs.
pub struct System;

impl Launcher for System {
    fn launch(&self, file: &str, args: &[String], timeout: Duration) -> BoxFuture<Run> {
        let (file, args) = (file.to_owned(), args.to_vec());
        Box::pin(async move { run(&file, &args, timeout).await })
    }
}

async fn run(file: &str, args: &[String], timeout: Duration) -> Run {
    let mut command = Command::new(file);
    command.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return Run { code: 1, missing: error.kind() == std::io::ErrorKind::NotFound, ..Run::default() },
    };
    let (Some(mut out), Some(mut err)) = (child.stdout.take(), child.stderr.take()) else {
        return Run { code: 1, ..Run::default() };
    };
    let reading = async {
        let (mut said, mut complained) = (Vec::new(), Vec::new());
        let limit = MAX_OUTPUT as u64 + 1;
        let (mut out, mut err) = ((&mut out).take(limit), (&mut err).take(limit));
        let _ = tokio::join!(out.read_to_end(&mut said), err.read_to_end(&mut complained));
        (said, complained)
    };
    let mut timed_out = false;
    let mut too_big = false;
    let (said, complained) = match tokio::time::timeout(timeout, reading).await {
        Ok((said, complained)) => {
            too_big = said.len() > MAX_OUTPUT || complained.len() > MAX_OUTPUT;
            (said, complained)
        }
        Err(_) => {
            timed_out = true;
            (Vec::new(), Vec::new())
        }
    };
    if timed_out || too_big {
        let _ = child.kill().await;
    }
    let status = child.wait().await;
    let code = match status {
        Ok(status) if !(timed_out || too_big) => i64::from(status.code().unwrap_or(1)),
        _ => 1,
    };
    // Node reports a program that was stopped for saying too much as stopped, as well as too big.
    Run {
        code,
        stdout: String::from_utf8_lossy(&said).into_owned(),
        stderr: String::from_utf8_lossy(&complained).into_owned(),
        missing: false,
        timed_out: timed_out || too_big,
        too_big,
    }
}
