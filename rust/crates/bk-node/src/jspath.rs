//! Paths the way `node:path` writes them on this system (the Windows ones are in [`win32`]), and the errors of the
//! file system the way Node words them.
//!
//! The node host judges a path by its text before it looks at the disk (`relative`, `resolve`), so
//! the rules are Node's: a `..` is taken away by looking at the text alone, and a name that starts with
//! two dots counts as leaving the folder. Words that a bot reads in an answer are Node's too.

use std::path::{Path, PathBuf};

use bk_base::{Error, js};

#[cfg(any(windows, test))]
mod win32;
#[cfg(windows)]
pub use win32::{basename, dirname, is_absolute, join, relative, resolve};

/// `path.isAbsolute`.
#[cfg(unix)]
pub fn is_absolute(path: &str) -> bool {
    path.starts_with('/')
}

/// `path.normalize` without the trailing-slash detail that nothing here reads: `a/./b/../c` is `a/c`.
#[cfg(unix)]
fn segments(path: &str, absolute: bool) -> Vec<&str> {
    let mut out: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if out.last().is_some_and(|last| *last != "..") {
                    out.pop();
                } else if !absolute {
                    out.push("..");
                }
            }
            other => out.push(other),
        }
    }
    out
}

/// `path.resolve(base, ...rest)`: each part that is absolute starts again; the result has no `.`, no
/// `..` and no trailing slash. A relative start is taken from the folder the program runs in.
#[cfg(unix)]
pub fn resolve(parts: &[&str]) -> String {
    let mut path = String::new();
    for part in parts.iter().rev() {
        if part.is_empty() {
            continue;
        }
        path = if path.is_empty() { (*part).to_owned() } else { format!("{part}/{path}") };
        if is_absolute(part) {
            break;
        }
    }
    if !is_absolute(&path) {
        let here = std::env::current_dir().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_else(|_| "/".into());
        path = if path.is_empty() { here } else { format!("{here}/{path}") };
    }
    let kept = segments(&path, true);
    format!("/{}", kept.join("/"))
}

/// `path.join`: the parts joined and tidied; an empty result is ".".
#[cfg(unix)]
pub fn join(parts: &[&str]) -> String {
    let joined = parts.iter().filter(|part| !part.is_empty()).copied().collect::<Vec<_>>().join("/");
    if joined.is_empty() {
        return ".".into();
    }
    let absolute = is_absolute(&joined);
    let kept = segments(&joined, absolute).join("/");
    let trailing = joined.ends_with('/') && !kept.is_empty();
    let body = match (absolute, kept.is_empty()) {
        (true, _) => format!("/{kept}"),
        (false, true) => ".".into(),
        (false, false) => kept,
    };
    if trailing { format!("{body}/") } else { body }
}

/// `path.dirname`.
#[cfg(unix)]
pub fn dirname(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        return if path.starts_with('/') { "/".into() } else { ".".into() };
    }
    match trimmed.rfind('/') {
        None => ".".into(),
        Some(at) => {
            let head = trimmed[..at].trim_end_matches('/');
            if head.is_empty() { "/".into() } else { head.to_owned() }
        }
    }
}

/// `path.basename`.
#[cfg(unix)]
pub fn basename(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    trimmed.rsplit('/').next().unwrap_or_default().to_owned()
}

/// `path.relative(from, to)` for two paths that are taken as absolute.
#[cfg(unix)]
pub fn relative(from: &str, to: &str) -> String {
    let (from, to) = (resolve(&[from]), resolve(&[to]));
    if from == to {
        return String::new();
    }
    let a = segments(&from, true);
    let b = segments(&to, true);
    let common = a.iter().zip(b.iter()).take_while(|(x, y)| x == y).count();
    let mut out: Vec<&str> = vec![".."; a.len() - common];
    out.extend(&b[common..]);
    out.join("/")
}

/// Whether `target` is the folder `root` or inside it, as the text says: the check of the node host.
pub fn is_inside(root: &str, target: &str) -> bool {
    let rel = relative(root, target);
    rel.is_empty() || (!rel.starts_with("..") && !is_absolute(&rel))
}

/// This person's home folder, as `os.homedir()` has it.
pub fn home() -> String {
    std::env::home_dir().map(|dir| dir.to_string_lossy().into_owned()).filter(|dir| !dir.is_empty()).unwrap_or_else(|| "/".into())
}

