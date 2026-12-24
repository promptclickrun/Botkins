//! The git side of a routed turn: snapshots of the folder, the exact diff of a turn, and the
//! throwaway worktree a Cascade draft that may write works in.
//!
//! Follows desktop/desktop/router-sandbox.mjs. Git runs with the repository's own programs off
//! (`bk_projects::git::safe`, its environment and filter overrides). This file starts git itself,
//! because the patch it applies goes in on git's standard input and comes out as its exact bytes.

use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        LazyLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use bk_base::{Value, js, time};
use bk_projects::git::{ENV, filter_overrides, safe};
use indexmap::IndexSet;
use regex::Regex;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
};

const TIMEOUT: Duration = Duration::from_secs(60);
/// The most a git command may print. Past it the command fails (code [`OVERFLOW`]): output is never cut short silently.
const MAX_BUFFER: usize = 32 * 1024 * 1024;
/// The code of a git command that printed more than [`MAX_BUFFER`].
pub const OVERFLOW: i32 = -2;

/// What a git command printed and how it ended. It never fails as a call: `code` is -1 when git
/// could not run or timed out, and [`OVERFLOW`] when it printed too much.
#[derive(Clone, Debug, Default)]
pub struct Git {
    pub code: i32,
    pub stdout: Vec<u8>,
    pub stderr: String,
}

impl Git {
    pub fn ok(&self) -> bool {
        self.code == 0
    }
    /// What it printed, as UTF-8 text.
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }
    fn failed(why: impl Into<String>) -> Self {
        Self { code: -1, stdout: Vec::new(), stderr: why.into() }
    }
}

async fn drain<R: tokio::io::AsyncRead + Unpin>(mut stream: R, cap: usize) -> (Vec<u8>, bool) {
    let mut bytes = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => return (bytes, false),
            Ok(count) => {
                if bytes.len() + count > cap {
                    return (bytes, true);
                }
                bytes.extend_from_slice(&chunk[..count]);
            }
        }
    }
}

fn words(args: &[&str]) -> Vec<String> {
    args.iter().map(|arg| (*arg).to_owned()).collect()
}

/// Runs git in `cwd`. `input` goes to its standard input; `env` is added to its environment.
pub async fn git(cwd: &Path, args: &[String], input: Option<Vec<u8>>, env: &[(&str, String)]) -> Git {
    let overrides = filter_overrides(cwd).await;
    let mut command = Command::new("git");
    command.arg("-C").arg(cwd).args(safe()).args(overrides).args(args);
    for (name, value) in ENV {
        command.env(name, value);
    }
    for (name, value) in env {
        command.env(name, value);
    }
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return Git::failed(error.to_string()),
    };
    let (Some(mut stdin), Some(out), Some(err)) = (child.stdin.take(), child.stdout.take(), child.stderr.take()) else {
        return Git::failed("git did not start");
    };
    let feed = async move {
        if let Some(input) = input {
            let _ = stdin.write_all(&input).await;
        }
        let _ = stdin.shutdown().await;
    };
    let work = async {
        let (_, (stdout, over_out), (stderr, _)) = tokio::join!(feed, drain(out, MAX_BUFFER), drain(err, MAX_BUFFER));
        if over_out {
            let _ = child.start_kill();
        }
        let status = child.wait().await.ok();
        (stdout, stderr, over_out, status)
    };
    match tokio::time::timeout(TIMEOUT, work).await {
        Ok((_, _, true, _)) => Git { code: OVERFLOW, stdout: Vec::new(), stderr: format!("git printed more than {MAX_BUFFER} bytes") },
        Ok((stdout, stderr, false, status)) => {
            Git { code: status.and_then(|status| status.code()).unwrap_or(-1), stdout, stderr: String::from_utf8_lossy(&stderr).into_owned() }
        }
        Err(_) => Git::failed("git timed out"),
    }
}

async fn run(cwd: &Path, args: &[&str]) -> Git {
    git(cwd, &words(args), None, &[]).await
}

/// The top of the git work tree `dir` is in, or none when it isn't in one (or git is missing).
pub async fn repo_root(dir: &Path) -> Option<PathBuf> {
    if dir.as_os_str().is_empty() || !dir.exists() {
        return None;
    }
    let found = run(dir, &["rev-parse", "--show-toplevel"]).await;
    let top = js::trim(&found.text()).to_owned();
    (found.ok() && !top.is_empty()).then(|| PathBuf::from(top))
}

static COUNTER: AtomicU64 = AtomicU64::new(0);

