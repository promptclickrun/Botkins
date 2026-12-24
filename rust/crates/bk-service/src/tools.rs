//! The system's own tools (`systemctl`, `launchctl`, `useradd`, `id`, `gpg`), each started without a
//! shell, behind a trait so that a test records what would have been run and never runs it.

use std::{process::Stdio, time::Duration};

use crate::BoxFuture;

/// How a tool ended.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Output {
    /// The exit status; 127 for a tool that isn't there, 1 for one that was stopped.
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

impl Output {
    pub fn ok(stdout: &str) -> Self {
        Self { code: 0, stdout: stdout.to_owned(), stderr: String::new() }
    }
}

/// Runs a tool to the end, without a shell.
pub trait Runner: Send + Sync {
    fn run<'a>(&'a self, file: &'a str, args: &'a [String], input: Option<&'a str>) -> BoxFuture<'a, Output>;
}

/// Runs `file` with these arguments.
pub async fn run(runner: &dyn Runner, file: &str, args: &[&str]) -> Output {
    let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
    runner.run(file, &args, None).await
}

/// The real tools. A tool that runs for two minutes is stopped.
pub struct System;

const LIMIT: Duration = Duration::from_secs(120);
const MOST_OUTPUT: usize = 8 * 1024 * 1024;

impl Runner for System {
    fn run<'a>(&'a self, file: &'a str, args: &'a [String], input: Option<&'a str>) -> BoxFuture<'a, Output> {
        Box::pin(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let mut command = tokio::process::Command::new(file);
            command.args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
            let mut child = match command.spawn() {
                Ok(child) => child,
                Err(error) => {
                    return Output {
                        code: if error.kind() == std::io::ErrorKind::NotFound { 127 } else { 1 },
                        stdout: String::new(),
                        stderr: error.to_string(),
                    };
                }
            };
            if let Some(mut stdin) = child.stdin.take() {
                let text = input.unwrap_or("").to_owned();
                // A tool that doesn't read its input closes it: that is not an error here.
                tokio::spawn(async move {
                    let _ = stdin.write_all(text.as_bytes()).await;
                });
            }
            let (mut out, mut err) = (child.stdout.take(), child.stderr.take());
            let read = async {
                let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
                let outs = async {
                    if let Some(out) = out.as_mut() {
                        let _ = out.take(MOST_OUTPUT as u64).read_to_end(&mut stdout).await;
                    }
                };
                let errs = async {
                    if let Some(err) = err.as_mut() {
                        let _ = err.take(MOST_OUTPUT as u64).read_to_end(&mut stderr).await;
                    }
                };
                tokio::join!(outs, errs);
                let status = child.wait().await;
                (stdout, stderr, status)
            };
            match tokio::time::timeout(LIMIT, read).await {
                Ok((stdout, stderr, status)) => Output {
                    code: status.map_or(1, |status| status.code().unwrap_or(1)),
                    stdout: String::from_utf8_lossy(&stdout).into_owned(),
                    stderr: String::from_utf8_lossy(&stderr).into_owned(),
                },
                Err(_) => Output { code: 1, stdout: String::new(), stderr: "timed out".into() },
            }
        })
    }
}