/// A path in the form the operating system takes.
pub fn os(path: &str) -> &Path {
    Path::new(path)
}

/// The text of a path from the system. A name that isn't text is shown with replacement marks.
pub fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

pub fn buf(path: &str) -> PathBuf {
    PathBuf::from(path)
}

/// `fs.realpathSync`.
pub fn real(path: &str) -> std::io::Result<String> {
    bk_base::os::realpath(path).map(|real| text(&real))
}

/// `fs.existsSync`: whether the path leads to something, links followed.
pub fn exists(path: &str) -> bool {
    std::fs::metadata(path).is_ok()
}

/// The code and the words Node gives to an error of the system.
fn describe(error: &std::io::Error) -> (&'static str, &'static str) {
    use std::io::ErrorKind::*;
    match bk_base::os::errno(error) {
        Some(2) => ("ENOENT", "no such file or directory"),
        Some(13) => ("EACCES", "permission denied"),
        Some(17) => ("EEXIST", "file already exists"),
        Some(20) => ("ENOTDIR", "not a directory"),
        Some(21) => ("EISDIR", "illegal operation on a directory"),
        Some(39) | Some(66) => ("ENOTEMPTY", "directory not empty"),
        Some(22) => ("EINVAL", "invalid argument"),
        Some(1) => ("EPERM", "operation not permitted"),
        Some(18) => ("EXDEV", "cross-device link not permitted"),
        Some(28) => ("ENOSPC", "no space left on device"),
        Some(30) => ("EROFS", "read-only file system"),
        Some(36) | Some(63) => ("ENAMETOOLONG", "name too long"),
        Some(40) | Some(62) => ("ELOOP", "too many symbolic links encountered"),
        _ => match error.kind() {
            NotFound => ("ENOENT", "no such file or directory"),
            PermissionDenied => ("EACCES", "permission denied"),
            AlreadyExists => ("EEXIST", "file already exists"),
            _ => ("EIO", "i/o error"),
        },
    }
}

/// The error of a file operation in Node's words: `ENOENT: no such file or directory, mkdir '/a/b'`.
pub fn failed(error: &std::io::Error, call: &str, path: &str) -> Error {
    let (code, said) = describe(error);
    Error::new(format!("{code}: {said}, {call} '{path}'"))
}

/// The same for a call with two paths: `EINVAL: invalid argument, rename '/a' -> '/b'`.
pub fn failed_between(error: &std::io::Error, call: &str, from: &str, to: &str) -> Error {
    let (code, said) = describe(error);
    Error::new(format!("{code}: {said}, {call} '{from}' -> '{to}'"))
}

/// The code Node gives the error, as `error.code` does.
pub fn code(error: &std::io::Error) -> &'static str {
    describe(error).0
}

/// A name's units, for ordering as JavaScript orders text.
pub fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

/// The length of a text in the units a limit counts.
pub fn len(text: &str) -> usize {
    js::len(text)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn resolves_and_relates_like_node() {
        assert_eq!(resolve(&["/a/b", "../c"]), "/a/c");
        assert_eq!(resolve(&["/a", "/b", "c"]), "/b/c");
        assert_eq!(resolve(&["/a/b/"]), "/a/b");
        assert_eq!(resolve(&["/.."]), "/");
        assert_eq!(relative("/a/b", "/a/b/c/d"), "c/d");
        assert_eq!(relative("/a/b", "/a/c"), "../c");
        assert_eq!(relative("/a", "/a"), "");
        assert_eq!(join(&["/home/x", "docs/./y"]), "/home/x/docs/y");
        assert_eq!(dirname("/a/b/c"), "/a/b");
        assert_eq!(dirname("/a"), "/");
        assert_eq!(dirname("/"), "/");
        assert_eq!(dirname("a"), ".");
        assert_eq!(basename("/a/b.txt"), "b.txt");
        assert_eq!(basename("/a/b/"), "b");
    }

    #[test]
    fn a_name_with_two_dots_counts_as_outside_like_the_original() {
        assert!(!is_inside("/root", "/root/..hidden"));
        assert!(is_inside("/root", "/root/.hidden"));
        assert!(is_inside("/root", "/root"));
        assert!(!is_inside("/root", "/root-evil"));
    }
}