/// The folder as it is now, as a git tree id (tracked and untracked files; ignored ones left out), or
/// none when it isn't a repository. A throwaway index in `scratch` is used, so the repository's own
/// index is never touched.
pub async fn snapshot(dir: &Path, scratch: &Path) -> Option<String> {
    let root = repo_root(dir).await?;
    tokio::fs::create_dir_all(scratch).await.ok()?;
    let index = scratch.join(format!("index-{}-{}-{}", std::process::id(), time::now_ms(), COUNTER.fetch_add(1, Ordering::Relaxed)));
    let env = [("GIT_INDEX_FILE", index.to_string_lossy().into_owned())];
    let tree = async {
        let head = run(&root, &["rev-parse", "--verify", "-q", "HEAD"]).await;
        if head.ok() {
            git(&root, &words(&["read-tree", "HEAD"]), None, &env).await;
        }
        if !git(&root, &words(&["add", "-A", "--", "."]), None, &env).await.ok() {
            return None;
        }
        let tree = git(&root, &words(&["write-tree"]), None, &env).await;
        let id = js::trim(&tree.text()).to_owned();
        (tree.ok() && !id.is_empty()).then_some(id)
    }
    .await;
    let _ = tokio::fs::remove_file(&index).await;
    tree
}

/// Anything that looks like a secret: keys, env files, credentials. `.` is written as JavaScript has it.
static SECRET_PATH: LazyLock<Regex> = LazyLock::new(|| {
    let any = "[^\\n\\r\\x{2028}\\x{2029}]";
    Regex::new(&format!(
        "(?:^|/)(?:\\.env(?:\\.{any}*)?|\\.npmrc|\\.pypirc|\\.netrc|\\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)(?:\\.pub)?|credentials(?:\\.json)?|secrets?\\.(?:json|ya?ml|toml)|{any}*\\.(?:pem|key|p12|pfx|keystore|jks))$"
    ))
    .expect("a fixed pattern")
});

/// Files whose contents never go to another model (a critic or the judge): keys, env files, credentials.
pub fn is_secret_path(path: &str) -> bool {
    SECRET_PATH.is_match(&path.to_ascii_lowercase())
}

/// One change between two trees: its status and the path (or, for a rename or a copy, the two).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Change {
    pub status: String,
    pub paths: Vec<String>,
}

fn status_ok(status: &str) -> bool {
    let mut chars = status.chars();
    match chars.next() {
        Some('A' | 'M' | 'D' | 'T' | 'U') => chars.next().is_none(),
        Some('R' | 'C') => {
            let digits = chars.as_str();
            digits.len() <= 3 && digits.bytes().all(|b| b.is_ascii_digit())
        }
        _ => false,
    }
}

/// The changes between two trees as git reports them in NUL-delimited metadata (paths never quoted),
/// with rename and copy detection on. None when git fails or the metadata isn't complete and well
/// formed (the caller then fails closed).
pub async fn changed_paths(dir: &Path, from: &str, to: &str) -> Option<Vec<Change>> {
    let args = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-z", "--name-status", "-M", "-C", "--find-copies-harder", from, to];
    let r = run(dir, &args).await;
    if !r.ok() {
        return None;
    }
    let text = r.text();
    let mut parts: Vec<&str> = text.split('\0').collect();
    if parts.last() != Some(&"") {
        return None;
    }
    if parts.len() == 1 {
        return Some(Vec::new());
    }
    parts.pop();
    let mut out = Vec::new();
    let mut i = 0;
    while i < parts.len() {
        let status = parts[i];
        i += 1;
        if !status_ok(status) {
            return None;
        }
        let n = if status.starts_with(['R', 'C']) { 2 } else { 1 };
        let paths: Vec<String> = parts.iter().skip(i).take(n).map(|p| (*p).to_owned()).collect();
        if paths.len() != n || paths.iter().any(String::is_empty) {
            return None;
        }
        i += n;
        out.push(Change { status: status.to_owned(), paths });
    }
    Some(out)
}

