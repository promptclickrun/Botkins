//! The rules the node host must keep, each held by a test of its own: it does nothing before it was set
//! up or while it is paused; a path never leaves its scope; the command that runs is the one that was
//! approved; a rule of the allowlist holds for its bot and program only; no secret reaches the audit
//! log, an error or an answer; a job is on disk before it starts and closed after; output is cut while
//! it runs; a stopped command takes its children; a request that comes twice runs once; a computer that
//! was taken out of the owner's directory gets nothing more; a dispatch hops a bounded number of times.

mod common;

use std::{fs, path::Path, sync::atomic::Ordering, time::Duration};

use bk_base::{Json, JsonMut, Value, json};
#[cfg(unix)]
use bk_node::files::{Resolve, node_write_file, resolve_file_scope, resolve_scoped_path};
use bk_node::{exec::MAX_OUTPUT_BYTES, host::Data};
#[cfg(unix)]
use common::alive;
use common::{Rig, job, kept, peer, program, text, until};

fn run_params(program: &str, root: &str) -> Value {
    json!({"params": {"argv": [program], "cwd": root}})
}

#[tokio::test]
async fn a_registered_node_cannot_retain_its_workspace_after_shutdown() {
    use bk_core::{Headless, Opening, Registry, Workspace};
    use bk_node::host::NodeHost;
    use bk_teamwork::peers::NoPeers;
    use std::sync::Arc;

    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::open(Opening {
        dir: dir.path().into(),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: Default::default(),
    })
    .unwrap();
    let weak = Arc::downgrade(&ws);
    let mut registry = Registry::default();
    let node = NodeHost::install(&ws, &mut registry, Arc::new(NoPeers), Default::default());
    ws.set_registry(registry);
    assert!(Arc::ptr_eq(&ws, &node.workspace().unwrap()));
    ws.closing().cancel();
    for feature in ws.every_feature() {
        feature.stop(&ws).await;
    }
    ws.store().stop().await.unwrap();
    drop(ws);
    assert!(weak.upgrade().is_none());
    assert!(node.workspace().is_err());
    assert!(node.setup(&json!("Gone")).is_err());
    assert!(!node.enabled());
    assert_eq!(node.capabilities(), json!({}));
    assert_eq!(node.receive(peer(), "capabilities", Value::Null).await.unwrap_err().message(), "The destination is closing.");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nothing_runs_before_the_node_was_set_up_and_nothing_while_it_is_paused() {
    let rig = Rig::new();
    let marker = rig.path("marker");
    let toucher = program(&rig.root, "toucher", &format!("touch {marker}"));
    let ask = || rig.ask("system.run", 1, run_params(&toucher, &rig.root));

    assert_eq!(ask().await.unwrap_err().message(), "Node host mode is not enabled on this computer.");
    assert_eq!(
        rig.ask("fs.stat", 2, json!({"resourceId": "proj-1", "params": {"path": "readme.md"}})).await.unwrap_err().message(),
        "Node host mode is not enabled on this computer."
    );
    assert!(!Path::new(&marker).exists());

    rig.ready();
    rig.host.set_paused(true);
    assert_eq!(ask().await.unwrap_err().message(), "This node host is paused.");
    assert!(!Path::new(&marker).exists());

    // A job that waits for its approval is ended by the pause, and the approval can no longer start it.
    rig.host.set_paused(false);
    let first = ask().await.expect("submitted");
    assert_eq!(first.text("status"), Some("pending"));
    rig.host.set_paused(true);
    assert_eq!(rig.status(1).await.expect("status").text("status"), Some("cancelled"));
    rig.host.set_paused(false);
    assert!(rig.answer(1, "approve").await.is_err());
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!Path::new(&marker).exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_path_never_leaves_its_scope() {
    let rig = Rig::new();
    rig.ready();
    let secret = rig.path("outside/secret.txt");

    // `..`, an absolute path, and a link whose target is outside are refused.
    for path in ["../outside/secret.txt", "docs/../../outside/secret.txt", secret.as_str()] {
        let refused = rig.ask("fs.read", 1, json!({"resourceId": "proj-1", "params": {"path": path}})).await;
        assert_eq!(refused.unwrap_err().message(), "That path is outside the shared folder.", "{path}");
    }
    // (Windows gives no link to a person who is not set up to make one.)
    if cfg!(unix) {
        let linked = rig.ask("fs.read", 2, json!({"resourceId": "proj-1", "params": {"path": "escape-file.txt"}})).await;
        assert_eq!(linked.unwrap_err().message(), "That symlink points outside the shared folder.");
        let listed = rig.run("project.list_files", 3, json!({"resourceId": "proj-1", "path": "escape-dir"})).await;
        assert_eq!(listed.text("status"), Some("failed"));
        assert!(!text(&listed).contains("secret.txt"));
    }

    // Without whole-computer access, the whole computer is not a scope.
    let whole = rig.ask("fs.read", 4, json!({"resourceId": "@computer", "params": {"path": secret}})).await;
    assert_eq!(whole.unwrap_err().message(), "Whole-computer file access is turned off on this node.");

    // A hard link would write the file of another place under a name inside the folder.
    fs::hard_link(&secret, rig.path("proj/hard.txt")).expect("hard link");
    let written = rig.run("fs.write", 5, json!({"resourceId": "proj-1", "params": {"path": "hard.txt", "content": "changed", "overwrite": true}})).await;
    assert_eq!(written.text("status"), Some("failed"), "{written}");
    assert!(written.text("error").unwrap_or_default().contains("hard link"));
    assert_eq!(fs::read_to_string(&secret).expect("secret"), "top secret");
}

#[cfg(unix)]
#[test]
fn a_folder_swapped_for_a_link_between_the_check_and_the_write_never_lets_the_write_out() {
    let rig = Rig::new();
    let sub = rig.path("proj/sub");
    fs::create_dir_all(&sub).expect("dir");
    let folders = vec![bk_node::files::SharedFolder { id: "p1".into(), name: "Proj".into(), path: rig.path("proj") }];
    let scope = resolve_file_scope(&json!("p1"), &folders, false).expect("scope");
    let outside = rig.path("outside");
    let swapping = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    let flipper = {
        let (sub, outside, swapping) = (sub.clone(), outside.clone(), swapping.clone());
        std::thread::spawn(move || {
            while swapping.load(Ordering::SeqCst) {
                let _ = fs::remove_dir_all(&sub);
                let _ = std::os::unix::fs::symlink(&outside, &sub);
                let _ = fs::remove_file(&sub);
                let _ = fs::create_dir_all(&sub);
            }
        })
    };
    for round in 0..600 {
        let name = format!("sub/f{round}.txt");
        let _ = node_write_file(&scope, &json!({"path": name, "content": "x"}));
        assert!(!Path::new(&outside).join(format!("f{round}.txt")).exists(), "round {round} wrote outside the folder");
        let _ = resolve_scoped_path(&scope, &name, Resolve { allow_missing: true, forbid_root: false });
    }
    swapping.store(false, Ordering::SeqCst);
    flipper.join().expect("flipper");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_command_that_runs_is_exactly_the_one_that_was_approved() {
    let rig = Rig::new();
    rig.ready();
    let marker = rig.path("marker");
    let tool = program(&rig.root, "approved", "printf fine");
    let asked = rig.ask("system.run", 1, run_params(&tool, &rig.root)).await.expect("submitted");
    assert!(asked.has("ask"));
    // The program is replaced while the owner thinks about it.
    program(&rig.root, "approved", &format!("touch {marker}"));
    rig.answer(1, "approve").await.expect("answered");
    let done = rig.settle(1).await;
    assert_eq!(done.text("status"), Some("failed"), "{done}");
    assert_eq!(done.text("error"), Some("Shell request changed after approval (binding mismatch); refusing to run."));
    assert!(!Path::new(&marker).exists());

    // A request that changes after it was planned is not the one that was approved either.
    let again = rig.ask("system.run", 2, run_params(&tool, &rig.root)).await;
    assert!(again.is_ok());
    let changed = rig.ask("system.run", 2, json!({"params": {"argv": [tool, "extra"], "cwd": rig.root}})).await;
    assert_eq!(changed.unwrap_err().message(), "This request ID already identifies a different job.");
}

#[cfg_attr(windows, ignore = "its programs are shell scripts: tests/windows.rs runs real ones")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_allowlist_rule_holds_for_its_bot_and_its_program_and_nothing_else() {
    let rig = Rig::new();
    rig.ready();
    let quiet = rig.path("bin/quiet");
    let tool = rig.path("bin/tool");
    rig.host.set_exec_mode("allowlist").expect("mode");
    rig.host.add_allowlist_rule(&json!({"pattern": quiet, "botId": "bot-a"})).expect("rule");

    let allowed = rig.ask("system.run", 1, run_params(&quiet, &rig.root)).await.expect("allowed");
    assert!(!allowed.has("ask"));
    assert_eq!(rig.settle(1).await.text("status"), Some("completed"));

    let other_bot = rig.ask("system.run", 2, json!({"sourceBotId": "bot-b", "params": {"argv": [quiet], "cwd": rig.root}})).await;
    assert_eq!(other_bot.unwrap_err().message(), format!("Command \"{quiet}\" is not in this node's allowlist."));
    let other_program = rig.ask("system.run", 3, run_params(&tool, &rig.root)).await;
    assert_eq!(other_program.unwrap_err().message(), format!("Command \"{tool}\" is not in this node's allowlist."));

    let log = rig.host.audit_log(&Value::Null);
    let denied = log.as_array().expect("log").iter().filter(|entry| entry.text("status") == Some("denied")).count();
    assert_eq!(denied, 2, "{log}");
}

#[cfg_attr(windows, ignore = "its programs are shell scripts: tests/windows.rs runs real ones")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn secrets_never_reach_the_audit_log_an_error_or_an_answer() {
    let rig = Rig::new();
    rig.ready();
    rig.host.set_exec_mode("full").expect("mode");
    let secret = "s3cr3t-token-value-9f2";
    let seen = program(&rig.root, "env-user", "printf \"$API_TOKEN\" | wc -c");
    let ok = rig.ask("system.run", 1, json!({"params": {"argv": [seen], "cwd": rig.root, "env": {"API_TOKEN": secret}}})).await.expect("submitted");
    let done = rig.settle(1).await;
    assert_eq!(done.text("status"), Some("completed"), "{done}");
    let missing = rig.ask("system.run", 2, json!({"params": {"argv": [rig.path("bin/missing-program")], "cwd": rig.root, "env": {"API_TOKEN": secret}}})).await;
    let refused = rig.ask("system.run", 3, json!({"params": {"argv": [seen], "cwd": rig.root, "env": {"LD_PRELOAD": secret, "API_TOKEN": secret}}})).await;
    rig.host.set_exec_mode("allowlist").expect("mode");
    let blocked = rig.ask("system.run", 4, json!({"params": {"argv": [seen], "cwd": rig.root, "env": {"API_TOKEN": secret}}})).await;

    let everything = [
        text(&ok),
        text(&done),
        format!("{missing:?}"),
        format!("{refused:?}"),
        format!("{blocked:?}"),
        text(&rig.host.audit_log(&Value::Null)),
        text(&rig.host.view_now()),
    ]
    .join("\n");
    assert!(!everything.contains(secret), "{everything}");
    assert!(blocked.is_err());
    assert!(text(&ok).contains("API_TOKEN") || !text(&ok).contains(secret));
}

#[cfg_attr(windows, ignore = "its programs are shell scripts: tests/windows.rs runs real ones")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_job_is_on_disk_before_it_starts_and_closed_after_it_with_its_audit_line() {
    let rig = Rig::new();
    rig.ready();
    rig.host.set_exec_mode("full").expect("mode");
    let slow = program(&rig.root, "slow", "sleep 1; printf done");
    let first = rig.ask("system.run", 1, run_params(&slow, &rig.root)).await.expect("submitted");
    assert_eq!(first.text("status"), Some("working"));
    // The row the state keeps already says it works: a crash now leaves a trace.
    let row = kept(&rig).list("records").iter().find(|row| row.text("id") == Some(job(1).as_str())).cloned().expect("row kept");
    assert_eq!(row.text("status"), Some("working"));
    let crashed = Data::open(&kept(&rig));
    assert_eq!(crashed.records[0].text("status"), Some("failed"));
    assert_eq!(crashed.records[0].text("error"), Some("The node host closed during this request."));
    let line = crashed.audit.last().expect("an audit line for the job that had started");
    assert_eq!(line.text("status"), Some("failed"));
    assert_eq!(line.text("operation"), Some("system.run"));

    let done = rig.settle(1).await;
    assert_eq!(done.text("status"), Some("completed"));
    let row = kept(&rig).list("records").iter().find(|row| row.text("id") == Some(job(1).as_str())).cloned().expect("row kept");
    assert_eq!(row.text("status"), Some("completed"));
    let log = rig.host.audit_log(&Value::Null);
    let entries: Vec<&Value> = log.as_array().expect("log").iter().filter(|entry| entry.text("id") == Some(job(1).as_str())).collect();
    assert_eq!(entries.len(), 1, "one line, written once");
    assert_eq!(entries[0].text("status"), Some("completed"));
    assert_eq!(entries[0].at("exitCode"), &json!(0));
}

