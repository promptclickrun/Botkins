//! Running the person's own `git` with the repository's programs off, and reading what it prints
//! (the git half of desktop/projects.mjs and desktop/jobs.mjs).
//!
//! A repository's own config could otherwise run programs when Botkins reads it: fsmonitor, hooks,
//! external diff and textconv drivers, filter drivers and signing. Every call here turns them off.

use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::LazyLock,
    time::Duration,
};

use bk_base::{Error, Json, Map, Result, Value, js};
use indexmap::IndexMap;
use parking_lot::Mutex;
use tokio::{io::AsyncReadExt, process::Command};

use crate::rx::pattern;

/// The longest output git is read for.
pub const MAX_BUFFER: usize = 16 * 1024 * 1024;
/// How long a call for a project may take.
pub const QUICK: Duration = Duration::from_secs(20);
/// How long a call of a job may take, and a long one (a new worktree, a merge, a setup).
pub const JOB: Duration = Duration::from_secs(30);
pub const LONG: Duration = Duration::from_secs(10 * 60);

/// Where nothing is: the hooks folder is pointed there.
#[cfg(windows)]
pub const DEV_NULL: &str = "\\\\.\\nul";
#[cfg(not(windows))]
pub const DEV_NULL: &str = "/dev/null";

/// The options that turn off every program a repository's config could name.
pub fn safe() -> Vec<String> {
    [
        "-c",
        "core.fsmonitor=false",
        "-c",
        &format!("core.hooksPath={DEV_NULL}"),
        "-c",
        "diff.external=",
        "-c",
        "core.pager=cat",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "credential.helper=",
    ]
    .iter()
    .map(|option| (*option).to_owned())
    .collect()
}

/// The environment git is started in, besides this program's own: no locks, no pathspec magic, no
/// prompts and no pager.
pub const ENV: [(&str, &str); 4] = [("GIT_OPTIONAL_LOCKS", "0"), ("GIT_LITERAL_PATHSPECS", "1"), ("GIT_TERMINAL_PROMPT", "0"), ("GIT_PAGER", "cat")];

/// What a program printed and how it ended.
#[derive(Clone, Debug, Default)]
pub struct Ran {
    /// The exit code. None when it was killed or never started.
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    /// It printed more than was read: `stdout` holds the beginning.
    pub overflow: bool,
    pub timed_out: bool,
    /// What the system said when it could not start.
    pub spawn_error: Option<String>,
}

impl Ran {
    pub fn ok(&self) -> bool {
        self.code == Some(0) && !self.overflow
    }
}

async fn drain<R: tokio::io::AsyncRead + Unpin>(mut stream: R, cap: usize) -> (Vec<u8>, bool) {
    let mut bytes = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => return (bytes, false),
            Ok(count) => {
                let room = cap.saturating_sub(bytes.len());
                bytes.extend_from_slice(&chunk[..count.min(room)]);
                if count > room {
                    return (bytes, true);
                }
            }
        }
    }
}

/// Runs a program without a shell: its output is read up to `cap`, and it is killed after `timeout`.
/// `env` is added to what this program has.
pub async fn exec(program: &str, args: &[String], cwd: Option<&Path>, env: &[(String, String)], timeout: Duration, cap: usize) -> Ran {
    let mut command = Command::new(program);
    command.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    for (name, value) in ENV {
        command.env(name, value);
    }
    for (name, value) in env {
        command.env(name, value);
    }
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            let said = if error.kind() == std::io::ErrorKind::NotFound { "ENOENT" } else { "EACCES" };
            return Ran { spawn_error: Some(format!("spawn {program} {said}")), ..Ran::default() };
        }
    };
    let (Some(out), Some(err)) = (child.stdout.take(), child.stderr.take()) else { return Ran::default() };
    let work = async {
        let ((stdout, over_out), (stderr, over_err)) = tokio::join!(drain(out, cap), drain(err, cap));
        let overflow = over_out || over_err;
        if overflow {
            let _ = child.start_kill();
        }
        let status = child.wait().await.ok();
        (stdout, stderr, overflow, status)
    };
    match tokio::time::timeout(timeout, work).await {
        Ok((stdout, stderr, overflow, status)) => Ran {
            code: if overflow { None } else { status.and_then(|status| status.code()) },
            stdout: String::from_utf8_lossy(&stdout).into_owned(),
            stderr: String::from_utf8_lossy(&stderr).into_owned(),
            overflow,
            ..Ran::default()
        },
        // The child is killed when it is dropped, with the work that holds it.
        Err(_) => Ran { timed_out: true, ..Ran::default() },
    }
}

