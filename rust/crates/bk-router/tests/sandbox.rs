//! The throwaway worktree of a Cascade draft and the diffs of a turn, in real git folders
//! (desktop/test/router-one-root.test.mjs).

mod common;

use std::path::{Path, PathBuf};

use bk_router::sandbox::{apply_sandbox, create_sandbox, diff_trees, is_secret_path, remove_sandbox, snapshot};
#[cfg(unix)]
use bk_router::sandbox::{keep_sandbox, sweep_router_sandboxes};
use common::flow::git;

const FIXED: &str = "export const add = (a, b) => a + b;\n";

/// A git folder with one commit, and a data folder beside it.
fn repo() -> (tempfile::TempDir, PathBuf, PathBuf) {
    let root = tempfile::tempdir().expect("a temporary folder");
    let dir = root.path().join("project");
    let data = root.path().join("data");
    std::fs::create_dir_all(&dir).expect("the project");
    std::fs::create_dir_all(&data).expect("the data folder");
    git(&dir, &["init", "-q", "-b", "main"]);
    std::fs::write(dir.join("app.js"), "export const add = (a, b) => a - b;\n").expect("a file");
    git(&dir, &["add", "-A"]);
    git(&dir, &["commit", "-q", "-m", "first"]);
    (root, dir, data)
}

fn read(path: &Path) -> String {
    std::fs::read_to_string(path).expect("a file")
}

#[tokio::test]
async fn a_copy_of_the_folder_as_it_is_is_applied_only_when_asked_and_removed_after() {
    let (_root, dir, data) = repo();
    std::fs::write(dir.join("app.js"), "export const add = (a, b) => a - b; // wip\n").unwrap();
    std::fs::write(dir.join("notes.txt"), "untracked\n").unwrap();
    let scratch = data.join("scratch");
    let before = snapshot(&dir, &scratch).await.expect("a snapshot");
    let sandbox = create_sandbox(&dir, &data, "run-1").await.expect("a sandbox");
    assert!(sandbox.path.starts_with(data.join("worktrees")), "under Botkins' data folder, never /tmp's");
    assert_eq!(read(&sandbox.path.join("app.js")), "export const add = (a, b) => a - b; // wip\n", "the uncommitted edit is carried");
    assert_eq!(read(&sandbox.path.join("notes.txt")), "untracked\n", "the untracked file is carried");
    std::fs::write(sandbox.path.join("app.js"), FIXED).unwrap();
    std::fs::write(sandbox.path.join("app.test.js"), "test\n").unwrap();
    // The chat's folder is untouched while the sandbox changes.
    assert_eq!(read(&dir.join("app.js")), "export const add = (a, b) => a - b; // wip\n");
    assert!(!dir.join("app.test.js").exists());
    assert_eq!(snapshot(&dir, &scratch).await.as_deref(), Some(before.as_str()), "the folder's tree didn't change");
    assert!(!git(&dir, &["status", "--porcelain"]).contains("app.test.js"), "nor its index");

    let applied = apply_sandbox(&sandbox, &data, || true).await;
    assert!(applied.applied && !applied.partial && applied.files == 2 && applied.error.is_none(), "{applied:?}");
    assert_eq!(read(&dir.join("app.js")), FIXED);
    assert_eq!(read(&dir.join("app.test.js")), "test\n");
    remove_sandbox(&sandbox).await;
    assert!(!sandbox.path.exists());
    assert!(!git(&dir, &["worktree", "list"]).contains("router-run-1"), "pruned");
    let after = snapshot(&dir, &scratch).await.expect("a snapshot");
    assert!(diff_trees(&dir, &before, &after, false, false).await.expect("a diff").contains("+export const add = (a, b) => a + b;"));

    // Not a repository: no sandbox, no snapshot, no crash.
    let plain = tempfile::tempdir().unwrap();
    assert!(create_sandbox(plain.path(), &data, "run-2").await.is_none());
    assert!(snapshot(plain.path(), &scratch).await.is_none());
}

#[tokio::test]
async fn nothing_is_applied_when_the_turn_is_no_longer_live() {
    let (_root, dir, data) = repo();
    let sandbox = create_sandbox(&dir, &data, "run-1").await.expect("a sandbox");
    std::fs::write(sandbox.path.join("app.js"), FIXED).unwrap();
    let applied = apply_sandbox(&sandbox, &data, || false).await;
    assert!(!applied.applied, "{applied:?}");
    assert_eq!(read(&dir.join("app.js")), "export const add = (a, b) => a - b;\n");
    remove_sandbox(&sandbox).await;
}

#[tokio::test]
async fn the_repositorys_own_programs_never_run_and_secrets_are_withheld() {
    let (_root, dir, data) = repo();
    let marker = data.join("textconv-ran");
    std::fs::write(dir.join(".gitattributes"), "*.js diff=up\n").unwrap();
    git(&dir, &["config", "diff.up.textconv", &format!("sh -c 'touch {}; cat \"$0\"'", marker.display())]);
    git(&dir, &["add", "-A"]);
    git(&dir, &["commit", "-q", "-m", "attrs"]);
    let scratch = data.join("scratch");
    let before = snapshot(&dir, &scratch).await.expect("a snapshot");
    std::fs::write(dir.join("app.js"), FIXED).unwrap();
    std::fs::write(dir.join(".env"), "API_KEY=sk-live-123\n").unwrap();
    let after = snapshot(&dir, &scratch).await.expect("a snapshot");
    let diff = diff_trees(&dir, &before, &after, false, true).await.expect("a diff");
    assert!(!marker.exists(), "the repository's textconv program did not run");
    assert!(diff.contains("+export const add = (a, b) => a + b;"), "{diff}");
    assert!(diff.contains("\".env\": changed; contents withheld"), "{diff}");
    assert!(!diff.contains("sk-live-123"), "a secret in a new file never reaches a critic");
    assert!(is_secret_path("config/id_ed25519") && is_secret_path("a/b/server.pem") && !is_secret_path("src/env.ts"));
}

#[cfg(unix)]
#[tokio::test]
async fn a_folder_reached_through_a_symlink_maps_and_old_worktrees_are_swept_but_kept_work_is_not() {
    let (root, dir, data) = repo();
    let link = root.path().join("link");
    std::os::unix::fs::symlink(&dir, &link).unwrap();
    let sandbox = create_sandbox(&link, &data, "run-sym").await.expect("a sandbox");
    assert_eq!(sandbox.folder, sandbox.path, "the folder maps to the same place in the worktree");
    let kept = create_sandbox(&dir, &data, "run-kept").await.expect("a sandbox");
    keep_sandbox(&kept, "kept for the test").await;
    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
    // A worktree a closed app left behind is swept and pruned; the one that holds work to keep is not, however old.
    sweep_router_sandboxes(&data, 0).await;
    assert!(!sandbox.path.exists());
    assert!(!git(&dir, &["worktree", "list"]).contains("router-run-sym"));
    assert!(kept.path.exists(), "kept work survives the sweep");
}