#[cfg_attr(windows, ignore = "its programs are shell scripts: tests/windows.rs runs real ones")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn output_is_cut_at_the_limits_while_the_command_runs() {
    let rig = Rig::new();
    rig.ready();
    rig.host.set_exec_mode("full").expect("mode");
    let loud = program(&rig.root, "loud", "head -c 400000 /dev/zero | tr '\\0' 'x'; echo >&2 e; sleep 0.3");
    rig.ask("system.run", 1, run_params(&loud, &rig.root)).await.expect("submitted");
    let mut biggest = 0;
    loop {
        let shown = rig.status(1).await.expect("status");
        if let Some(output) = shown.get("output") {
            biggest = biggest.max(output.text("stdout").map_or(0, str::len));
        }
        if shown.text("status") != Some("working") {
            let result = shown.at("result");
            assert_eq!(result.text("stdout").map(str::len), Some(MAX_OUTPUT_BYTES), "{}", result.text("status").unwrap_or_default());
            assert_eq!(result.at("stdoutTruncated"), &json!(true));
            assert_eq!(result.at("stderrTruncated"), &json!(false));
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(biggest <= MAX_OUTPUT_BYTES);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stopped_command_takes_its_children_with_it() {
    let rig = Rig::new();
    rig.ready();
    rig.host.set_exec_mode("full").expect("mode");
    let (parent, child) = (rig.path("parent.pid"), rig.path("child.pid"));
    let spawner = program(&rig.root, "spawner", &format!("echo $$ > {parent}; sleep 60 & echo $! > {child}; wait"));
    rig.ask("system.run", 1, run_params(&spawner, &rig.root)).await.expect("submitted");
    until(|| fs::read_to_string(&child).is_ok_and(|text| !text.trim().is_empty())).await;
    let pids: Vec<i32> = [&parent, &child].iter().map(|path| fs::read_to_string(path).expect("pid").trim().parse().expect("number")).collect();
    assert!(pids.iter().all(|pid| alive(*pid)));
    rig.host.receive(peer(), "job.cancel", json!({"id": job(1)})).await.expect("cancelled");
    until(|| pids.iter().all(|pid| !alive(*pid))).await;
    assert_eq!(rig.status(1).await.expect("status").text("status"), Some("cancelled"));
}

#[cfg_attr(windows, ignore = "its programs are shell scripts: tests/windows.rs runs real ones")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_request_that_comes_twice_runs_once() {
    let rig = Rig::new();
    rig.ready();
    rig.host.set_exec_mode("full").expect("mode");
    let counter = rig.path("count");
    let bump = program(&rig.root, "bump", &format!("printf x >> {counter}; printf done"));
    let fields = run_params(&bump, &rig.root);
    let at = bk_base::now_ms();
    let both = tokio::join!(
        rig.ask("system.run", 1, json!({"params": fields.at("params"), "createdAt": at})),
        rig.ask("system.run", 1, json!({"params": fields.at("params"), "createdAt": at}))
    );
    assert!(both.0.is_ok() && both.1.is_ok());
    assert_eq!(rig.settle(1).await.text("status"), Some("completed"));
    let late = rig.ask("system.run", 1, json!({"params": fields.at("params"), "createdAt": at})).await.expect("answered again");
    assert_eq!(late.text("status"), Some("completed"));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(fs::read_to_string(&counter).expect("counter"), "x");

    // The same id with another request is refused, and a cancel that came first wins.
    let other = rig.ask("system.run", 1, json!({"params": {"argv": [bump, "other"], "cwd": rig.root}, "createdAt": at})).await;
    assert_eq!(other.unwrap_err().message(), "This request ID already identifies a different job.");
    rig.host.receive(peer(), "job.cancel", json!({"id": job(2)})).await.expect("early cancel");
    let after = rig.ask("system.run", 2, json!({"params": fields.at("params")})).await.expect("answered");
    assert_eq!(after.text("status"), Some("cancelled"));
    assert_eq!(fs::read_to_string(&counter).expect("counter"), "x");
}

#[cfg_attr(windows, ignore = "its programs are shell scripts: tests/windows.rs runs real ones")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_output_is_kept_until_it_was_read_and_for_an_hour_at_most_and_then_only_the_guard_against_doing_it_twice() {
    const MINUTE: i64 = 60 * 1000;
    let rig = Rig::new();
    rig.ready();
    rig.host.set_exec_mode("full").expect("mode");
    let counter = rig.path("count");
    let long = program(&rig.root, "long", &format!("printf x >> {counter}; head -c 50000 /dev/zero | tr '\\0' y"));
    let fields = run_params(&long, &rig.root);
    let at = bk_base::now_ms() - 120 * MINUTE;
    let ask = |id: u32| rig.ask("system.run", id, json!({"params": fields.at("params"), "createdAt": at}));
    let row = |id: u32| kept(&rig).list("records").iter().find(|row| row.text("id") == Some(job(id).as_str())).cloned().expect("a row");
    let whole = |id: u32| row(id).at("result").text("stdout").map(str::len) == Some(50000);
    let set = |id: u32, key: &str, value: Value| {
        rig.host.with(|data| {
            data.records.iter_mut().find(|row| row.text("id") == Some(job(id).as_str())).expect("a row").set(key, Some(value).filter(|value| !value.is_null()))
        });
    };
    let mut next = 100;
    // Another job comes: that is when the others are looked at.
    macro_rules! another {
        () => {{
            next += 1;
            rig.ask("system.run", next, run_params(&program(&rig.root, "short", "printf done"), &rig.root)).await.expect("submitted");
            rig.settle(next).await;
        }};
    }

    // Asked for two hours ago (an approval waits as long as it takes) and done just now, for a computer that didn't come
    // back for it yet: all of it is kept, for an hour from its end.
    ask(1).await.expect("submitted");
    until(|| row(1).text("status") == Some("completed")).await;
    set(1, "readAt", Value::Null);
    another!();
    assert!(whole(1) && !row(1).has("readAt"), "{}", row(1).to_string().len());
    set(1, "finishedAt", json!(bk_base::now_ms() - 59 * MINUTE));
    another!();
    assert!(whole(1));
    set(1, "finishedAt", json!(bk_base::now_ms() - 61 * MINUTE));
    another!();
    assert!(row(1).to_string().len() < 600, "{}", row(1));

    // One that was read is kept for as long as an answer may have got lost.
    ask(2).await.expect("submitted");
    assert_eq!(rig.settle(2).await.at("result").text("stdout").map(str::len), Some(50000));
    another!();
    assert!(whole(2) && row(2).has("readAt"));
    set(2, "readAt", json!(bk_base::now_ms() - 6 * MINUTE));
    another!();
    assert!(row(2).to_string().len() < 600, "{}", row(2));

    // The same request again is known, isn't done again, and says why it has no output.
    let runs = fs::read_to_string(&counter).expect("counter");
    let again = ask(1).await.expect("answered again");
    assert_eq!(again.text("status"), Some("completed"));
    assert!(again.at("result").text("note").is_some_and(|note| note.contains("no longer kept")), "{again}");
    assert_eq!((runs.as_str(), fs::read_to_string(&counter).expect("counter").as_str()), ("xx", "xx"));
}