/// The last line of what a failure said, as the app shows it (`error.stderr || error.message`).
pub fn last_line(ran: &Ran, args: &[String]) -> String {
    let said = if !ran.stderr.is_empty() {
        ran.stderr.clone()
    } else if let Some(error) = &ran.spawn_error {
        error.clone()
    } else {
        format!("Command failed: git {}", args.join(" "))
    };
    js::trim(&said).split('\n').next_back().unwrap_or_default().to_owned()
}

async fn raw(cwd: &Path, args: &[String], timeout: Duration) -> Ran {
    exec("git", &with_cwd(cwd, args), None, &[], timeout, MAX_BUFFER).await
}

fn with_cwd(cwd: &Path, args: &[String]) -> Vec<String> {
    let mut all = vec!["-C".to_owned(), cwd.to_string_lossy().into_owned()];
    all.extend_from_slice(args);
    all
}

// ── the filter and merge drivers of a repository ────────────────────────────────────────────────

// Every git process is forked from the host's own process. A folder's answer is kept for as long as
// none of the config files git reads for it has changed (a bot writing a new driver into .git/config
// changes it). A config that includes other files is read every time, since an included file could
// change on its own.
/// The filter overrides found for a repository, by the folder asked about.
type Overrides = IndexMap<String, (String, Vec<String>)>;

static OVERRIDES: LazyLock<Mutex<Overrides>> = LazyLock::new(|| Mutex::new(IndexMap::new()));

pub fn clear_filter_overrides() {
    OVERRIDES.lock().clear();
}

fn file_stamp(path: &Path) -> String {
    use bk_base::os::MetadataExt as _;
    let Ok(meta) = bk_base::os::stat(path) else { return "-".into() };
    let modified = meta.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |since| since.as_nanos());
    format!("{}:{}:{}:{}.{}", meta.ino(), meta.size(), modified, meta.ctime(), meta.ctime_nsec())
}

pattern!(GITDIR_LINE, im, r"^gitdir:\s*(.+?)\s*$");
pattern!(INCLUDE, im, r"^\s*\[\s*include(?:If\b|\s*\])");

/// `path.resolve(dir, path)`.
pub fn resolve(dir: &Path, path: &str) -> PathBuf {
    let joined = if Path::new(path).is_absolute() { PathBuf::from(path) } else { dir.join(path) };
    lexical(&joined)
}

/// `path.resolve` without the disk: `.` and `..` steps are folded.
pub fn lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

fn home() -> PathBuf {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from).unwrap_or_default()
}

