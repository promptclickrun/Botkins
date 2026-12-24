//! What Botkins knows about files it couldn't write because a disk or a quota was full
//! (disk-health.mjs).
//!
//! A write that fails (ENOSPC, EDQUOT, EIO) must never take a process down: the work that failed
//! is given up, the failure is noted here once per folder, and the person hears of it once (the
//! host sends one owner notice; `botkins status` and `botkins doctor` show it).

use std::{
    path::Path,
    sync::Arc,
    time::{Duration, SystemTime},
};

use bk_base::{Value, js, json::number};
use parking_lot::Mutex;
use regex::Regex;
use serde_json::json;

/// A problem is current until this long passes with no new failure in its folder.
pub const CURRENT: Duration = Duration::from_secs(60 * 60);
/// At most this many folders are tracked; the oldest goes first.
const MAX_FOLDERS: usize = 32;
/// How long a leftover in a Botkins temporary folder is kept before a sweep removes it.
pub const LEFTOVER: Duration = Duration::from_secs(24 * 60 * 60);
/// A folder with at least this much free has room again.
pub const ROOM_AGAIN: u64 = 64 * 1024 * 1024;

const ENOSPC: i64 = 28;
const EIO: i64 = 5;

const EDQUOT: i64 = 122;

/// Linux says 122; other systems number the over-quota error differently, so theirs counts too.
fn is_quota(errno: i64) -> bool {
    errno == EDQUOT || errno == i64::from(rustix::io::Errno::DQUOT.raw_os_error())
}

/// A failed write, as much of it as is told.
#[derive(Clone, Debug, Default)]
pub struct WriteError {
    /// "ENOSPC", "EIO" and the like.
    pub code: Option<String>,
    pub errno: Option<i64>,
    pub message: String,
}

impl From<&std::io::Error> for WriteError {
    fn from(error: &std::io::Error) -> Self {
        let errno = error.raw_os_error().map(i64::from);
        let code = errno.and_then(|errno| match errno {
            ENOSPC => Some("ENOSPC".to_owned()),
            EIO => Some("EIO".to_owned()),
            _ if is_quota(errno) => Some("EDQUOT".to_owned()),
            _ => None,
        });
        Self { code, errno, message: error.to_string() }
    }
}

/// True when `error` says the disk or the person's quota is full.
pub fn is_disk_full(error: &WriteError) -> bool {
    if matches!(error.code.as_deref(), Some("ENOSPC" | "EDQUOT")) {
        return true;
    }
    if error.errno.map(i64::abs).is_some_and(|errno| errno == ENOSPC || is_quota(errno)) {
        return true;
    }
    Regex::new(r"(?i)\b(?:ENOSPC|EDQUOT)\b|system error -(?:28|122)\b|no space left|quota exceeded").expect("a fixed pattern").is_match(&error.message)
}

/// True for a failed write that is the disk's fault, not the caller's: full, over quota, or an I/O error.
pub fn is_write_failure(error: &WriteError) -> bool {
    is_disk_full(error) || error.code.as_deref() == Some("EIO") || error.errno.map(i64::abs) == Some(EIO)
}

/// The kind of failure, in a word the person can look up.
pub fn failure_code(error: &WriteError) -> String {
    if matches!(error.code.as_deref(), Some("ENOSPC" | "EDQUOT" | "EIO")) {
        return error.code.clone().unwrap_or_default();
    }
    let errno = error.errno.map(i64::abs);
    let lower = error.message.to_lowercase();
    if errno.is_some_and(is_quota) || lower.contains("quota") || Regex::new(r"(?i)system error -122\b").expect("a fixed pattern").is_match(&error.message) {
        return "EDQUOT".into();
    }
    if errno == Some(ENOSPC) || lower.contains("no space left") {
        return "ENOSPC".into();
    }
    if errno == Some(EIO) {
        return "EIO".into();
    }
    error.code.clone().unwrap_or_else(|| "UNKNOWN".into())
}

/// Tells how much room the file system of a folder has.
pub type Room = Arc<dyn Fn(&str) -> Option<Space> + Send + Sync>;

/// How much room a file system has.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Space {
    pub free: u64,
    pub total: u64,
}