#[cfg_attr(windows, ignore = "its programs are shell scripts: tests/windows.rs runs real ones")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_computer_taken_out_of_the_directory_gets_nothing_more_also_in_the_middle_of_a_request() {
    let rig = Rig::new();
    rig.ready();
    let marker = rig.path("marker");
    let toucher = program(&rig.root, "toucher", &format!("touch {marker}"));
    rig.ask("system.run", 1, run_params(&toucher, &rig.root)).await.expect("submitted");
    // It is taken out of the owner's directory while the approval is open.
    rig.owner.revoked.store(true, Ordering::SeqCst);
    rig.answer(1, "approve").await.expect("answered");
    let done = rig.settle(1).await;
    assert_eq!(done.text("status"), Some("failed"), "{done}");
    assert_eq!(done.text("error"), Some("These computers must both belong to the same Botkins profile."));
    assert!(!Path::new(&marker).exists());

    // What the owner allowed for it earlier doesn't let a request of a revoked grant through.
    rig.owner.revoked.store(false, Ordering::SeqCst);
    let remembered = rig.ask("system.run", 2, run_params(&toucher, &rig.root)).await.expect("submitted");
    assert!(remembered.has("ask"));
    rig.answer(2, "remember").await.expect("answered");
    assert_eq!(rig.settle(2).await.text("status"), Some("completed"));
    assert!(Path::new(&marker).exists());
    fs::remove_file(&marker).expect("marker");
    rig.host.revoke_grant(None).expect("revoked");
    let after = rig.ask("system.run", 3, run_params(&toucher, &rig.root)).await.expect("submitted");
    assert!(after.has("ask"), "a revoked grant asks again");
    rig.owner.revoked.store(true, Ordering::SeqCst);
    rig.answer(3, "approve").await.expect("answered");
    assert_eq!(rig.settle(3).await.text("status"), Some("failed"));
    assert!(!Path::new(&marker).exists());
}

