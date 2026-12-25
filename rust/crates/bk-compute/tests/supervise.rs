//! Real processes: this computer is its own "other machine", in a folder of its own. Nothing here
//! starts anything outside it, and nothing reaches the network.
#![cfg(unix)]

use std::{
    path::Path,
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use bk_base::{Json, Value, json};
use bk_compute::{
    Compute, Helper, Options, Request, Supervise, key,
    runner::Env,
    session::{Execution, Session},
    supervise, supervised_run,
    system::{self, Sample},
};
use tokio_util::sync::CancellationToken;

const IDLE: Sample = Sample { cores: 8.0, pressure: Some(0.0), runnable: Some(1.0), load1: None, lag: Some(0.0) };

fn helper() -> Helper {
    Helper::new(env!("CARGO_BIN_EXE_bk-exec"), Vec::new())
}

fn open(dir: &Path, sample: Sample) -> Arc<Compute> {
    let _ = tracing::subscriber::set_global_default(Notes);
    Compute::open(dir, Options { sample: Arc::new(move || sample.clone()), helper: helper(), ..Options::default() }).expect("opens")
}

async fn until(mut check: impl FnMut() -> bool) {
    // As long as a slow computer needs.
    for _ in 0..1600 {
        if check() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("condition did not settle");
}

/// What the supervisor says of looks at the processes that it could not use, from every test of this file.
static NOTES: Mutex<Vec<String>> = Mutex::new(Vec::new());

struct Notes;

impl tracing::Subscriber for Notes {
    fn enabled(&self, about: &tracing::Metadata<'_>) -> bool {
        about.target().starts_with("bk_compute")
    }
    fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        tracing::span::Id::from_u64(1)
    }
    fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
    fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
    fn event(&self, event: &tracing::Event<'_>) {
        struct Text(String);
        impl tracing::field::Visit for Text {
            fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                self.0.push_str(&format!("{}={value:?} ", field.name()));
            }
        }
        let mut text = Text(String::new());
        event.record(&mut text);
        NOTES.lock().expect("the notes").push(text.0);
    }
    fn enter(&self, _: &tracing::span::Id) {}
    fn exit(&self, _: &tracing::span::Id) {}
}

/// The computer's processes as the supervisor asks for them, and what of them belongs to `job`.
async fn look(job: &Value) -> String {
    let began = std::time::Instant::now();
    let listed = tokio::time::timeout(Duration::from_secs(20), system::processes(None)).await;
    let took = began.elapsed();
    match listed {
        Err(_) => format!("the process list took more than {took:?}"),
        Ok(Err(error)) => format!("the process list failed after {took:?}: {error}"),
        Ok(Ok(rows)) => {
            let guard = job.whole("group");
            let ours: Vec<String> = rows
                .iter()
                .filter(|row| row.group == guard || Some(row.pid) == guard || Some(row.parent) == guard)
                .map(|row| row.to_value().to_string())
                .collect();
            format!("{} processes after {took:?}, of the group {guard:?}: {ours:?}", rows.len())
        }
    }
}