/// The config files git reads for `cwd`, stamped; None when they can't all be known without git.
pub fn config_stamp(cwd: &Path) -> Option<String> {
    if ["GIT_DIR", "GIT_CONFIG", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_COUNT"]
        .iter()
        .any(|name| std::env::var_os(name).is_some_and(|value| !value.is_empty()))
    {
        return None;
    }
    let absolute = if cwd.is_absolute() { cwd.to_path_buf() } else { std::env::current_dir().ok()?.join(cwd) };
    let mut dir = lexical(&absolute);
    let git_dir = loop {
        let dot_git = dir.join(".git");
        match std::fs::metadata(&dot_git) {
            Ok(info) if info.is_dir() => break dot_git,
            Ok(info) if info.is_file() => {
                let text = std::fs::read_to_string(&dot_git).ok()?;
                let found = GITDIR_LINE.captures(&text)?;
                break resolve(&dir, found.get(1)?.as_str());
            }
            _ => {}
        }
        let up = dir.parent()?.to_path_buf();
        if up == dir {
            return None;
        }
        dir = up;
    };
    let mut files = vec![git_dir.join("config"), git_dir.join("config.worktree")];
    if let Ok(common) = std::fs::read_to_string(git_dir.join("commondir")) {
        let common = js::trim(&common);
        if !common.is_empty() {
            files.push(resolve(&git_dir, common).join("config"));
            files.push(resolve(&git_dir, common).join("config.worktree"));
        }
    }
    let xdg = std::env::var_os("XDG_CONFIG_HOME").filter(|value| !value.is_empty()).map_or_else(|| home().join(".config"), PathBuf::from);
    files.push(home().join(".gitconfig"));
    files.push(xdg.join("git").join("config"));
    for system in ["/etc/gitconfig", "/opt/homebrew/etc/gitconfig", "/usr/local/etc/gitconfig"] {
        files.push(PathBuf::from(system));
    }
    let mut stamps = vec![git_dir.to_string_lossy().into_owned()];
    for file in files {
        let stamp = file_stamp(&file);
        if stamp != "-" {
            match std::fs::read_to_string(&file) {
                Ok(text) if INCLUDE.is_match(&text) => return None,
                Ok(_) => {}
                Err(_) => return None,
            }
        }
        stamps.push(stamp);
    }
    Some(stamps.join("|"))
}

pattern!(FILTER_ENTRY, s, r"^filter\.(.+)\.[^.\n]+\n");
pattern!(MERGE_ENTRY, s, r"^merge\.(.+)\.(?:driver|recursive)\n");

async fn read_filter_overrides(cwd: &Path) -> Vec<String> {
    let ran = raw(cwd, &words(["config", "--null", "--get-regexp", "^(filter|merge)\\."]), QUICK).await;
    let out = if ran.ok() { ran.stdout } else { String::new() };
    let (mut filters, mut merges): (Vec<String>, Vec<String>) = (Vec::new(), Vec::new());
    for entry in out.split('\0') {
        if let Some(found) = FILTER_ENTRY.captures(entry) {
            let name = found[1].to_owned();
            if !filters.contains(&name) {
                filters.push(name);
            }
        }
        if let Some(found) = MERGE_ENTRY.captures(entry) {
            let name = found[1].to_owned();
            if !merges.contains(&name) {
                merges.push(name);
            }
        }
    }
    let mut args = Vec::new();
    for name in &filters {
        for setting in [
            format!("filter.{name}.clean=cat"),
            format!("filter.{name}.smudge=cat"),
            format!("filter.{name}.process="),
            format!("filter.{name}.required=false"),
        ] {
            args.push("-c".into());
            args.push(setting);
        }
    }
    for name in &merges {
        for setting in [format!("merge.{name}.driver="), format!("merge.{name}.recursive=")] {
            args.push("-c".into());
            args.push(setting);
        }
    }
    args
}

/// Overrides every filter driver and merge driver the repository's config names, so reading status,
/// checking for conflicts and merging run none of them. A merge driver left blank makes git treat
/// its files as a conflict, which is the safe answer.
pub async fn filter_overrides(cwd: &Path) -> Vec<String> {
    let Some(stamp) = config_stamp(cwd) else { return read_filter_overrides(cwd).await };
    let key = cwd.to_string_lossy().into_owned();
    if let Some((held, answer)) = OVERRIDES.lock().get(&key)
        && *held == stamp
    {
        return answer.clone();
    }
    let answer = read_filter_overrides(cwd).await;
    let mut cache = OVERRIDES.lock();
    cache.shift_remove(&key);
    cache.insert(key, (stamp, answer.clone()));
    if cache.len() > 64 {
        cache.shift_remove_index(0);
    }
    answer
}

async fn full(args: &[String], cwd: &Path) -> Vec<String> {
    let mut all = safe();
    all.extend(filter_overrides(cwd).await);
    all.extend_from_slice(args);
    all
}

/// Strings for arguments.
pub fn words<const N: usize>(args: [&str; N]) -> Vec<String> {
    args.iter().map(|arg| (*arg).to_owned()).collect()
}

// ── projects.mjs's git ──────────────────────────────────────────────────────────────────────────

/// Runs git for a project: what it printed, or the last line of what it said. `allow_fail` gives
/// None instead of an error. `differences` takes exit 1 as an answer (`git diff --no-index`).
pub async fn git(cwd: &Path, args: &[String], allow_fail: bool, differences: bool) -> Result<Option<String>> {
    let all = full(args, cwd).await;
    let ran = raw(cwd, &all, QUICK).await;
    if ran.ok() || (differences && ran.code == Some(1)) {
        return Ok(Some(ran.stdout));
    }
    // A diff longer than the buffer still shows its beginning.
    if ran.overflow {
        return Ok(Some(ran.stdout));
    }
    if allow_fail {
        return Ok(None);
    }
    Err(Error::new(last_line(&ran, &with_cwd(cwd, &all))))
}

/// A project's git call that has to work, with its output.
pub async fn git_out(cwd: &Path, args: &[String]) -> Result<String> {
    Ok(git(cwd, args, false, false).await?.unwrap_or_default())
}

// ── jobs.mjs's git ──────────────────────────────────────────────────────────────────────────────

/// The same for a job. `long` is for work that can take a while (a new worktree, a merge).
pub async fn job_git(cwd: &Path, args: &[String], allow_fail: bool, long: bool) -> Result<Option<String>> {
    let all = full(args, cwd).await;
    let ran = raw(cwd, &all, if long { LONG } else { JOB }).await;
    if ran.ok() {
        return Ok(Some(ran.stdout));
    }
    if allow_fail {
        return Ok(None);
    }
    Err(Error::new(last_line(&ran, &with_cwd(cwd, &all))))
}

/// A job's git call that may fail, with its output trimmed.
pub async fn job_line(cwd: &Path, args: &[String]) -> Option<String> {
    job_git(cwd, args, true, false).await.ok().flatten().map(|out| js::trim(&out).to_owned())
}

/// What git answered with its exit code.
#[derive(Clone, Debug)]
pub struct Coded {
    pub code: i64,
    pub stdout: String,
    pub stderr: String,
}

/// The same with the exit code: -1 when there is none.
pub async fn git_code(cwd: &Path, args: &[String]) -> Coded {
    let all = full(args, cwd).await;
    let ran = raw(cwd, &all, LONG).await;
    Coded { code: ran.code.map_or(-1, i64::from), stdout: ran.stdout, stderr: ran.stderr }
}

// ── what git prints ─────────────────────────────────────────────────────────────────────────────

/// `git status --porcelain=v1 -b -z` as `{ branch, upstream, ahead, behind, files }`.
pub fn parse_status(text: &str) -> Value {
    pattern!(HEAD, r"^## (?:No commits yet on )?(.+?)(?:\.\.\.(\S+))?(?: \[(?:ahead (\d+))?(?:, )?(?:behind (\d+))?(?:gone)?\])?$");
    let parts: Vec<&str> = text.split('\0').filter(|part| !part.is_empty()).collect();
    let (mut branch, mut upstream, mut ahead, mut behind) = (String::new(), String::new(), 0i64, 0i64);
    let mut files = Vec::new();
    let mut at = 0;
    while at < parts.len() {
        let entry = parts[at];
        at += 1;
        if entry.starts_with("## ") {
            if let Some(found) = HEAD.captures(entry) {
                branch = found[1].to_owned();
                upstream = found.get(2).map_or(String::new(), |m| m.as_str().to_owned());
                ahead = found.get(3).and_then(|m| m.as_str().parse().ok()).unwrap_or(0);
                behind = found.get(4).and_then(|m| m.as_str().parse().ok()).unwrap_or(0);
            }
            continue;
        }
        let mut chars = entry.chars();
        let (x, y) = (chars.next(), chars.next());
        let path = js::slice(entry, 3, js::len(entry));
        let mut file = Map::new();
        file.insert("path".into(), path.into());
        file.insert("staged".into(), Value::Bool(x != Some(' ') && x != Some('?')));
        let kind = if x == Some('?') && y == Some('?') {
            "untracked"
        } else if x == Some('A') || y == Some('A') {
            "added"
        } else if x == Some('D') || y == Some('D') {
            "deleted"
        } else if x == Some('R') || y == Some('R') {
            "renamed"
        } else {
            "modified"
        };
        file.insert("kind".into(), kind.into());
        if kind == "renamed" {
            if let Some(from) = parts.get(at) {
                file.insert("from".into(), (*from).into());
            }
            at += 1;
        }
        files.push(Value::Object(file));
    }
    let mut out = Map::new();
    out.insert("branch".into(), branch.into());
    out.insert("upstream".into(), upstream.into());
    out.insert("ahead".into(), ahead.into());
    out.insert("behind".into(), behind.into());
    out.insert("files".into(), Value::Array(files));
    Value::Object(out)
}

/// One file of `git diff --numstat -z`: its path and its added and removed lines.
#[derive(Clone, Debug, PartialEq)]
pub struct Numstat {
    pub path: String,
    pub added: i64,
    pub removed: i64,
}

fn count(text: &str) -> i64 {
    if text == "-" { 0 } else { text.parse().unwrap_or(0) }
}

/// Splits one numstat field: counts and the rest, when it has the shape. The dot of `.*` matches a
/// line end only when `dot_all` is set (jobs.mjs's pattern has the `s` flag, projects.mjs's not).
fn numstat_field(part: &str, dot_all: bool) -> Option<(i64, i64, String)> {
    let mut fields = part.splitn(3, '\t');
    let (added, removed, rest) = (fields.next()?, fields.next()?, fields.next()?);
    let counts = |text: &str| text == "-" || (!text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit()));
    if !counts(added) || !counts(removed) {
        return None;
    }
    if !dot_all && rest.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
        return None;
    }
    Some((count(added), count(removed), rest.to_owned()))
}