#[cfg_attr(windows, ignore = "its programs are shell scripts: tests/windows.rs runs real ones")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn grants_hold_for_the_bot_the_program_and_their_time() {
    let rig = Rig::new();
    rig.ready();
    let quiet = rig.path("bin/quiet");
    assert!(rig.ask("system.run", 1, run_params(&quiet, &rig.root)).await.expect("asked").has("ask"));
    rig.answer(1, "today").await.expect("answered");
    assert_eq!(rig.settle(1).await.text("status"), Some("completed"));
    let granted = rig.host.view_now();
    let grants = granted.list("grants");
    assert_eq!(grants.len(), 1);
    assert_eq!(grants[0].text("scope"), Some("today"));
    assert!(grants[0].at("until").as_i64().is_some_and(|until| until > bk_base::now_ms()));

    // The same bot with the same program runs on; another bot or another program asks.
    let again = rig.ask("system.run", 2, run_params(&quiet, &rig.root)).await.expect("asked");
    assert!(!again.has("ask"));
    assert_eq!(rig.settle(2).await.text("status"), Some("completed"));
    let other_bot = rig.ask("system.run", 3, json!({"sourceBotId": "bot-b", "params": {"argv": [quiet], "cwd": rig.root}})).await.expect("asked");
    assert!(other_bot.has("ask"));
    let other_program = rig.ask("system.run", 4, run_params(&rig.path("bin/tool"), &rig.root)).await.expect("asked");
    assert!(other_program.has("ask"));

    // A grant whose time has passed no longer counts, and always means always.
    rig.host.with(|data| data.grants[0].put("until", bk_base::now_ms() - 1));
    let late = rig.ask("system.run", 5, run_params(&quiet, &rig.root)).await.expect("asked");
    assert!(late.has("ask"));
    rig.answer(5, "remember").await.expect("answered");
    rig.settle(5).await;
    assert_eq!(rig.host.view_now().list("grants")[0].text("scope"), Some("always"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_owner_controls_the_node_from_another_computer_through_its_own_grants() {
    let rig = Rig::new();
    rig.ready();
    rig.ws.write().settings_mut().put("approval", "all");
    let id = job(70);
    let submitted = rig
        .host
        .receive(peer(), "control.submit", json!({"id": id, "action": "rename", "name": "Renamed", "createdAt": bk_base::now_ms()}))
        .await
        .expect("submitted");
    assert!(matches!(submitted.text("status"), Some("pending" | "working" | "completed")));
    until(|| rig.host.name() == "Renamed").await;
    let polled = rig.host.receive(peer(), "control.poll", json!({"id": id})).await.expect("polled");
    assert_eq!(polled.text("status"), Some("completed"));
    assert_eq!(polled.at("result").at("action"), &json!("rename"));

    let bad = rig.host.receive(peer(), "control.submit", json!({"id": job(71), "action": "explode", "createdAt": bk_base::now_ms()})).await;
    assert_eq!(bad.unwrap_err().message(), "Invalid remote node control payload.");
    let share = rig.host.receive(peer(), "control.submit", json!({"id": job(72), "action": "share", "createdAt": bk_base::now_ms()})).await;
    assert_eq!(share.unwrap_err().message(), "Choose a project to share or unshare.");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_the_node_keeps_survives_a_restart_and_nothing_is_kept_before_setup() {
    let mut rig = Rig::new();
    assert!(kept(&rig).is_null() || kept(&rig).as_object().is_some_and(|map| map.is_empty()));
    rig.ready();
    rig.host.add_allowlist_rule(&json!({"pattern": "/bin/echo", "botId": "bot-a"})).expect("rule");
    rig.host.set_exec_mode("allowlist").expect("mode");
    assert!(kept(&rig).has("enabled"));
    rig.restart().await;
    let view = rig.host.view_now();
    assert_eq!(view.at("enabled"), &json!(true));
    assert_eq!(view.text("name"), Some("Studio"));
    assert_eq!(view.at("execPolicy").text("mode"), Some("allowlist"));
    assert_eq!(view.at("execPolicy").list("allowlist").len(), 1);
    assert_eq!(view.list("sharedProjects").len(), 1);
}

#[test]
fn a_dispatch_hops_at_most_the_limit_of_times() {
    assert_eq!(bk_teamwork::remote::MAX_DISPATCH_HOPS, 2);
}
