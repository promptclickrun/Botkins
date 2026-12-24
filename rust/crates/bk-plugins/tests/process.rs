//! `runHookProcess` of `plugin-runtime.mjs` against what Node answers, with real shell commands, and what a time-out must stop.

#![cfg(unix)]

mod common;

use std::path::PathBuf;
use std::time::{Duration, Instant};

use bk_base::json::Json;
use bk_base::{Value, js, json};
use bk_plugins::process::{HookOptions, run_hook_process};
use common::{expand_deep, golden, same, shrink};

fn redact(text: &str) -> String {
    text.split("SECRET").collect::<Vec<_>>().join("[redacted]")
}

fn options<'a>(cwd: &str, timeout_ms: f64, redacting: bool) -> HookOptions<'a> {
    HookOptions {
        cwd: PathBuf::from(cwd),
        env: vec![("PATH".into(), "/usr/bin:/bin".into()), ("X".into(), "one".into()), ("Y".into(), "two words".into())],
        timeout_ms,
        redact: redacting.then_some(&redact),
        redact_overlap: if redacting { 6 } else { 0 },
    }
}

#[tokio::test]
async fn commands_end_as_node_says() {
    let golden = golden("runtime");
    for case in golden.list("processes") {
        let input = expand_deep(case.get("input").unwrap_or(&json!({})));
        let options = options(case.text("cwd").unwrap_or("/tmp"), case.number("timeoutMs").unwrap_or(5000.0), case.at("redact") == &Value::Bool(true));
        let mut got = run_hook_process(case.text("command").unwrap(), &input, &options).await.to_value();
        got.as_object_mut().unwrap().shift_remove("ms");
        // `pwd` on a system where /tmp is a link answers the real folder; both programs run in the same place.
        same(&format!("{}", case.at("command")), &shrink(got), case.at("out"));
    }
}

#[tokio::test]
async fn a_time_out_stops_what_the_command_started_too() {
    let marker = tempfile::tempdir().unwrap();
    let file = marker.path().join("late");
    let started = Instant::now();
    let command = format!("(sleep 1; touch '{}') & wait", file.display());
    let run = run_hook_process(&command, &json!({}), &options("/tmp", 150.0, false)).await;
    assert!(run.timed_out && run.output.is_none() && run.code.is_none());
    assert!(started.elapsed() < Duration::from_millis(900), "the answer comes at the limit, not when the command ends");
    tokio::time::sleep(Duration::from_millis(1600)).await;
    assert!(!file.exists(), "the command's own child was stopped with it");
}

#[tokio::test]
async fn a_command_that_ignores_the_first_signal_is_stopped_a_second_later() {
    let marker = tempfile::tempdir().unwrap();
    let file = marker.path().join("late");
    let command = format!("trap '' TERM; sleep 2.5; touch '{}'", file.display());
    let run = run_hook_process(&command, &json!({}), &options("/tmp", 100.0, false)).await;
    assert!(run.timed_out);
    tokio::time::sleep(Duration::from_millis(3800)).await;
    assert!(!file.exists(), "SIGKILL came after a second");
}

#[tokio::test]
async fn the_environment_is_only_what_is_given() {
    let mut given = options("/tmp", 5000.0, false);
    given.env = vec![("ONLY".into(), "this".into()), ("PATH".into(), "/usr/bin:/bin".into())];
    let run = run_hook_process("echo \"${ONLY}|${HOME-unset}\"", &json!({}), &given).await;
    assert_eq!(run.output.as_deref(), Some("this|unset\n"));
    assert_eq!(js::len(run.to_value().text("stderr").unwrap_or_default()), 0);
}
