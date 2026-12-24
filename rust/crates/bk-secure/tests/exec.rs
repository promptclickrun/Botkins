//! A command that is given a secret: only through its environment, only the approved program, and
//! nothing of its output comes back (`desktop/test/secure-input.test.mjs`, `secure-env-exec.mjs`).
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use bk_base::{Value, json};
use bk_credentials::secret::Secret;
use bk_secure::perform::{Signal, UsePlan, env_exec};
use bk_secure::plan::validate_env_exec;
use tokio_util::sync::CancellationToken;

const SECRET: &str = "exec-canary-secret-3d9c1f77";

struct Tree {
    _keep: tempfile::TempDir,
    dir: PathBuf,
    out: PathBuf,
}

fn tree(script: &str) -> Tree {
    let held = tempfile::tempdir().expect("a folder");
    let root = std::fs::canonicalize(held.path()).expect("a path");
    let dir = root.join("bin");
    std::fs::create_dir(&dir).expect("a folder");
    std::fs::write(dir.join("job"), script).expect("a script");
    std::fs::set_permissions(dir.join("job"), std::fs::Permissions::from_mode(0o755)).expect("a mode");
    Tree { out: root.join("out.txt"), dir, _keep: held }
}

fn plan(tree: &Tree, args: Value, timeout_ms: u64) -> (UsePlan, Vec<String>) {
    let dirs = vec![tree.dir.to_string_lossy().into_owned()];
    let spec = validate_env_exec(
        &json!({"command": tree.dir.join("job").to_string_lossy(), "args": args, "envVar": "API_TOKEN", "timeoutMs": timeout_ms}),
        Some(&dirs),
    )
    .expect("a spec");
    (UsePlan { operation: "env_exec".into(), exec: Some(spec), ..UsePlan::default() }, dirs)
}

fn values(secret: &str) -> Vec<(String, Secret)> {
    vec![("token".to_owned(), Secret::new(secret))]
}

fn signal() -> Signal {
    Signal::new(CancellationToken::new(), Duration::from_secs(20))
}

fn path_arg(path: &Path) -> Value {
    json!([path.to_string_lossy()])
}

#[tokio::test(flavor = "multi_thread")]
async fn the_secret_is_in_the_programs_environment_and_nowhere_in_what_comes_back() {
    let tree = tree("#!/bin/sh\nenv > \"$1\"\necho \"stdout $API_TOKEN\"\necho \"stderr $API_TOKEN\" >&2\nexit 0\n");
    let (plan, dirs) = plan(&tree, path_arg(&tree.out), 10_000);
    let answer = env_exec(&plan, &values(SECRET), &signal(), Some(&dirs)).await.expect("it ran");
    let said = answer.to_string();
    assert!(!said.contains(SECRET), "{said}");
    assert_eq!(answer.get("outputSuppressed"), Some(&json!(true)));
    assert_eq!(answer.get("exitCode"), Some(&json!(0)));
    let env = std::fs::read_to_string(&tree.out).expect("what it saw");
    assert!(env.contains(&format!("API_TOKEN={SECRET}")), "the program gets the secret in its environment");
    assert!(!env.contains("CARGO"), "and nothing of the host's own environment: {env}");
    let names: Vec<&str> = env.lines().filter_map(|line| line.split_once('=').map(|(name, _)| name)).collect();
    assert!(names.len() < 15, "only a short list of safe variables comes along: {names:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_secret_in_an_argument_is_refused_before_anything_runs() {
    let tree = tree("#!/bin/sh\necho ran > \"$1\"\n");
    let (mut plan, dirs) = plan(&tree, json!([tree.out.to_string_lossy(), SECRET]), 10_000);
    let refused = env_exec(&plan, &values(SECRET), &signal(), Some(&dirs)).await.expect_err("refused");
    assert_eq!(refused.message, "Secret values cannot be passed in command arguments.");
    assert!(!tree.out.exists(), "the program was not started");
    plan.exec = None;
    let none = env_exec(&plan, &values(SECRET), &signal(), Some(&dirs)).await.expect_err("no program");
    assert!(!none.message.contains(SECRET));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_program_that_was_replaced_after_approval_does_not_run() {
    let tree = tree("#!/bin/sh\necho ran > \"$1\"\n");
    let (plan, dirs) = plan(&tree, path_arg(&tree.out), 10_000);
    std::fs::write(tree.dir.join("job"), "#!/bin/sh\necho changed > \"$1\"\ncat /dev/null\n").expect("a change");
    let refused = env_exec(&plan, &values(SECRET), &signal(), Some(&dirs)).await.expect_err("refused");
    assert!(refused.message.contains("Executable identity changed"), "{}", refused.message);
    assert!(!refused.message.contains(SECRET));
    assert!(!tree.out.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failing_or_slow_program_says_how_it_ended_and_never_what_it_printed() {
    let tree = tree("#!/bin/sh\necho \"leak $API_TOKEN\" >&2\nexit 3\n");
    let (plan, dirs) = plan(&tree, json!([]), 10_000);
    let failed = env_exec(&plan, &values(SECRET), &signal(), Some(&dirs)).await.expect_err("exit 3");
    assert_eq!(failed.message, "Command exited with code 3.");
    assert!(!format!("{failed:?}").contains(SECRET));
    let slow = tree_with("#!/bin/sh\nsleep 30\n");
    let (plan, dirs) = plan_for(&slow, 1_000);
    let started = Instant::now();
    let late = env_exec(&plan, &values(SECRET), &signal(), Some(&dirs)).await.expect_err("timed out");
    assert_eq!(late.message, "Command timed out.");
    assert!(started.elapsed() < Duration::from_secs(10), "the program was stopped: {:?}", started.elapsed());
    assert_eq!(late.exec.as_ref().and_then(|exec| exec.get("timedOut")), Some(&json!(true)));
}

#[tokio::test(flavor = "multi_thread")]
async fn stopping_the_operation_stops_the_program() {
    let slow = tree_with("#!/bin/sh\nsleep 30\n");
    let (plan, dirs) = plan_for(&slow, 60_000);
    let stop = CancellationToken::new();
    let signal = Signal::new(stop.clone(), Duration::from_secs(60));
    let started = Instant::now();
    let canceller = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        stop.cancel();
    });
    let stopped = env_exec(&plan, &values(SECRET), &signal, Some(&dirs)).await.expect_err("stopped");
    canceller.await.expect("joined");
    assert_eq!(stopped.message, "Command cancelled.");
    assert!(started.elapsed() < Duration::from_secs(10));
}

fn tree_with(script: &str) -> Tree {
    tree(script)
}

fn plan_for(tree: &Tree, timeout_ms: u64) -> (UsePlan, Vec<String>) {
    plan(tree, json!([]), timeout_ms)
}
