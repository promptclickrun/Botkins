//! The stand-in for the `claude` program (`tests/fixtures/claude-stand-in.sh`, or `.cjs` on Windows), and what a run of
//! it is given.
#![allow(dead_code)]

use std::path::{Path, PathBuf};

use bk_claude::command::Env;
use bk_claude_artifacts::RunRequest;
use tokio_util::sync::CancellationToken;

/// The program on Windows: a `.cmd` as npm writes one, and the script it names beside it.
#[cfg(windows)]
pub fn install(dir: &Path) -> PathBuf {
    let package = dir.join("node_modules").join("claude-stand-in");
    std::fs::create_dir_all(&package).expect("a package");
    std::fs::copy(format!("{}/tests/fixtures/claude-stand-in.cjs", env!("CARGO_MANIFEST_DIR")), package.join("cli.js")).expect("the stand-in");
    let binary = dir.join("claude.cmd");
    std::fs::write(&binary, "@node \"%~dp0\\node_modules\\claude-stand-in\\cli.js\" %*\r\n").expect("a program");
    binary
}

/// The program, copied into `dir` and made runnable.
#[cfg(not(windows))]
pub fn install(dir: &Path) -> PathBuf {
    let binary = dir.join("claude");
    std::fs::copy(format!("{}/tests/fixtures/claude-stand-in.sh", env!("CARGO_MANIFEST_DIR")), &binary).expect("the stand-in");
    #[cfg(unix)]
    std::os::unix::fs::PermissionsExt::set_mode(&mut std::fs::metadata(&binary).expect("its mode").permissions(), 0o755);
    #[cfg(unix)]
    std::fs::set_permissions(&binary, std::os::unix::fs::PermissionsExt::from_mode(0o755)).expect("made runnable");
    binary
}

/// What one scripted run is given: a folder with the staged page, the script and the file that records what the program was told.
pub struct Rig {
    pub cwd: PathBuf,
    pub log: PathBuf,
    pub helper: PathBuf,
    pub request: RunRequest,
}

/// Writes the script (with `$CWD` filled in) and gives the request for it.
pub fn rig(dir: &Path, binary: &Path, name: &str, lines: &[String]) -> Rig {
    let cwd = dir.join(format!("cwd-{name}"));
    std::fs::create_dir_all(&cwd).expect("a folder");
    std::fs::write(cwd.join("artifact.html"), "<p>staged</p>").expect("the page");
    let scenario = dir.join(format!("scenario-{name}.txt"));
    // The lines that name the folder are JSON, where a backslash is written twice.
    let cwd_text = cwd.to_string_lossy().replace('\\', "\\\\");
    std::fs::write(&scenario, lines.iter().map(|line| line.replace("$CWD", &cwd_text)).collect::<Vec<_>>().join("\n") + "\n").expect("the script");
    let log = dir.join(format!("log-{name}.txt"));
    std::fs::write(&log, "").expect("the log");
    let helper = dir.join(format!("helper-{name}"));
    let mut env = Env::new();
    env.insert("PATH".into(), std::env::var("PATH").unwrap_or_default());
    env.insert("SCEN".into(), scenario.to_string_lossy().into_owned());
    env.insert("LOG".into(), log.to_string_lossy().into_owned());
    env.insert("HELPER_PID".into(), helper.to_string_lossy().into_owned());
    let request = RunRequest {
        binary: binary.to_string_lossy().into_owned(),
        args: vec!["-p".into()],
        env,
        cwd: cwd.clone(),
        prompt: "PROMPT".into(),
        timeout_ms: 20_000,
        operation: None,
        require_private_update: false,
        expected_url: None,
        cancel: CancellationToken::new(),
    };
    Rig { cwd, log, helper, request }
}

/// Whether a process is still there.
#[cfg(unix)]
pub fn alive(pid: i32) -> bool {
    // SAFETY: signal 0 only asks whether the process exists.
    unsafe { libc::kill(pid, 0) == 0 }
}
