//! What is said when a run's files can't be written because a disk or a quota is full (the parts of
//! disk-health.mjs that harness/claude.mjs uses: `isWriteFailure`, `failureCode`, `describe`).
//!
//! The record of such failures, one notice per folder for the person, belongs to the host. The crate
//! tells it through a [`DiskReport`] and says the sentence it gets back.

use std::{io, sync::Arc, sync::LazyLock};

use bk_base::js;
use regex::Regex;

/// Free and total bytes of the file system a folder is on.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Space {
    pub free: f64,
    pub total: f64,
}

/// A folder that couldn't be written to.
#[derive(Clone, Debug, PartialEq)]
pub struct Problem {
    pub folder: String,
    /// `ENOSPC`, `EDQUOT` or `EIO`.
    pub code: String,
    pub space: Option<Space>,
}

/// Notes a failed write to a folder (a path that ends in `/`) in the host's record, `from` saying what was being written.
/// It answers the problem, or none when the error isn't a write failure.
pub type DiskReport = Arc<dyn Fn(&io::Error, &str, &str) -> Option<Problem> + Send + Sync>;

static DISK_FULL_WORDS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i-u)\b(?:ENOSPC|EDQUOT)\b|system error -(?:28|122)\b|no space left|quota exceeded").expect("a fixed pattern"));
static QUOTA_WORDS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)system error -122\b|quota").expect("a fixed pattern"));
static SPACE_WORDS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)no space left").expect("a fixed pattern"));

/// The system's number for "disk quota exceeded": 122 on Linux, 69 on macOS.
const EDQUOT: [i32; 2] = [122, 69];
const ENOSPC: [i32; 3] = [28, 112, 39];
const EIO: i32 = 5;

/// True when `error` says the disk or the person's quota is full.
pub fn is_disk_full(error: &io::Error) -> bool {
    if matches!(error.kind(), io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded) {
        return true;
    }
    if error.raw_os_error().is_some_and(|errno| EDQUOT.contains(&errno) || ENOSPC.contains(&errno)) {
        return true;
    }
    DISK_FULL_WORDS.is_match(&error.to_string())
}

/// True for a failed write that is the disk's fault, not the caller's: full, over quota, or an I/O error.
pub fn is_write_failure(error: &io::Error) -> bool {
    is_disk_full(error) || error.raw_os_error() == Some(EIO)
}

/// The kind of failure, in a word the person can look up.
pub fn failure_code(error: &io::Error) -> &'static str {
    let text = error.to_string();
    let errno = error.raw_os_error();
    if errno.is_some_and(|errno| EDQUOT.contains(&errno)) || error.kind() == io::ErrorKind::QuotaExceeded || QUOTA_WORDS.is_match(&text) {
        return "EDQUOT";
    }
    if errno.is_some_and(|errno| ENOSPC.contains(&errno)) || error.kind() == io::ErrorKind::StorageFull || SPACE_WORDS.is_match(&text) {
        return "ENOSPC";
    }
    if errno == Some(EIO) {
        return "EIO";
    }
    "UNKNOWN"
}

fn gb(bytes: f64) -> String {
    let gib = 1024.0_f64.powi(3);
    format!("{} GB", js::fixed(bytes / gib, if bytes < 10.0 * gib { 1 } else { 0 }))
}

/// One plain sentence about a problem, for the person.
pub fn describe(problem: &Problem) -> String {
    let why = match problem.code.as_str() {
        "EDQUOT" => "this user's disk quota is full",
        "EIO" => "the disk reported an I/O error",
        _ => "the disk is full",
    };
    let space = problem.space.map_or_else(String::new, |space| format!(" {} of {} free there.", gb(space.free), gb(space.total)));
    format!("Botkins couldn't write to {}: {why} ({}).{space}", problem.folder, problem.code)
}

/// The problem that a failed write to `folder` is, when it is the disk's fault, without a host record behind it.
pub fn problem_of(error: &io::Error, folder: &str) -> Option<Problem> {
    if !is_write_failure(error) {
        return None;
    }
    let trimmed = folder.trim_end_matches(['/', '\\']);
    let folder = if trimmed.is_empty() { folder } else { trimmed };
    Some(Problem { folder: folder.to_owned(), code: failure_code(error).to_owned(), space: None })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw(errno: i32) -> io::Error {
        io::Error::from_raw_os_error(errno)
    }

    #[test]
    fn a_full_disk_or_quota_is_a_write_failure() {
        assert!(is_write_failure(&raw(28)));
        assert!(is_write_failure(&raw(122)));
        assert!(is_write_failure(&raw(5)));
        assert!(is_write_failure(&io::Error::other("ENOSPC: no space left on device, write")));
        assert!(is_write_failure(&io::Error::other("UNKNOWN: unknown error, system error -122")));
        assert!(is_write_failure(&io::Error::other("Quota exceeded")));
        assert!(!is_write_failure(&raw(13)));
        assert!(!is_write_failure(&io::Error::other("nothing wrong")));
        assert!(is_disk_full(&raw(28)));
        assert!(!is_disk_full(&raw(5)));
    }

    #[test]
    fn the_failure_is_named() {
        assert_eq!(failure_code(&raw(28)), "ENOSPC");
        assert_eq!(failure_code(&raw(5)), "EIO");
        assert_eq!(failure_code(&io::Error::other("system error -122")), "EDQUOT");
        assert_eq!(failure_code(&io::Error::other("Disk quota exceeded")), "EDQUOT");
        assert_eq!(failure_code(&io::Error::other("no space left on device")), "ENOSPC");
        assert_eq!(failure_code(&io::Error::other("else")), "UNKNOWN");
    }

    #[test]
    fn the_sentence_names_the_folder_the_cause_and_the_room() {
        let mut problem = Problem { folder: "/data/claude-tmp".to_owned(), code: "ENOSPC".to_owned(), space: None };
        assert_eq!(describe(&problem), "Botkins couldn't write to /data/claude-tmp: the disk is full (ENOSPC).");
        problem.space = Some(Space { free: 1.5 * 1024.0_f64.powi(3), total: 100.0 * 1024.0_f64.powi(3) });
        assert_eq!(describe(&problem), "Botkins couldn't write to /data/claude-tmp: the disk is full (ENOSPC). 1.5 GB of 100 GB free there.");
        problem.code = "EDQUOT".to_owned();
        assert!(describe(&problem).contains("this user's disk quota is full (EDQUOT)"));
        problem.code = "EIO".to_owned();
        assert!(describe(&problem).contains("the disk reported an I/O error (EIO)"));
    }

    #[test]
    fn a_folder_loses_its_trailing_slash() {
        assert_eq!(problem_of(&raw(28), "/a/b/").map(|problem| problem.folder), Some("/a/b".to_owned()));
        assert_eq!(problem_of(&raw(28), "/").map(|problem| problem.folder), Some("/".to_owned()));
        assert_eq!(problem_of(&raw(13), "/a/"), None);
    }
}