/// The diff between two trees of `dir`'s repository (binary when asked). "" when there is no change;
/// none when git failed or printed too much (never a partial diff). The repository's own diff
/// programs never run.
///
/// With `withhold` (what critics and the judge read): which files may be shown is decided from git's
/// NUL-delimited metadata first. A secret-looking file, and any file a rename or copy ties to one, is
/// named but its contents never leave git. Any metadata git can't give in full makes the whole diff
/// none (fail closed).
pub async fn diff_trees(dir: &Path, from: &str, to: &str, binary: bool, withhold: bool) -> Option<String> {
    if from.is_empty() || to.is_empty() || from == to {
        return Some(String::new());
    }
    let mut base = words(&["diff", "--no-color", "--no-ext-diff", "--no-textconv"]);
    if binary {
        base.push("--binary".into());
    }
    if !withhold {
        let mut args = base;
        args.extend([from.to_owned(), to.to_owned()]);
        let r = git(dir, &args, None, &[]).await;
        return r.ok().then(|| r.text());
    }
    let changes = changed_paths(dir, from, to).await?;
    let mut withheld: IndexSet<String> = IndexSet::new();
    for change in &changes {
        if change.paths.iter().any(|p| is_secret_path(p)) {
            withheld.extend(change.paths.iter().cloned());
        }
    }
    // The paths that really changed: a copy's source is unchanged (only its new copy is), unless another entry changes it.
    let mut changed: IndexSet<String> = IndexSet::new();
    for change in &changes {
        if change.status.starts_with('C') {
            changed.insert(change.paths[1].clone());
        } else {
            changed.extend(change.paths.iter().cloned());
        }
    }
    let allowed: Vec<String> = changed.into_iter().filter(|p| !withheld.contains(p)).collect();
    let mut patch = String::new();
    // Renames off: each allowed path stands alone, so a withheld file's contents can't come in as a rename's source.
    // Pathspecs are literal (GIT_LITERAL_PATHSPECS); in chunks, to stay under argument limits.
    for chunk in allowed.chunks(200) {
        let mut names = base.clone();
        names.extend(words(&["--no-renames", "-z", "--name-only", from, to, "--"]));
        names.extend(chunk.iter().cloned());
        let named = git(dir, &names, None, &[]).await;
        if !named.ok() {
            return None;
        }
        let text = named.text();
        let listed: IndexSet<&str> = text.split('\0').filter(|p| !p.is_empty()).collect();
        let count = text.split('\0').filter(|p| !p.is_empty()).count();
        if listed.len() != chunk.len() || count != listed.len() || listed.iter().any(|p| !chunk.iter().any(|c| c == p) || withheld.contains(*p)) {
            return None;
        }
        let mut args = base.clone();
        args.extend(words(&["--no-renames", from, to, "--"]));
        args.extend(chunk.iter().cloned());
        let r = git(dir, &args, None, &[]).await;
        if !r.ok() || js::trim(&r.text()).is_empty() {
            return None;
        }
        patch.push_str(&r.text());
    }
    let mut notes: Vec<&String> = withheld.iter().collect();
    notes.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    for path in notes {
        patch.push_str(&format!("({}: changed; contents withheld, a secret-looking file)\n", js::stringify(&Value::String(path.clone()))));
    }
    Some(patch)
}

/// A throwaway worktree for one routed turn.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Sandbox {
    /// The top of the chat's repository.
    pub root: PathBuf,
    /// Where the worktree is.
    pub path: PathBuf,
    /// The tree the chat's folder was when it was made.
    pub base: String,
    /// Where the chat's folder is inside the worktree.
    pub folder: PathBuf,
}

/// The id of a sandbox as its folder is named: `[^\w.-]` is an underscore, per UTF-16 unit.
fn folder_name(id: &str) -> String {
    let mut out = String::from("router-");
    for c in id.chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-') {
            out.push(c);
        } else {
            out.extend(std::iter::repeat_n('_', c.len_utf16()));
        }
    }
    out
}

fn scratch_of(data_dir: &Path) -> PathBuf {
    data_dir.join("scratch").join("router")
}