/// [`until`] for the first job. A failure says what the job and the supervisor said, and how the processes looked.
async fn until_job(host: &Compute, mut check: impl FnMut(&Value) -> bool) {
    let mut early = None;
    for turn in 0..1600 {
        let job = first_job(host);
        if check(&job) {
            return;
        }
        // While the command still runs.
        if turn == 200 {
            early = Some(format!("{job}\n  {}", look(&job).await));
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let job = first_job(host);
    let now = look(&job).await;
    panic!(
        "the job did not get there.\nafter 5 s: {}\nnow: {job}\n  {now}\nthe supervisor: {:#?}",
        early.unwrap_or_default(),
        NOTES.lock().expect("the notes")
    );
}

fn first_job(host: &Compute) -> Value {
    host.view().list("jobs").first().cloned().unwrap_or(Value::Null)
}

fn alive(pid: i64) -> bool {
    // SAFETY: signal 0 only asks whether the process exists.
    unsafe { libc::kill(pid as i32, 0) == 0 }
}

fn shell(script: &str, dir: &Path, run: &str) -> Supervise {
    Supervise {
        file: "/bin/sh".into(),
        args: vec!["-c".into(), script.into()],
        cwd: Some(dir.to_path_buf()),
        request: Request { bot: Some(run.into()), run: Some(run.into()), kind: "test".into(), ..Request::default() },
        ..Supervise::default()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_command_that_hangs_is_stopped_and_nothing_of_it_is_left() {
    let dir = tempfile::tempdir().expect("a folder");
    let host = open(dir.path(), IDLE);
    let cancel = CancellationToken::new();
    let mut options = shell("sleep 12 & echo $! > child; wait", dir.path(), "hang");
    options.cancel = Some(cancel.clone());
    let done = tokio::spawn({
        let host = host.clone();
        async move { supervise(&host, options).await }
    });
    let child = dir.path().join("child");
    until_job(&host, |job| child.exists() && job.whole("descendants").unwrap_or(0) >= 1).await;
    let pid: i64 = std::fs::read_to_string(&child).expect("a pid").trim().parse().expect("a number");
    assert!(pid > 1 && alive(pid));
    // The quiet descendant stays charged to the lease until the group is drained.
    assert_eq!(first_job(&host).text("state"), Some("running"));
    cancel.cancel();
    let result = done.await.expect("a task").expect("an outcome");
    assert_eq!(result.signal.as_deref(), Some("SIGKILL"));
    until(|| !alive(pid)).await;
    let job = first_job(&host);
    assert_eq!(job.text("state"), Some("finished"));
    assert_eq!(job.whole("descendants"), Some(0));
    assert!(host.live().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_explicit_timeout_stops_the_command_even_without_output() {
    let dir = tempfile::tempdir().expect("a folder");
    let host = open(dir.path(), IDLE);
    let mut options = shell("sleep 4", dir.path(), "limit");
    options.timeout = Some(Duration::from_millis(100));
    let timed_out = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let flag = timed_out.clone();
    options.on_timeout = Some(Box::new(move || flag.store(true, std::sync::atomic::Ordering::SeqCst)));
    let started = std::time::Instant::now();
    let result = supervise(&host, options).await.expect("an outcome");
    assert_eq!(result.signal.as_deref(), Some("SIGKILL"));
    assert!(started.elapsed() < Duration::from_secs(3));
    assert!(timed_out.load(std::sync::atomic::Ordering::SeqCst));
    assert_eq!(first_job(&host).text("state"), Some("finished"));
}

#[tokio::test(flavor = "multi_thread")]
async fn megabytes_of_output_are_counted_and_only_the_tail_is_kept() {
    let dir = tempfile::tempdir().expect("a folder");
    let host = open(dir.path(), IDLE);
    let options = shell("head -c 5000000 /dev/zero | tr '\\0' x; printf 'done' >&2", dir.path(), "loud");
    let ran = supervised_run(&host, "/bin/sh", &options.args.clone(), options).await.expect("ran");
    assert_eq!(ran.outcome.code, Some(0));
    assert_eq!(ran.stdout.len(), 2_000_000);
    assert!(ran.stdout.bytes().all(|byte| byte == b'x'));
    assert_eq!(ran.stderr, "done");
    let job = first_job(&host);
    assert_eq!(job.whole("progress"), Some(5_000_004));
    assert_eq!(job.text("state"), Some("finished"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_background_lease_survives_cancellation_of_the_run_and_is_reaped() {
    let dir = tempfile::tempdir().expect("a folder");
    let host = open(dir.path(), IDLE);
    let mut options = shell("sleep 0.6", dir.path(), "bg");
    options.request.background = true;
    let done = tokio::spawn({
        let host = host.clone();
        async move { supervise(&host, options).await }
    });
    until(|| first_job(&host).text("state") == Some("detached")).await;
    host.cancel_run("bg");
    let result = done.await.expect("a task").expect("an outcome");
    assert_eq!(result.code, Some(0));
    assert_eq!(first_job(&host).text("state"), Some("finished"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_background_child_stays_attributed_after_its_shell_exits() {
    let dir = tempfile::tempdir().expect("a folder");
    let host = open(dir.path(), IDLE);
    let mut options = shell("(sleep 0.5; echo ok > ready) </dev/null >/dev/null 2>&1 &", dir.path(), "daemon");
    options.request.background = true;
    let done = tokio::spawn({
        let host = host.clone();
        async move { supervise(&host, options).await }
    });
    until(|| matches!(first_job(&host).text("state"), Some("detached" | "finished"))).await;
    host.cancel_run("daemon");
    done.await.expect("a task").expect("an outcome");
    assert_eq!(std::fs::read_to_string(dir.path().join("ready")).expect("the service ran").trim(), "ok");
    assert_eq!(first_job(&host).text("state"), Some("finished"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_before_the_command_starts_never_runs_it() {
    let dir = tempfile::tempdir().expect("a folder");
    let host = open(dir.path(), IDLE);
    let cancel = CancellationToken::new();
    cancel.cancel();
    let mut options = shell("echo ran > ran", dir.path(), "early");
    options.cancel = Some(cancel);
    let error = supervise(&host, options).await.expect_err("refused");
    assert_eq!(error.code(), Some("AbortError"));
    assert!(!dir.path().join("ran").exists());
    assert!(host.live().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_command_that_cannot_start_says_so() {
    let dir = tempfile::tempdir().expect("a folder");
    let host = open(dir.path(), IDLE);
    let options = Supervise {
        file: "/nonexistent/program".into(),
        cwd: Some(dir.path().to_path_buf()),
        request: Request { bot: Some("x".into()), ..Request::default() },
        ..Supervise::default()
    };
    let result = supervise(&host, options).await.expect("an outcome");
    assert!(result.failed);
    assert_eq!(result.code, None);
    assert_eq!(first_job(&host).text("state"), Some("finished"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_lost_guard_leaves_a_lease_that_says_so_and_does_not_hang() {
    let dir = tempfile::tempdir().expect("a folder");
    let host = open(dir.path(), IDLE);
    let options = shell("sleep 30", dir.path(), "lost");
    let done = tokio::spawn({
        let host = host.clone();
        async move { supervise(&host, options).await }
    });
    until_job(&host, |job| job.whole("group").is_some() && job.whole("descendants").unwrap_or(0) >= 1).await;
    let group = first_job(&host).whole("group").expect("a group");
    // SAFETY: the guard is a process of this test's own making.
    unsafe { libc::kill(group as i32, libc::SIGKILL) };
    let result = tokio::time::timeout(Duration::from_secs(15), done).await.expect("it does not hang").expect("a task").expect("an outcome");
    assert_eq!(result.code, None);
    let job = host.live().into_iter().next().expect("a lease still held");
    assert_eq!(job.text("state"), Some("draining"));
    assert_eq!(job.text("reason"), Some("Cleanup uncertain, waiting for surviving processes"));
    assert!(job.truthy("orphan"));
    // Nothing else may end it: the survivors are the test's to clean up.
    // SAFETY: the group's leader is gone, its number can't have been reused while the group has members.
    unsafe { libc::kill(-(group as i32), libc::SIGKILL) };
}

#[tokio::test(flavor = "multi_thread")]
async fn two_hosts_of_one_folder_share_one_budget() {
    let dir = tempfile::tempdir().expect("a folder");
    let (first, second) = (open(dir.path(), Sample { cores: 2.0, ..IDLE }), open(dir.path(), Sample { cores: 2.0, ..IDLE }));
    let mut options = shell("sleep 0.4", dir.path(), "one");
    options.request.requested = Some(1);
    let held = tokio::spawn({
        let first = first.clone();
        async move { supervise(&first, options).await }
    });
    until(|| first_job(&first).text("state") == Some("running")).await;
    let started = std::time::Instant::now();
    let waiting = tokio::spawn({
        let second = second.clone();
        let options = shell("true", dir.path(), "two");
        async move { supervise(&second, options).await }
    });
    until(|| second.view().list("jobs").iter().any(|job| job.text("state") == Some("queued"))).await;
    held.await.expect("a task").expect("an outcome");
    waiting.await.expect("a task").expect("an outcome");
    assert!(started.elapsed() >= Duration::from_millis(100));
    assert!(first.live().is_empty());
}

/// The engine's shell: the script the engine is given as `$SHELL`, run the way the engine runs it.
#[tokio::test(flavor = "multi_thread")]
async fn the_shell_of_the_engine_takes_a_lease_and_never_shows_its_token_to_the_command() {
    let dir = tempfile::tempdir().expect("a folder");
    let host = open(dir.path(), IDLE);
    let launcher = bk_compute::launch::shell_launcher(&helper(), dir.path(), Some("/bin/sh"), "/usr/bin:/bin").expect("a launcher");
    assert_eq!(launcher.file_name().and_then(|name| name.to_str()), Some("sh"));
    let session = Session::new(
        host.clone(),
        &Execution {
            dir: dir.path().to_string_lossy().into_owned(),
            bot: Some("one".into()),
            run: Some("turn".into()),
            project: None,
            chat: Some("chat".into()),
            interactive: true,
        },
    );
    let base: Env = [("PATH".to_owned(), std::env::var("PATH").unwrap_or_default())].into();
    let variables = session.variables(&base);
    assert!(variables.get("BOTKINS_EXEC_TOKEN").is_some_and(|token| token.len() == 36));
    let command = "make --version >/dev/null 2>&1; env | grep -c BOTKINS_EXEC > seen; true";
    session.note("tool-1", Some(command), false);
    let status = tokio::process::Command::new(&launcher)
        .args(["-c", command])
        .env_clear()
        .envs(&variables)
        .current_dir(dir.path())
        .stdout(Stdio::null())
        .status()
        .await
        .expect("the shell runs");
    assert!(status.success());
    // The command ran: grep found no variable of the token, so it counted none (and exited 1, which the script ignores).
    assert_eq!(std::fs::read_to_string(dir.path().join("seen")).expect("the command ran").trim(), "0");
    let job = first_job(&host);
    assert_eq!(job.text("state"), Some("finished"));
    assert_eq!(job.text("tool"), key("tool-1").as_deref());
    assert_eq!(job.text("bot"), key("one").as_deref());
    assert_eq!(job.text("run"), key("turn").as_deref());
    assert_eq!(job.text("chat"), key("chat").as_deref());
    assert!(job.yes("interactive"));
    assert!(!json!(job).to_string().contains(&variables["BOTKINS_EXEC_TOKEN"]));
    // The call was claimed: a second shell with the same command finds nothing to claim.
    assert!(host.claim(&variables["BOTKINS_EXEC_TOKEN"], command).is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn ending_a_session_stops_what_it_started_and_nothing_outlives_it() {
    let dir = tempfile::tempdir().expect("a folder");
    let host = open(dir.path(), IDLE);
    let launcher = bk_compute::launch::shell_launcher(&helper(), dir.path(), Some("/bin/sh"), "/usr/bin:/bin").expect("a launcher");
    let session = Session::new(
        host.clone(),
        &Execution {
            dir: dir.path().to_string_lossy().into_owned(),
            bot: Some("one".into()),
            run: Some("turn".into()),
            project: None,
            chat: None,
            interactive: false,
        },
    );
    let base: Env = [("PATH".to_owned(), std::env::var("PATH").unwrap_or_default())].into();
    let mut child = tokio::process::Command::new(&launcher)
        .args(["-c", "sleep 30 & echo $! > child; wait"])
        .env_clear()
        .envs(session.variables(&base))
        .current_dir(dir.path())
        .spawn()
        .expect("the shell runs");
    let file = dir.path().join("child");
    until(|| file.exists() && first_job(&host).whole("descendants").unwrap_or(0) >= 1).await;
    let pid: i64 = std::fs::read_to_string(&file).expect("a pid").trim().parse().expect("a number");
    session.end();
    let status = tokio::time::timeout(Duration::from_secs(10), child.wait()).await.expect("it ends").expect("a status");
    assert!(!status.success());
    until(|| !alive(pid)).await;
    until(|| host.live().is_empty()).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn when_the_supervisor_dies_so_does_its_command() {
    let dir = tempfile::tempdir().expect("a folder");
    let launcher = bk_compute::launch::shell_launcher(&helper(), dir.path(), Some("/bin/sh"), "/usr/bin:/bin").expect("a launcher");
    let mut shell = tokio::process::Command::new(&launcher)
        .args(["-c", "sleep 30 & echo $! > child; wait"])
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .current_dir(dir.path())
        .spawn()
        .expect("the shell runs");
    let file = dir.path().join("child");
    until(|| file.exists()).await;
    let pid: i64 = std::fs::read_to_string(&file).expect("a pid").trim().parse().expect("a number");
    assert!(alive(pid));
    shell.start_kill().expect("killed");
    shell.wait().await.expect("gone");
    until(|| !alive(pid)).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn syntax_checks_of_captured_text_share_one_run_and_forget_it() {
    let Ok(path) = std::env::var("PATH") else { return };
    if bk_compute::verify::node_program(&path, Path::new("/nonexistent")).is_none() {
        return;
    }
    let dir = tempfile::tempdir().expect("a folder");
    let host = open(dir.path(), IDLE);
    let check = |source: &str| bk_compute::verify::Check { cwd: dir.path().to_path_buf(), source: source.as_bytes().to_vec(), mode: "module".into() };
    let (a, b) = tokio::join!(host.verification.check(check("export default 1"), None), host.verification.check(check("export default 1"), None));
    assert_eq!((a.expect("a code"), b.expect("a code")), (0, 0));
    assert_ne!(host.verification.check(check("export default = ;"), None).await.expect("a code"), 0);
    assert_eq!(host.verification.pending(), 0);
    let jobs = host.view();
    assert_eq!(jobs.list("jobs").len(), 2);
    assert!(jobs.list("jobs").iter().all(|job| job.text("state") == Some("finished") && job.whole("workers") == Some(0)));
    assert!(!jobs.to_string().contains("export default"));
    let error = host.verification.check(bk_compute::verify::Check { mode: "script".into(), ..check("x") }, None).await.expect_err("refused");
    assert_eq!(error.message(), "Specify the input format.");
}

/// A command that the call "serve" of the chat "chat" left in the background, and a process of it.
async fn left_running(dir: &Path, host: &Arc<Compute>) -> (tokio::process::Child, i64) {
    let launcher = bk_compute::launch::shell_launcher(&helper(), dir, Some("/bin/sh"), "/usr/bin:/bin").expect("a launcher");
    let owner = Execution { dir: dir.to_string_lossy().into_owned(), chat: Some("chat".into()), ..Execution::default() };
    let session = Session::new(host.clone(), &owner);
    let base: Env = [("PATH".to_owned(), std::env::var("PATH").unwrap_or_default())].into();
    let command = "sleep 60 & echo $! > child; wait";
    session.note("serve", Some(command), true);
    let shell = tokio::process::Command::new(&launcher)
        .args(["-c", command])
        .env_clear()
        .envs(session.variables(&base))
        .current_dir(dir)
        .spawn()
        .expect("the shell runs");
    let file = dir.join("child");
    until(|| std::fs::read_to_string(&file).is_ok_and(|pid| pid.ends_with('\n')) && first_job(host).text("state") == Some("detached")).await;
    let pid = std::fs::read_to_string(&file).expect("a pid").trim().parse().expect("a number");
    (shell, pid)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_person_can_stop_a_command_in_the_background() {
    let dir = tempfile::tempdir().expect("a folder");
    let host = open(dir.path(), IDLE);
    let (mut shell, pid) = left_running(dir.path(), &host).await;
    assert!(host.runs("chat", "serve").await);
    // Another chat's call by the same name is another one.
    assert!(!host.runs("other", "serve").await && !host.stop_tool("other", "serve").await);
    assert!(alive(pid));
    assert!(host.stop_tool("chat", "serve").await);
    assert!(!host.runs("chat", "serve").await);
    until(|| !alive(pid)).await;
    shell.wait().await.expect("the shell ends");
}

/// A host that closes, or is killed, takes the supervisor along. What was handed off as background work goes on, and the
/// next host still knows it by the call that started it.
#[tokio::test(flavor = "multi_thread")]
async fn a_command_in_the_background_is_found_and_stopped_after_its_supervisor_is_gone() {
    let dir = tempfile::tempdir().expect("a folder");
    let first = open(dir.path(), IDLE);
    let (mut shell, pid) = left_running(dir.path(), &first).await;
    shell.start_kill().expect("killed");
    shell.wait().await.expect("gone");
    drop(first);

    let next = open(dir.path(), IDLE);
    assert!(alive(pid) && next.runs("chat", "serve").await);
    assert!(next.stop_tool("chat", "serve").await);
    until(|| !alive(pid)).await;
    assert!(next.live().is_empty());

    // One that ended while nobody watched is over as well.
    std::fs::remove_file(dir.path().join("child")).expect("the note goes");
    let (mut shell, pid) = left_running(dir.path(), &next).await;
    shell.start_kill().expect("killed");
    shell.wait().await.expect("gone");
    // SAFETY: the process was started above.
    unsafe { libc::kill(pid as i32, libc::SIGKILL) };
    for _ in 0..200 {
        if !next.runs("chat", "serve").await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("a command that is over still runs");
}
