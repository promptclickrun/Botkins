//! Running the computer's own command-line tools (`mobile/link-host/tools.mjs`): never through a
//! shell, with a time limit, an output cap and a small environment, and a failure that says only a
//! short reason. The tools here are small scripts in a temporary folder.
//!
//! The tools that are played here are shell scripts.

#![cfg(unix)]

use std::{
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_credentials::tools::{Gate, ToolKind, ToolOptions, find_shim, find_tool, inherit, parse_json, run_tool, search_dirs, tool_env};

fn script(dir: &Path, name: &str, body: &str) -> PathBuf {
    let file = dir.join(name);
    // Written by a process of its own. While this one had it open for writing, a program that another test starts would have
    // it open too for a moment, and Linux starts no file that is ("Text file busy").
    let written = std::process::Command::new("/bin/sh")
        .args(["-c", "printf '%s' \"$1\" > \"$0\" && chmod 755 \"$0\""])
        .arg(&file)
        .arg(format!("#!/bin/sh\n{body}\n"))
        .status();
    assert!(written.expect("a shell").success());
    file
}

fn args(list: &[&str]) -> Vec<String> {
    list.iter().map(|arg| (*arg).to_owned()).collect()
}

fn options() -> ToolOptions {
    ToolOptions { env: tool_env(&[], &[]), ..ToolOptions::default() }
}

#[tokio::test]
async fn a_tool_that_answers_gives_what_it_printed_and_gets_no_typed_input() {
    let dir = tempfile::tempdir().expect("a folder");
    let tool = script(dir.path(), "echo-args", "printf '%s|' \"$@\"; if read line; then echo got-input; fi");
    let out = run_tool("Tool", Some(&tool), &args(&["a b", "--c=d", "$HOME; rm -rf /"]), &options()).await.expect("runs");
    assert_eq!(out, "a b|--c=d|$HOME; rm -rf /|", "arguments arrive whole: no shell reads them, and nothing is typed in");
}

#[tokio::test]
async fn a_tool_gets_a_small_environment_and_only_the_variables_named() {
    let dir = tempfile::tempdir().expect("a folder");
    let tool = script(dir.path(), "env-names", "env | cut -d= -f1 | sort | tr '\\n' ' '");
    let mut opts = options();
    opts.env = tool_env(&[dir.path().to_path_buf()], &[("OP_SESSION".into(), "made-up-session".into())]);
    let out = run_tool("Tool", Some(&tool), &[], &opts).await.expect("runs");
    let names: Vec<&str> = out.split_whitespace().filter(|name| !matches!(*name, "PWD" | "SHLVL" | "_" | "OLDPWD")).collect();
    assert_eq!(names, ["HOME", "OP_SESSION", "PATH"]);
}

#[tokio::test]
async fn a_failure_says_a_short_reason_and_never_what_the_tool_printed() {
    let dir = tempfile::tempdir().expect("a folder");
    let tool = script(dir.path(), "fails", "echo 'the password is hunter2' >&2; echo out-hunter2; exit 3");
    let error = run_tool("1Password", Some(&tool), &[], &options()).await.expect_err("fails");
    assert_eq!((error.message(), error.kind(), error.detail()), ("1Password reported an error.", Some(ToolKind::Exit), ""));
    // The tool's error text is kept only when asked for, and cut to 2,000 units.
    let mut keep = options();
    keep.keep_error = true;
    let tool = script(dir.path(), "fails-long", "printf 'e%.0s' $(seq 1 2500) >&2; exit 1");
    let error = run_tool("Tool", Some(&tool), &[], &keep).await.expect_err("fails");
    assert_eq!(error.detail().len(), 2000);
    assert_eq!(error.message(), "Tool reported an error.");
}

#[tokio::test]
async fn a_tool_that_is_missing_slow_or_noisy_is_told_apart() {
    let dir = tempfile::tempdir().expect("a folder");
    let missing = run_tool("Bitwarden", None, &[], &options()).await.expect_err("missing");
    assert_eq!((missing.message(), missing.kind()), ("Bitwarden isn't installed.", Some(ToolKind::Missing)));
    let gone = run_tool("Bitwarden", Some(&dir.path().join("nothing")), &[], &options()).await.expect_err("missing");
    assert_eq!(gone.kind(), Some(ToolKind::Missing));
    let slow = script(dir.path(), "slow", "sleep 5");
    let mut quick = options();
    quick.timeout = Duration::from_millis(200);
    let started = std::time::Instant::now();
    let error = run_tool("Proton Pass", Some(&slow), &[], &quick).await.expect_err("times out");
    assert_eq!((error.message(), error.kind()), ("Proton Pass took too long to answer.", Some(ToolKind::Timeout)));
    assert!(started.elapsed() < Duration::from_secs(3), "the tool was stopped, not waited for");
    let noisy = script(dir.path(), "noisy", "head -c 100000 /dev/zero | tr '\\0' x");
    let mut small = options();
    small.cap = 1000;
    let error = run_tool("Tool", Some(&noisy), &[], &small).await.expect_err("too much");
    assert_eq!((error.message(), error.kind()), ("Tool sent back too much.", Some(ToolKind::Output)));
    let loud_error = script(dir.path(), "noisy-err", "head -c 100000 /dev/zero | tr '\\0' x >&2");
    assert_eq!(run_tool("Tool", Some(&loud_error), &[], &small).await.expect_err("too much").kind(), Some(ToolKind::Output));
    // Right at the cap is fine.
    let exact = script(dir.path(), "exact", "head -c 1000 /dev/zero | tr '\\0' x");
    assert_eq!(run_tool("Tool", Some(&exact), &[], &small).await.expect("runs").len(), 1000);
}

#[tokio::test]
async fn the_gate_runs_a_few_at_once_queues_a_few_and_turns_the_rest_away() {
    let gate = Arc::new(Gate::new(1, 1));
    let running = Arc::new(AtomicUsize::new(0));
    let most = Arc::new(AtomicUsize::new(0));
    let order = Arc::new(std::sync::Mutex::new(Vec::new()));
    let make = |name: &'static str| {
        let (gate, running, most, order) = (gate.clone(), running.clone(), most.clone(), order.clone());
        tokio::spawn(async move {
            gate.run("Tool", async {
                let now = running.fetch_add(1, Ordering::SeqCst) + 1;
                most.fetch_max(now, Ordering::SeqCst);
                order.lock().expect("lock").push(name);
                tokio::time::sleep(Duration::from_millis(100)).await;
                running.fetch_sub(1, Ordering::SeqCst);
            })
            .await
        })
    };
    let first = make("first");
    tokio::time::sleep(Duration::from_millis(20)).await;
    let second = make("second");
    tokio::time::sleep(Duration::from_millis(20)).await;
    let third = make("third").await.expect("joins");
    let busy = third.expect_err("no room");
    assert_eq!((busy.message(), busy.kind()), ("Your computer is busy. Try again.", Some(ToolKind::Busy)));
    first.await.expect("joins").expect("ran");
    second.await.expect("joins").expect("ran");
    assert_eq!(*order.lock().expect("lock"), ["first", "second"]);
    assert_eq!(most.load(Ordering::SeqCst), 1);
    // The places are free again.
    gate.run("Tool", async {}).await.expect("runs");
}