/// A throwaway worktree for one routed turn: detached at HEAD, then reset to the chat's folder as it
/// was (uncommitted and untracked files included). Under `<data dir>/worktrees/router-<id>`. None when
/// it can't be made.
pub async fn create_sandbox(dir: &Path, data_dir: &Path, id: &str) -> Option<Sandbox> {
    let root = repo_root(dir).await?;
    let base = snapshot(&root, &scratch_of(data_dir)).await?;
    let head = run(&root, &["rev-parse", "--verify", "-q", "HEAD"]).await;
    if !head.ok() {
        return None;
    }
    let parent = data_dir.join("worktrees");
    tokio::fs::create_dir_all(&parent).await.ok()?;
    let path = parent.join(folder_name(id));
    if path.exists() {
        remove_at(Some(&root), &path).await;
    }
    let added = git(
        &root,
        &words(&["worktree", "add", "--detach", "--no-checkout"])
            .into_iter()
            .chain([path.to_string_lossy().into_owned(), js::trim(&head.text()).to_owned()])
            .collect::<Vec<_>>(),
        None,
        &[],
    )
    .await;
    if !added.ok() {
        return None;
    }
    // The chat's folder as it was, files and index both, in the worktree (git shares the object store).
    let reset = run(&path, &["read-tree", "-u", "--reset", &base]).await;
    if !reset.ok() {
        remove_at(Some(&root), &path).await;
        return None;
    }
    let rel = match (bk_base::os::realpath(&root), bk_base::os::realpath(dir)) {
        (Ok(top), Ok(inside)) => inside.strip_prefix(&top).map(Path::to_path_buf).unwrap_or_default(),
        _ => PathBuf::new(),
    };
    let folder = if rel.as_os_str().is_empty() { path.clone() } else { path.join(rel) };
    Some(Sandbox { root, path, base, folder })
}

/// What applying a sandbox did.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Applied {
    pub applied: bool,
    /// It went in, but not byte for byte: the worktree is kept with the exact draft.
    pub partial: bool,
    pub files: usize,
    pub error: Option<String>,
}

impl Applied {
    fn no(files: usize, error: impl Into<String>) -> Self {
        Self { applied: false, partial: false, files, error: Some(error.into()) }
    }
}

fn last_line_or(stderr: &str, otherwise: &str) -> String {
    let line = js::trim(stderr).split('\n').next_back().unwrap_or_default();
    js::head(if line.is_empty() { otherwise } else { line }, 300).to_owned()
}

/// Applies what changed in the sandbox since it was made to the chat's repository, all or nothing
/// (`git apply`). `live` is asked just before it goes in. Not applied, with its reason, when the
/// chat's folder changed in a way the patch no longer fits: then nothing changed.
pub async fn apply_sandbox(sandbox: &Sandbox, data_dir: &Path, live: impl Fn() -> bool) -> Applied {
    if sandbox.path.as_os_str().is_empty() || !sandbox.path.exists() {
        return Applied::no(0, "the sandbox is gone");
    }
    let Some(now) = snapshot(&sandbox.path, &scratch_of(data_dir)).await else { return Applied::no(0, "the sandbox couldn't be read") };
    if now == sandbox.base {
        return Applied { applied: true, ..Applied::default() };
    }
    // The patch stays the exact bytes git wrote, from `git diff` through both `git apply` runs: a file that isn't
    // UTF-8 must arrive byte for byte. Only git's messages are decoded.
    let d = run(&sandbox.path, &["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--binary", "--full-index", &sandbox.base, &now]).await;
    if !d.ok() {
        return Applied::no(0, "the changes couldn't be read in full");
    }
    let patch = d.stdout;
    if patch.is_empty() {
        return Applied { applied: true, ..Applied::default() };
    }
    let files = patch.split(|b| matches!(b, b'\n' | b'\r')).filter(|line| line.starts_with(b"diff --git ")).count();
    let check = git(&sandbox.root, &words(&["apply", "--check", "--binary", "--whitespace=nowarn", "-"]), Some(patch.clone()), &[]).await;
    if !check.ok() {
        return Applied::no(files, last_line_or(&check.stderr, "the patch doesn't apply"));
    }
    if !live() {
        return Applied::no(files, "the turn was stopped");
    }
    let r = git(&sandbox.root, &words(&["apply", "--binary", "--whitespace=nowarn", "-"]), Some(patch), &[]).await;
    if !r.ok() {
        return Applied::no(files, last_line_or(&r.stderr, "git apply failed"));
    }
    // Confirm byte fidelity: every changed file in the chat's folder must now hold exactly the sandbox's blob.
    match same_blobs(sandbox, &now).await {
        Ok(()) => Applied { applied: true, files, ..Applied::default() },
        Err(why) => Applied { applied: false, partial: true, files, error: Some(format!("applied, but {why}")) },
    }
}