/// The files of `git diff --numstat -z`. A rename's line has an empty path, then the old and new
/// paths as the next two fields.
pub fn parse_numstat(text: &str, dot_all: bool) -> Vec<Numstat> {
    let parts: Vec<&str> = text.split('\0').collect();
    let mut files = Vec::new();
    let mut at = 0;
    while at < parts.len() {
        if let Some((added, removed, mut path)) = numstat_field(parts[at], dot_all) {
            if path.is_empty() {
                path = parts.get(at + 2).map_or(String::new(), |part| (*part).to_owned());
                at += 2;
            }
            files.push(Numstat { path, added, removed });
        }
        at += 1;
    }
    files
}

/// `git merge-tree --write-tree --name-only` as the conflicting files: none when the two merge
/// cleanly, and nothing at all when git can't tell (its version is too old).
pub fn parse_merge_tree(code: i64, stdout: &str) -> Option<Vec<String>> {
    if code == 0 {
        return Some(Vec::new());
    }
    if code != 1 {
        return None;
    }
    let lines: Vec<&str> = stdout.split('\n').skip(1).collect();
    let end = lines.iter().position(|line| line.is_empty());
    let mut out: Vec<String> = Vec::new();
    for line in end.map_or(&lines[..], |end| &lines[..end]).iter().filter(|line| !line.is_empty()) {
        if !out.iter().any(|held| held == line) {
            out.push((*line).to_owned());
        }
    }
    Some(out)
}