/// Free and total bytes of the file system `path` is on (its nearest folder that exists), or nothing.
pub fn space_at(path: &Path) -> Option<Space> {
    let mut at = Some(path);
    while let Some(folder) = at {
        if let Some(space) = space_of(folder) {
            return Some(space);
        }
        at = folder.parent().filter(|parent| !parent.as_os_str().is_empty());
    }
    None
}

#[cfg(unix)]
fn space_of(folder: &Path) -> Option<Space> {
    let stat = rustix::fs::statvfs(folder).ok()?;
    Some(Space { free: stat.f_bavail.saturating_mul(stat.f_frsize), total: stat.f_blocks.saturating_mul(stat.f_frsize) })
}

#[cfg(windows)]
fn space_of(folder: &Path) -> Option<Space> {
    let (free, total) = bk_base::os::disk_space(folder).ok()?;
    Some(Space { free, total })
}

fn gb(bytes: u64) -> String {
    let gib = bytes as f64 / (1024.0 * 1024.0 * 1024.0);
    format!("{} GB", js::fixed(gib, if bytes < 10 * 1024 * 1024 * 1024 { 1 } else { 0 }))
}

/// One folder that couldn't be written to.
#[derive(Clone, Debug, PartialEq)]
pub struct Problem {
    pub folder: String,
    pub code: String,
    pub first_at: i64,
    pub last_at: i64,
    pub count: u64,
    pub from: String,
    pub space: Option<Space>,
}

impl Problem {
    /// The problem as JSON, in the order a status shows it; `message` is added by [`DiskHealth::problems`].
    pub fn to_json(&self) -> Value {
        let mut value = json!({"folder": self.folder, "code": self.code, "firstAt": self.first_at, "lastAt": self.last_at, "count": self.count, "from": self.from, "space": null});
        if let Some(space) = self.space {
            value["space"] = json!({"free": number(space.free as f64), "total": number(space.total as f64)});
        }
        value
    }
}

/// One plain sentence about a problem, for status, doctor and the owner's notice.
pub fn describe(problem: &Problem) -> String {
    let why = match problem.code.as_str() {
        "EDQUOT" => "this user's disk quota is full",
        "EIO" => "the disk reported an I/O error",
        _ => "the disk is full",
    };
    let space = problem.space.map(|space| format!(" {} of {} free there.", gb(space.free), gb(space.total))).unwrap_or_default();
    format!("Botkins couldn't write to {}: {why} ({}).{space}", problem.folder, problem.code)
}

type Listener = Arc<dyn Fn(&Problem) + Send + Sync>;

/// The record of write failures in one process.
pub struct DiskHealth {
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    space: Room,
    problems: Mutex<Vec<Problem>>,
    listeners: Mutex<Vec<(u64, Listener)>>,
}

impl Default for DiskHealth {
    fn default() -> Self {
        Self::new(Arc::new(bk_base::now_ms), Arc::new(|folder| space_at(Path::new(folder))))
    }
}

impl DiskHealth {
    pub fn new(now: Arc<dyn Fn() -> i64 + Send + Sync>, space: Room) -> Self {
        Self { now, space, problems: Mutex::new(Vec::new()), listeners: Mutex::new(Vec::new()) }
    }

    /// Notes a failed write to `path` (a file or a folder). Gives the problem, or nothing when the
    /// error is not a write failure. Listeners hear once per spell: when a folder fails and no
    /// other problem is current, so a full disk is one notice however many folders it fails.
    pub fn report(&self, error: &WriteError, path: &str, from: &str) -> Option<Problem> {
        if !is_write_failure(error) || path.is_empty() {
            return None;
        }
        let folder = if path.ends_with(['/', '\\']) {
            let trimmed = path.trim_end_matches(['/', '\\']);
            if trimmed.is_empty() { path.to_owned() } else { trimmed.to_owned() }
        } else {
            Path::new(path)
                .parent()
                .map_or_else(|| ".".to_owned(), |parent| if parent.as_os_str().is_empty() { ".".to_owned() } else { parent.to_string_lossy().into_owned() })
        };
        self.note(&folder, &failure_code(error), from)
    }