#[test]
fn tools_are_found_by_name_in_the_folders_given_and_only_if_they_run() {
    let dir = tempfile::tempdir().expect("a folder");
    let other = tempfile::tempdir().expect("a folder");
    script(dir.path(), "op", "true");
    std::fs::write(other.path().join("bw"), "not runnable").expect("writes");
    std::fs::write(other.path().join("bw.cmd"), "@echo off").expect("writes");
    std::fs::create_dir(other.path().join("pass-cli")).expect("makes a folder");
    let dirs = vec![other.path().to_path_buf(), dir.path().to_path_buf()];
    assert_eq!(find_tool("op", &dirs, "linux"), Some(dir.path().join("op")));
    assert_eq!(find_tool("bw", &dirs, "linux"), None, "a file that can't run isn't a tool");
    assert_eq!(find_tool("pass-cli", &dirs, "linux"), None, "a folder isn't a tool");
    assert_eq!(find_tool("op", &dirs, "win32"), None, "on Windows only .exe and .com count");
    assert_eq!(find_shim("bw", &dirs, "win32"), Some(other.path().join("bw.cmd")));
    assert_eq!(find_shim("bw", &dirs, "linux"), None);
    assert_eq!(search_dirs(Some(dirs.clone())), dirs);
    assert!(search_dirs(None).iter().any(|dir| dir == Path::new("/usr/bin")));
}

#[test]
fn the_environment_of_a_tool_holds_a_path_a_home_and_what_the_caller_names() {
    let dirs = [PathBuf::from("/tools/a"), PathBuf::from("/usr/bin"), PathBuf::from("/tools/b")];
    let env = tool_env(&dirs, &[("BW_SESSION".into(), "made-up".into()), ("PATH".into(), "/replaced".into())]);
    let get = |name: &str| env.iter().find(|(have, _)| have == name).map(|(_, value)| value.clone());
    assert_eq!(get("BW_SESSION").as_deref(), Some("made-up"));
    assert_eq!(get("PATH").as_deref(), Some("/replaced"), "the caller's own value wins");
    assert!(get("HOME").is_some());
    let plain = tool_env(&dirs, &[]);
    assert_eq!(plain.iter().find(|(name, _)| name == "PATH").map(|(_, value)| value.as_str()), Some("/tools/a:/usr/bin:/tools/b:/bin"));
    assert!(inherit(&["BOTKINS_NO_SUCH_PREFIX_"]).is_empty());
    assert!(inherit(&["PATH"]).iter().all(|(name, _)| name.starts_with("PATH")));
}

#[test]
fn json_from_a_tool_or_a_sentence_that_says_it_was_not() {
    assert_eq!(parse_json("1Password", "[1,2]").expect("JSON")[1], 2);
    assert_eq!(parse_json("1Password", "oops hunter2").expect_err("not JSON").message(), "1Password sent back something unexpected.");
}
