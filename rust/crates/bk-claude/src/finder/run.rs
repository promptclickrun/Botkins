//! Runs a program to its end and collects what it printed (`run` in providers/cli.mjs).

use std::{path::Path, process::Stdio, time::Duration};

use bk_base::js;
use tokio::{io::AsyncReadExt, process::Command as Tokio};

use crate::{command::Env, launch};

/// What stays of a program's output: the JavaScript keeps the end of it.
const STDOUT_CAP: usize = 2_000_000;
const STDERR_CAP: usize = 200_000;

/// How a program ended.
#[derive(Debug)]
pub struct Output {
    /// The exit code; `None` when a signal ended it.
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// Why a program gave no answer.
#[derive(Debug)]
pub enum RunError {
    /// It was still running at the time limit and was killed (`ETIMEDOUT`).
    TimedOut,
    /// It could not be started, or its folder is wrong, or Windows needs Node and has none.
    Start(String),
}

/// The settings of one run.
pub struct RunOptions<'a> {
    pub timeout: Duration,
    pub env: &'a Env,
    pub cwd: Option<&'a Path>,
    pub windows: bool,
}

/// Starts `file` with `args` in exactly `options.env`, closes its input at once and waits for it to end.
pub async fn run(file: &str, args: &[&str], options: &RunOptions<'_>) -> Result<Output, RunError> {
    let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
    let system_root = options.env.get("SystemRoot").or_else(|| options.env.get("SYSTEMROOT")).map(String::as_str);
    let start = launch::cli_launch(file, &args, options.env, options.windows, system_root).map_err(RunError::Start)?;
    let mut command = std::process::Command::new(&start.file);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if start.verbatim {
            for arg in &start.args {
                command.raw_arg(arg);
            }
        } else {
            command.args(&start.args);
        }
        command.creation_flags(0x0800_0000);
    }
    #[cfg(not(windows))]
    command.args(&start.args);
    command.env_clear().envs(options.env).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(cwd) = options.cwd {
        command.current_dir(cwd);
    }
    bk_base::os::complete_environment(&mut command);
    let mut command = Tokio::from(command);
    command.kill_on_drop(true);
    let mut child = command.spawn().map_err(|error| RunError::Start(error.to_string()))?;
    let (Some(mut out), Some(mut err)) = (child.stdout.take(), child.stderr.take()) else {
        return Err(RunError::Start("no output pipe".to_owned()));
    };
    let work = async {
        let (stdout, stderr) = tokio::join!(collect(&mut out, STDOUT_CAP), collect(&mut err, STDERR_CAP));
        let status = child.wait().await;
        (stdout, stderr, status)
    };
    match tokio::time::timeout(options.timeout, work).await {
        Ok((stdout, stderr, status)) => {
            let status = status.map_err(|error| RunError::Start(error.to_string()))?;
            Ok(Output { code: status.code(), stdout, stderr })
        }
        // `kill_on_drop` ends the program when `work` is dropped here.
        Err(_) => Err(RunError::TimedOut),
    }
}

/// Reads to the end, keeping the last `cap` UTF-16 units.
async fn collect(pipe: &mut (impl AsyncReadExt + Unpin), cap: usize) -> String {
    let mut bytes: Vec<u8> = Vec::new();
    let mut chunk = vec![0u8; 32 * 1024];
    while let Ok(read) = pipe.read(&mut chunk).await {
        if read == 0 {
            break;
        }
        bytes.extend_from_slice(&chunk[..read]);
        // A character is at most three bytes per UTF-16 unit, so this keeps enough for the cut below.
        if bytes.len() > cap * 6 {
            bytes.drain(..bytes.len() - cap * 3);
        }
    }
    let text = String::from_utf8_lossy(&bytes);
    js::tail(&text, cap).to_owned()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn options(env: &Env, timeout: Duration) -> RunOptions<'_> {
        RunOptions { timeout, env, cwd: None, windows: false }
    }

    #[tokio::test]
    async fn collects_the_output_and_the_exit_code() {
        let env = Env::new();
        let answer = run("/bin/sh", &["-c", "printf out; printf err >&2; exit 3"], &options(&env, Duration::from_secs(5))).await.unwrap();
        assert_eq!((answer.code, answer.stdout.as_str(), answer.stderr.as_str()), (Some(3), "out", "err"));
    }

    #[tokio::test]
    async fn a_program_that_runs_too_long_is_killed() {
        let env = Env::new();
        let started = std::time::Instant::now();
        let failure = run("/bin/sh", &["-c", "sleep 30"], &options(&env, Duration::from_millis(200))).await;
        assert!(matches!(failure, Err(RunError::TimedOut)));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[tokio::test]
    async fn a_missing_program_does_not_start() {
        let env = Env::new();
        assert!(matches!(run("/nonexistent/claude", &[], &options(&env, Duration::from_secs(1))).await, Err(RunError::Start(_))));
    }

    #[tokio::test]
    async fn only_the_given_environment_is_passed() {
        let env: Env = [("ONLY".to_owned(), "this".to_owned())].into();
        let answer = run("/usr/bin/env", &[], &options(&env, Duration::from_secs(5))).await.unwrap();
        assert_eq!(answer.stdout.trim(), "ONLY=this");
    }
}
