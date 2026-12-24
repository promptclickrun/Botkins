//! The app starts the host with a pipe for its input and another for its log. When the app is
//! force-quit or crashes, both close at once, and the host and its processes still have to end.

#![cfg(unix)]

use std::{
    io::{BufRead, BufReader},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

struct Ended(Child);

impl Drop for Ended {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn a_host_ends_when_who_reads_its_log_and_holds_its_input_is_gone() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    std::fs::create_dir(&home).unwrap();
    // Nothing leaves this computer: every address but its own goes to a port nobody listens at.
    let closed = "http://127.0.0.1:9";
    let mut command = Command::new(env!("CARGO_BIN_EXE_botkins-host"));
    command.arg("--root").arg(root.path()).args(["run", "--tied", "--link-port", "0"]);
    command.env("HOME", &home).env("BOTKINS_FOLDERS_HOME", &home).env("BOTKINS_KEY_SOURCE", "file").env("BOTKINS_LINK_BIND", "127.0.0.1");
    command.env("BOTKINS_PROVIDERS", "botkins").env("BOTKINS_LOG", "info").env("NO_PROXY", "127.0.0.1,localhost");
    for name in ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"] {
        command.env(name, closed);
    }
    let mut host = Ended(command.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped()).spawn().unwrap());

    // It has started its processes once it says so.
    let mut log = BufReader::new(host.0.stderr.take().unwrap()).lines();
    assert!(log.by_ref().map_while(Result::ok).any(|line| line.contains("role=link")), "the host never started");

    // Who started it goes: the log's reader first, then the input.
    drop(log);
    drop(host.0.stdin.take());

    let until = Instant::now() + Duration::from_secs(30);
    while host.0.try_wait().unwrap().is_none() {
        assert!(Instant::now() < until, "the host is still running");
        std::thread::sleep(Duration::from_millis(100));
    }
}