/// Whether every file the sandbox changed now holds, in the chat's repository, exactly the sandbox's
/// bytes (deleted files gone, symlinks pointing at the same target); else a short reason.
async fn same_blobs(sandbox: &Sandbox, tree: &str) -> Result<(), String> {
    let Some(changes) = changed_paths(&sandbox.path, &sandbox.base, tree).await else { return Err("the changes couldn't be listed".into()) };
    for change in changes {
        let Some(path) = change.paths.last() else { continue };
        let from = sandbox.path.join(path);
        let to = sandbox.root.join(path);
        if change.status == "D" {
            if to.exists() {
                return Err(format!("{path} was not removed"));
            }
            continue;
        }
        let (Ok(a), Ok(b)) = (std::fs::symlink_metadata(&from), std::fs::symlink_metadata(&to)) else { return Err(format!("{path} couldn't be compared")) };
        if a.is_symlink() || b.is_symlink() {
            let same = a.is_symlink() && b.is_symlink() && matches!((std::fs::read_link(&from), std::fs::read_link(&to)), (Ok(x), Ok(y)) if x == y);
            if !same {
                return Err(format!("{path} doesn't match the draft"));
            }
        } else {
            match (std::fs::read(&from), std::fs::read(&to)) {
                (Ok(x), Ok(y)) if x == y => {}
                (Ok(_), Ok(_)) => return Err(format!("{path} doesn't match the draft byte for byte")),
                _ => return Err(format!("{path} couldn't be compared")),
            }
        }
    }
    Ok(())
}

fn keep_marker(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".keep");
    PathBuf::from(name)
}

/// Keeps a sandbox for the person to recover by hand: git locks the worktree (prune leaves it) and a
/// marker beside it tells the startup sweep to leave it. Both outlive a restart.
pub async fn keep_sandbox(sandbox: &Sandbox, reason: &str) {
    let line =
        serde_json::json!({"path": sandbox.path.to_string_lossy(), "root": sandbox.root.to_string_lossy(), "reason": reason, "at": time::iso(time::now_ms())});
    let _ = tokio::fs::write(keep_marker(&sandbox.path), format!("{}\n", js::stringify(&line))).await;
    git(
        &sandbox.root,
        &words(&["worktree", "lock", "--reason", reason]).into_iter().chain([sandbox.path.to_string_lossy().into_owned()]).collect::<Vec<_>>(),
        None,
        &[],
    )
    .await;
}

/// The reason a sandbox is kept when the caller gives none.
pub const KEEP_REASON: &str = "Botkins Router: changes kept for manual recovery";

/// Whether a sandbox was kept for the person.
pub fn is_kept(path: &Path) -> bool {
    keep_marker(path).exists()
}

async fn remove_at(root: Option<&Path>, path: &Path) {
    let here = path.to_string_lossy().into_owned();
    if let Some(root) = root {
        git(root, &words(&["worktree", "remove", "--force"]).into_iter().chain([here]).collect::<Vec<_>>(), None, &[]).await;
    }
    let _ = tokio::fs::remove_dir_all(path).await;
    if let Some(root) = root {
        run(root, &["worktree", "prune"]).await;
    }
}

/// Removes a sandbox worktree and prunes it. Never fails.
pub async fn remove_sandbox(sandbox: &Sandbox) {
    remove_at(Some(&sandbox.root), &sandbox.path).await;
}

/// Removes the throwaway worktrees a closed app left behind (`<data dir>/worktrees/router-*` older
/// than `older_than_ms`), and prunes them from their repository. Never fails.
pub async fn sweep_router_sandboxes(data_dir: &Path, older_than_ms: i64) {
    let parent = data_dir.join("worktrees");
    let Ok(mut entries) = tokio::fs::read_dir(&parent).await else { return };
    let mut names: Vec<String> = Vec::new();
    while let Ok(Some(entry)) = entries.next_entry().await {
        if let Some(name) = entry.file_name().to_str().filter(|name| name.starts_with("router-")) {
            names.push(name.to_owned());
        }
    }
    for name in names {
        let path = parent.join(&name);
        // Work kept for the person (keep_sandbox) is never swept, however old.
        if name.ends_with(".keep") || is_kept(&path) {
            continue;
        }
        let Ok(modified) = tokio::fs::metadata(&path).await.and_then(|meta| meta.modified()) else { continue };
        let age = modified.elapsed().map_or(0, |age| i64::try_from(age.as_millis()).unwrap_or(i64::MAX));
        if age < older_than_ms {
            continue;
        }
        let common = run(&path, &["rev-parse", "--path-format=absolute", "--git-common-dir"]).await;
        let root = common.ok().then(|| {
            let text = js::trim(&common.text()).to_owned();
            PathBuf::from(text.strip_suffix("/.git").or_else(|| text.strip_suffix("\\.git")).unwrap_or(&text))
        });
        remove_at(root.as_deref().filter(|root| root.exists()), &path).await;
    }
}