    /// Notes a problem another process found, as `report` does.
    pub fn note(&self, folder: &str, code: &str, from: &str) -> Option<Problem> {
        if folder.is_empty() {
            return None;
        }
        let at = (self.now)();
        let current = i64::try_from(CURRENT.as_millis()).unwrap_or(i64::MAX);
        let space = (self.space)(folder);
        let (problem, quiet) = {
            let mut problems = self.problems.lock();
            let known = problems.iter().find(|problem| problem.folder == folder).cloned();
            let fresh = known.as_ref().is_none_or(|known| at - known.last_at > current);
            let quiet = !problems.iter().any(|problem| at - problem.last_at <= current);
            let problem = Problem {
                folder: folder.to_owned(),
                code: code.to_owned(),
                first_at: if fresh { at } else { known.as_ref().map_or(at, |known| known.first_at) },
                last_at: at,
                count: if fresh { 1 } else { known.as_ref().map_or(0, |known| known.count) + 1 },
                from: if from.is_empty() { known.map(|known| known.from).unwrap_or_default() } else { from.to_owned() },
                space,
            };
            problems.retain(|held| held.folder != folder);
            problems.push(problem.clone());
            if problems.len() > MAX_FOLDERS {
                problems.remove(0);
            }
            (problem, quiet)
        };
        if quiet {
            let listeners: Vec<Listener> = self.listeners.lock().iter().map(|(_, listener)| listener.clone()).collect();
            for listener in listeners {
                // A listener's own trouble is not the write's.
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| listener(&problem)));
            }
        }
        Some(problem)
    }

    /// The current problems, newest first, each with the free space measured now and its sentence.
    pub fn problems(&self) -> Vec<Value> {
        let at = (self.now)();
        let current = i64::try_from(CURRENT.as_millis()).unwrap_or(i64::MAX);
        let mut held: Vec<Problem> = self.problems.lock().iter().filter(|problem| at - problem.last_at <= current).cloned().collect();
        held.sort_by_key(|problem| std::cmp::Reverse(problem.last_at));
        held.into_iter()
            .map(|mut problem| {
                problem.space = (self.space)(&problem.folder).or(problem.space);
                let mut value = problem.to_json();
                value["message"] = Value::String(describe(&problem));
                value
            })
            .collect()
    }

    /// Whether any problem is current: a timer that watches for room again runs only while so.
    pub fn has_current(&self) -> bool {
        let at = (self.now)();
        let current = i64::try_from(CURRENT.as_millis()).unwrap_or(i64::MAX);
        self.problems.lock().iter().any(|problem| at - problem.last_at <= current)
    }

    /// Lets go of the problems whose folder has room again, so a later failure is a new spell and
    /// is said again. Gives how many were let go.
    pub fn room_again(&self, enough: u64) -> usize {
        let mut problems = self.problems.lock();
        let before = problems.len();
        problems.retain(|problem| (self.space)(&problem.folder).is_none_or(|space| space.free < enough));
        before - problems.len()
    }

    /// Calls `listener(problem)` when a folder starts failing. Gives what stops it.
    pub fn on_problem(self: &Arc<Self>, listener: impl Fn(&Problem) + Send + Sync + 'static) -> Box<dyn FnOnce() + Send> {
        let id = self.listeners.lock().last().map_or(1, |(id, _)| id + 1);
        self.listeners.lock().push((id, Arc::new(listener)));
        let this = self.clone();
        Box::new(move || this.listeners.lock().retain(|(held, _)| *held != id))
    }
}

/// Removes what is in `dir` and was last changed more than `keep` before `now`: the leftovers of
/// runs ended by a crash or a kill. Entries can be limited to names starting with `prefix`. Never fails.
pub fn sweep_old(dir: &Path, keep: Duration, prefix: &str, now: SystemTime) {
    let Ok(names) = std::fs::read_dir(dir) else { return };
    for entry in names.flatten() {
        if !prefix.is_empty() && !entry.file_name().to_string_lossy().starts_with(prefix) {
            continue;
        }
        let path = entry.path();
        let old = std::fs::symlink_metadata(&path)
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age > keep);
        if old {
            // Gone already, or not ours to remove.
            let _ = if path.is_dir() && !path.is_symlink() { std::fs::remove_dir_all(&path) } else { std::fs::remove_file(&path) };
        }
    }
}