/// Lines `git diff --no-index --numstat /dev/null <file>` would count as added, read here instead
/// of by a git process for each new file: a binary file counts none, a symbolic link one (its
/// target). None when the file can't be read.
pub fn new_file_lines(path: &Path) -> Option<i64> {
    use std::io::Read;
    let info = std::fs::symlink_metadata(path).ok()?;
    if info.is_symlink() {
        return Some(i64::from(std::fs::read_link(path).is_ok_and(|target| !target.as_os_str().is_empty())));
    }
    if !info.is_file() {
        return None;
    }
    let mut file = std::fs::File::open(path).ok()?;
    let (mut lines, mut last, mut first) = (0i64, 10u8, true);
    let mut chunk = vec![0u8; 256 * 1024];
    loop {
        let mut filled = 0;
        while filled < chunk.len() {
            match file.read(&mut chunk[filled..]) {
                Ok(0) => break,
                Ok(count) => filled += count,
                Err(_) => return None,
            }
        }
        if filled == 0 {
            break;
        }
        // git's own test: a NUL in the first 8,000 bytes makes the file binary.
        if first && chunk[..filled.min(8000)].contains(&0) {
            return Some(0);
        }
        first = false;
        lines += i64::try_from(chunk[..filled].iter().filter(|byte| **byte == 10).count()).unwrap_or(0);
        last = chunk[filled - 1];
        if filled < chunk.len() {
            break;
        }
    }
    Some(if last == 10 { lines } else { lines + 1 })
}

/// A parsed status's files.
pub fn status_files(status: &Value) -> &[Value] {
    status.list("files")
}
