//! Jobs in git worktrees, run with real git in temporary repositories (desktop/test/jobs.test.mjs).

mod common;

use std::{fs, path::Path};

use bk_base::{Json, Value, json};
use common::{World, git, repo};

fn ids(value: &Value) -> Vec<String> {
    value.as_array().expect("a list").iter().map(|id| id.as_str().expect("an id").to_owned()).collect()
}

async fn start(world: &World, project: &str, options: Value) -> Vec<String> {
    ids(&world.call("startProjectJob", vec![project.into(), options]).await.expect("jobs start"))
}

fn job(world: &World, chat: &str) -> Value {
    world.chat(chat).at("job").clone()
}

fn path_of(job: &Value) -> String {
    job.text("path").expect("a worktree").to_owned()
}

#[tokio::test(flavor = "multi_thread")]
async fn each_bots_job_gets_its_own_branch_and_worktree_then_its_prompt() {
    let root = repo(&[("README.md", "hello\n")]);
    let world = World::new(&[("b1", "Nova"), ("b2", "Orbit")]);
    let project = world.project(root.path()).await;
    let setup = world.call("projectJobSetup", vec![project.as_str().into()]).await.unwrap();
    assert_eq!(setup.at("repo"), &json!(true));
    assert_eq!(setup.at("base"), &json!("main"));
    assert_eq!(setup.at("approved"), &json!(true), "no setup commands need no yes");
    let made = start(&world, &project, json!({ "botIds": ["b1", "b2"], "prompt": "Add a greeting" })).await;
    assert_eq!(made.len(), 2);
    let sent = world.sent(2).await;
    let (a, b) = (job(&world, &made[0]), job(&world, &made[1]));
    assert_eq!(world.chat(&made[0]).text("title"), Some("Add a greeting"));
    assert_eq!(a.text("branch"), Some("botkins/add-a-greeting"));
    assert_ne!(a.text("branch"), b.text("branch"), "the second job's branch has its own name");
    assert_ne!(a.text("path"), b.text("path"));
    assert!(!path_of(&a).starts_with(&root.path().to_string_lossy().into_owned()), "the worktree is outside the repository");
    assert_eq!(git(Path::new(&path_of(&a)), &["rev-parse", "--abbrev-ref", "HEAD"]), a.text("branch").unwrap());
    assert_eq!(a.text("setup"), Some("none"));
    assert_eq!(sent.iter().map(|entry| entry.text.as_str()).collect::<Vec<_>>(), ["Add a greeting", "Add a greeting"]);
    assert_eq!(git(root.path(), &["rev-parse", "--abbrev-ref", "HEAD"]), "main");
    assert_eq!(git(root.path(), &["status", "--porcelain"]), "");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_job_is_brought_in_when_it_merges_cleanly_and_its_worktree_goes_while_its_branch_stays() {
    let root = repo(&[("README.md", "hello\n")]);
    let world = World::new(&[("b1", "Nova")]);
    let project = world.project(root.path()).await;
    let id = start(&world, &project, json!({ "botIds": ["b1"], "prompt": "Write notes" })).await.remove(0);
    world.sent(1).await;
    let made = job(&world, &id);
    let tree = path_of(&made);
    assert_eq!(world.call("projectJobStatus", vec![id.as_str().into()]).await.unwrap().at("reason"), &json!("Nothing changed yet."));
    // The bot's work: one file committed, one left uncommitted.
    fs::write(Path::new(&tree).join("notes.txt"), "one\ntwo\n").unwrap();
    git(Path::new(&tree), &["add", "notes.txt"]);
    git(Path::new(&tree), &["commit", "-q", "-m", "notes"]);
    fs::write(Path::new(&tree).join("more.txt"), "three\n").unwrap();
    let status = world.call("projectJobStatus", vec![id.as_str().into()]).await.unwrap();
    assert_eq!(status.at("ahead"), &json!(1));
    assert_eq!(status.at("behind"), &json!(0));
    assert_eq!(status.at("uncommitted"), &json!(1));
    let mut files: Vec<&str> = status.list("files").iter().filter_map(|file| file.text("path")).collect();
    files.sort_unstable();
    assert_eq!(files, ["more.txt", "notes.txt"]);
    assert_eq!(status.at("canBringIn"), &json!(true), "{}", status.at("reason"));
    let done = world.call("bringInJob", vec![id.as_str().into()]).await.unwrap();
    assert_eq!(done.at("ok"), &json!(true));
    assert_eq!(fs::read_to_string(root.path().join("notes.txt")).unwrap(), "one\ntwo\n");
    assert_eq!(fs::read_to_string(root.path().join("more.txt")).unwrap(), "three\n", "what was left uncommitted came too");
    assert_eq!(job(&world, &id).text("state"), Some("brought-in"));
    assert!(!Path::new(&tree).exists());
    assert!(!git(root.path(), &["branch", "--list", made.text("branch").unwrap()]).is_empty(), "the branch stays");
    assert_eq!(git(root.path(), &["log", "-1", "--format=%s"]), "Bring in botkins/write-notes: Write notes");
    assert!(world.refused("bringInJob", vec![id.as_str().into()]).await.contains("brought in already"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_job_that_clashes_is_not_brought_in_and_catch_up_asks_the_bot_to_merge() {
    let root = repo(&[("a.txt", "base\n")]);
    let world = World::new(&[("b1", "Nova")]);
    let project = world.project(root.path()).await;
    let id = start(&world, &project, json!({ "botIds": ["b1"], "prompt": "Change a" })).await.remove(0);
    world.sent(1).await;
    let tree = path_of(&job(&world, &id));
    fs::write(Path::new(&tree).join("a.txt"), "from the job\n").unwrap();
    git(Path::new(&tree), &["commit", "-q", "-am", "job"]);
    fs::write(root.path().join("a.txt"), "from the checkout\n").unwrap();
    git(root.path(), &["commit", "-q", "-am", "checkout"]);
    let status = world.call("projectJobStatus", vec![id.as_str().into()]).await.unwrap();
    assert_eq!(status.at("behind"), &json!(1));
    assert_eq!(status.at("conflicts"), &json!(["a.txt"]));
    assert_eq!(status.at("canBringIn"), &json!(false));
    let before = git(root.path(), &["rev-parse", "HEAD"]);
    assert_eq!(world.call("bringInJob", vec![id.as_str().into()]).await.unwrap(), json!({ "ok": false, "conflicts": ["a.txt"] }));
    assert_eq!(git(root.path(), &["rev-parse", "HEAD"]), before, "the checkout didn't change");
    assert_eq!(git(root.path(), &["status", "--porcelain"]), "");
    world.call("catchUpJob", vec![id.as_str().into()]).await.unwrap();
    let sent = world.sent(2).await;
    let last = sent.last().unwrap();
    assert!(last.text.contains("merge main into botkins/change-a"), "{}", last.text);
    assert!(last.text.contains("a.txt"));
}

#[tokio::test(flavor = "multi_thread")]
async fn bring_in_waits_for_the_checkout_to_be_on_the_branch_with_nothing_uncommitted() {
    let root = repo(&[("a.txt", "base\n")]);
    let world = World::new(&[("b1", "Nova")]);
    let project = world.project(root.path()).await;
    let id = start(&world, &project, json!({ "botIds": ["b1"], "prompt": "Add b" })).await.remove(0);
    world.sent(1).await;
    fs::write(Path::new(&path_of(&job(&world, &id))).join("b.txt"), "b\n").unwrap();
    fs::write(root.path().join("a.txt"), "edited\n").unwrap();
    let status = world.call("projectJobStatus", vec![id.as_str().into()]).await.unwrap();
    assert!(status.text("reason").unwrap().contains("aren't committed"), "{status}");
    assert!(world.refused("bringInJob", vec![id.as_str().into()]).await.contains("aren't committed"));
    git(root.path(), &["checkout", "-q", "--", "a.txt"]);
    git(root.path(), &["checkout", "-q", "-b", "other"]);
    let status = world.call("projectJobStatus", vec![id.as_str().into()]).await.unwrap();
    assert!(status.text("reason").unwrap().contains("Switch it to main"), "{status}");
}

#[tokio::test(flavor = "multi_thread")]
async fn setup_commands_run_only_once_they_were_allowed_and_only_the_list_that_was_allowed() {
    let root = repo(&[(".botkins/worktrees.json", r#"{"setup":["echo ran > setup.txt"]}"#)]);
    let world = World::new(&[("b1", "Nova")]);
    let project = world.project(root.path()).await;
    let setup = world.call("projectJobSetup", vec![project.as_str().into()]).await.unwrap();
    assert_eq!(setup.at("setup"), &json!(["echo ran > setup.txt"]));
    assert_eq!(setup.at("approved"), &json!(false));
    assert!(world.refused("startProjectJob", vec![project.as_str().into(), json!({ "botIds": ["b1"], "prompt": "Go" })]).await.contains("allow them first"));
    assert!(world.refused("approveJobSetup", vec![project.as_str().into(), Value::Null, "0000000000000000".into()]).await.contains("changed"));
    world.call("approveJobSetup", vec![project.as_str().into(), Value::Null, setup.at("hash").clone()]).await.unwrap();
    let id = start(&world, &project, json!({ "botIds": ["b1"], "prompt": "Go" })).await.remove(0);
    world.sent(1).await;
    let made = job(&world, &id);
    assert_eq!(made.text("setup"), Some("done"));
    let tree = path_of(&made);
    assert_eq!(fs::read_to_string(Path::new(&tree).join("setup.txt")).unwrap().trim(), "ran");
    // What the setup made is the setup's: not a change of the job's, and not brought in.
    assert_eq!(made.at("setupFiles"), &json!(["setup.txt"]));
    assert_eq!(world.call("projectJobStatus", vec![id.as_str().into()]).await.unwrap().at("reason"), &json!("Nothing changed yet."));
    fs::write(Path::new(&tree).join("work.txt"), "done\n").unwrap();
    let status = world.call("projectJobStatus", vec![id.as_str().into()]).await.unwrap();
    assert_eq!(status.list("files").iter().filter_map(|file| file.text("path")).collect::<Vec<_>>(), ["work.txt"]);
    assert_eq!(status.at("uncommitted"), &json!(1));
    assert_eq!(world.call("bringInJob", vec![id.as_str().into()]).await.unwrap().at("ok"), &json!(true));
    assert!(root.path().join("work.txt").exists());
    assert!(!root.path().join("setup.txt").exists());
    assert!(job(&world, &id).at("setupFiles").is_null());
    // A changed list needs a yes again.
    fs::write(root.path().join(".botkins/worktrees.json"), r#"{"setup":["echo other"]}"#).unwrap();
    assert_eq!(world.call("projectJobSetup", vec![project.as_str().into()]).await.unwrap().at("approved"), &json!(false));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_setup_command_with_quotes_reaches_the_shell_as_it_was_allowed() {
    let copy = if cfg!(windows) { r#"copy "%BOTKINS_CHECKOUT%\.env" ".env""# } else { r#"cp "$BOTKINS_CHECKOUT/.env" ".env""# };
    let root = repo(&[(".botkins/worktrees.json", &json!({ "setup": [copy] }).to_string())]);
    fs::write(root.path().join(".env"), "KEY=1\n").unwrap();
    let world = World::new(&[("b1", "Nova")]);
    let project = world.project(root.path()).await;
    let setup = world.call("projectJobSetup", vec![project.as_str().into()]).await.unwrap();
    world.call("approveJobSetup", vec![project.as_str().into(), Value::Null, setup.at("hash").clone()]).await.unwrap();
    let id = start(&world, &project, json!({ "botIds": ["b1"], "prompt": "Go" })).await.remove(0);
    world.sent(1).await;
    let made = job(&world, &id);
    assert_eq!(made.text("setup"), Some("done"), "{made}");
    assert_eq!(fs::read_to_string(Path::new(&path_of(&made)).join(".env")).unwrap(), "KEY=1\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_setup_that_fails_stops_before_the_prompt_and_start_anyway_sends_it() {
    // The commands are run by the system's own shell: `sh`, and `cmd.exe` on Windows.
    let fails = if cfg!(windows) { "echo nope>&2& exit 3" } else { "echo nope >&2; exit 3" };
    let root = repo(&[(".botkins/worktrees.json", &json!({ "setup": [fails] }).to_string())]);
    let world = World::new(&[("b1", "Nova")]);
    let project = world.project(root.path()).await;
    let setup = world.call("projectJobSetup", vec![project.as_str().into()]).await.unwrap();
    world.call("approveJobSetup", vec![project.as_str().into(), Value::Null, setup.at("hash").clone()]).await.unwrap();
    let id = start(&world, &project, json!({ "botIds": ["b1"], "prompt": "Try" })).await.remove(0);
    for _ in 0..200 {
        if job(&world, &id).text("setup") == Some("failed") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    let failed = job(&world, &id);
    assert_eq!(failed.text("setup"), Some("failed"));
    assert!(failed.text("setupError").unwrap().contains("nope"));
    assert!(world.engine.sent.lock().is_empty());
    world.call("startJobTurn", vec![id.as_str().into()]).await.unwrap();
    assert_eq!(job(&world, &id).text("setup"), Some("skipped"));
    assert_eq!(world.engine.sent.lock().len(), 1);
    assert!(world.refused("startJobTurn", vec![id.as_str().into()]).await.contains("started already"));
}

#[tokio::test(flavor = "multi_thread")]
async fn jobs_in_the_checkout_go_one_at_a_time_and_uncommitted_changes_can_come_along() {
    let root = repo(&[("a.txt", "base\n")]);
    let world = World::new(&[("b1", "Nova"), ("b2", "Orbit")]);
    let project = world.project(root.path()).await;
    let both = json!({ "botIds": ["b1", "b2"], "prompt": "Both", "where": "checkout" });
    assert!(world.refused("startProjectJob", vec![project.as_str().into(), both]).await.contains("one at a time"));
    let id = start(&world, &project, json!({ "botIds": ["b1"], "prompt": "Here", "where": "checkout" })).await.remove(0);
    assert_eq!(job(&world, &id).text("where"), Some("checkout"));
    assert!(job(&world, &id).at("branch").is_null());
    world.sent(1).await;
    fs::write(root.path().join("a.txt"), "edited in the checkout\n").unwrap();
    let carried = start(&world, &project, json!({ "botIds": ["b2"], "prompt": "Carry", "carry": true })).await.remove(0);
    assert_eq!(fs::read_to_string(Path::new(&path_of(&job(&world, &carried))).join("a.txt")).unwrap(), "edited in the checkout\n");
    assert_eq!(fs::read_to_string(root.path().join("a.txt")).unwrap(), "edited in the checkout\n", "the checkout keeps its changes");
}

#[tokio::test(flavor = "multi_thread")]
async fn removing_a_worktree_keeps_what_was_not_committed_on_the_jobs_branch() {
    let root = repo(&[("README.md", "hello\n")]);
    let world = World::new(&[("b1", "Nova")]);
    let project = world.project(root.path()).await;
    let id = start(&world, &project, json!({ "botIds": ["b1"], "prompt": "Draft" })).await.remove(0);
    world.sent(1).await;
    let made = job(&world, &id);
    let tree = path_of(&made);
    fs::write(Path::new(&tree).join("draft.txt"), "half done\n").unwrap();
    world.call("removeJobWorktree", vec![id.as_str().into()]).await.unwrap();
    assert_eq!(job(&world, &id).text("state"), Some("removed"));
    assert!(!Path::new(&tree).exists());
    assert_eq!(git(root.path(), &["show", &format!("{}:draft.txt", made.text("branch").unwrap())]), "half done");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_project_with_no_repository_cannot_have_worktree_jobs() {
    let plain = tempfile::tempdir().unwrap();
    let world = World::new(&[("b1", "Nova")]);
    let project = world.project(plain.path()).await;
    assert_eq!(world.call("projectJobSetup", vec![project.as_str().into()]).await.unwrap().at("repo"), &json!(false));
    assert!(
        world.refused("startProjectJob", vec![project.as_str().into(), json!({ "botIds": ["b1"], "prompt": "Go" })]).await.contains("not a git repository")
    );
    assert!(world.refused("startProjectJob", vec![project.as_str().into(), json!({ "botIds": [], "prompt": "Go" })]).await.contains("Choose 1 to"));
    let empty = tempfile::tempdir().unwrap();
    git(empty.path(), &["init", "-q", "-b", "main"]);
    let other = world.project(empty.path()).await;
    assert!(world.refused("startProjectJob", vec![other.into(), json!({ "botIds": ["b1"], "prompt": "Go" })]).await.contains("no commits yet"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_repositorys_own_merge_program_never_runs() {
    let root = repo(&[("a.txt", "base\n")]);
    let world = World::new(&[("b1", "Nova")]);
    let project = world.project(root.path()).await;
    let id = start(&world, &project, json!({ "botIds": ["b1"], "prompt": "Edit" })).await.remove(0);
    world.sent(1).await;
    let tree = path_of(&job(&world, &id));
    // A merge driver that would leave a mark when it runs.
    let mark = root.path().join("DRIVER_RAN");
    fs::write(root.path().join(".gitattributes"), "a.txt merge=evil\n").unwrap();
    // git runs a merge program with `sh`, on Windows too: a `\` would be lost there.
    let named = mark.to_string_lossy().replace('\\', "/");
    git(root.path(), &["config", "merge.evil.driver", &format!("touch '{named}' && false")]);
    git(root.path(), &["add", ".gitattributes"]);
    git(root.path(), &["commit", "-q", "-m", "attrs"]);
    fs::write(Path::new(&tree).join("a.txt"), "job\n").unwrap();
    git(Path::new(&tree), &["commit", "-q", "-am", "job"]);
    fs::write(root.path().join("a.txt"), "checkout\n").unwrap();
    git(root.path(), &["commit", "-q", "-am", "checkout"]);
    let status = world.call("projectJobStatus", vec![id.as_str().into()]).await.unwrap();
    assert_eq!(status.at("conflicts"), &json!(["a.txt"]));
    let _ = world.call("bringInJob", vec![id.as_str().into()]).await;
    assert!(!mark.exists(), "the merge driver ran");
}
