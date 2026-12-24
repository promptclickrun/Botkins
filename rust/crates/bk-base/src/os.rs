//! What differs between the systems in files and processes, as Node has it.
//!
//! Windows has no modes and no owners, and keeps a file's number and its change time where the standard library doesn't
//! look. Node's `fs` says what stands in for them, and the JavaScript host was written against that. Code that reads these
//! facts reads them here, under the names they have on Unix.

use std::path::{Component, Path, PathBuf};

#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub use unix::*;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::*;

/// `path.resolve(base, target)` for a whole `base`, as text: `.` and `..` folded away, links not followed. A drive or a
/// share stays in front, which a fold that starts again from `/` would lose on Windows.
pub fn resolve(base: &Path, target: &Path) -> PathBuf {
    lexical(&base.join(target))
}

/// [`resolve`] of a path that is whole already.
pub fn lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            part => out.push(part),
        }
    }
    out
}

/// A resolved path without the `\\?\` that Windows puts before it: Node's `realpath` gives none, and `cmd.exe` and a
/// comparison with a path that was typed don't take it.
pub fn without_verbatim(path: PathBuf) -> PathBuf {
    let Some(text) = path.to_str() else { return path };
    let Some(rest) = text.strip_prefix(r"\\?\") else { return path };
    if let Some(share) = rest.strip_prefix(r"UNC\") {
        return PathBuf::from(format!(r"\\{share}"));
    }
    // Only a drive letter can stand alone: `\\?\Volume{…}` has no other name.
    let mut start = rest.bytes();
    match (start.next(), start.next()) {
        (Some(letter), Some(b':')) if letter.is_ascii_alphabetic() => PathBuf::from(rest),
        _ => path,
    }
}

/// Puts a program's arguments on its command. One case needs care on Windows, `cmd.exe /d /s /c <line>`: cmd takes the rest
/// of its own line as it stands, less the two quotes around it, so a line quoted the usual way reaches it with `\"` for
/// every quote it has, and a command such as `copy "%FROM%\.env" .env` fails.
pub fn arguments<A: AsRef<std::ffi::OsStr>>(command: &mut std::process::Command, program: &str, args: &[A]) {
    #[cfg(windows)]
    if let Some(line) = cmd_line(program, args) {
        use std::os::windows::process::CommandExt;
        command.args(["/d", "/s", "/c"]).raw_arg(line);
        return;
    }
    let _ = program;
    command.args(args);
}

/// What follows `cmd.exe /d /s /c` on its command line, when this is such a call.
#[cfg(any(windows, test))]
fn cmd_line<A: AsRef<std::ffi::OsStr>>(program: &str, args: &[A]) -> Option<std::ffi::OsString> {
    let name = program.rsplit(['/', '\\']).next()?.to_ascii_lowercase();
    let [d, s, c, line] = args else { return None };
    if !matches!(name.as_str(), "cmd" | "cmd.exe") || [d, s, c].map(AsRef::as_ref) != ["/d", "/s", "/c"] {
        return None;
    }
    let mut quoted = std::ffi::OsString::from("\"");
    quoted.push(line);
    quoted.push("\"");
    Some(quoted)
}

/// Whether a rename or a write failed because another program holds the file for a moment (a virus scanner, the search
/// indexer): what `atomic-write.mjs` tries again as EPERM, EACCES and EBUSY. Windows says the last with a sharing or a
/// lock violation, which have no `ErrorKind` of their own.
pub fn held(error: &std::io::Error) -> bool {
    use std::io::ErrorKind::{PermissionDenied, ResourceBusy};
    matches!(error.kind(), PermissionDenied | ResourceBusy) || (cfg!(windows) && matches!(error.raw_os_error(), Some(32 | 33)))
}

/// The `errno` that Node reports for a Windows error (libuv's `uv_translate_sys_error`), in Linux's numbers.
#[cfg(any(windows, test))]
fn windows_errno(code: i32) -> Option<i32> {
    Some(match code {
        1 => 21,                                 // EISDIR: a function the thing does not have, as reading a folder.
        2 | 3 | 15 | 123 | 126 | 161 | 267 => 2, // ENOENT
        4 => 24,                                 // EMFILE
        5 => 1,                                  // EPERM
        17 => 18,                                // EXDEV
        19 => 30,                                // EROFS
        32 | 33 | 231 => 16,                     // EBUSY
        39 | 112 => 28,                          // ENOSPC
        80 | 183 => 17,                          // EEXIST
        111 | 206 => 36,                         // ENAMETOOLONG
        145 => 39,                               // ENOTEMPTY
        740 | 998 | 1920 => 13,                  // EACCES
        1921 => 40,                              // ELOOP
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_that_another_program_holds_is_tried_again() {
        use std::io::{Error, ErrorKind};
        assert!(held(&ErrorKind::PermissionDenied.into()) && !held(&ErrorKind::NotFound.into()));
        // A sharing and a lock violation on Windows. Elsewhere the same numbers are other failures.
        assert_eq!([32, 33].map(|code| held(&Error::from_raw_os_error(code))), [cfg!(windows); 2]);
    }

    #[cfg(windows)]
    #[test]
    fn a_drive_that_stands_for_another_place_keeps_its_letter() {
        let dir = std::env::temp_dir().join(format!("bk-drive-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("in")).unwrap();
        std::fs::write(dir.join("in").join("a.txt"), "x").unwrap();
        // `subst` gives a folder a drive letter, as a mapped network drive gives one to a share.
        let letter = ('D'..='Y').rev().find(|letter| !std::path::Path::new(&format!(r"{letter}:\")).exists()).expect("a free letter");
        let drive = format!("{letter}:");
        let subst = |args: [&str; 2]| std::process::Command::new("subst").args(args).status().is_ok_and(|status| status.success());
        assert!(subst([&drive, dir.to_str().unwrap()]), "subst");
        let real = [format!(r"{drive}\in\a.txt"), format!(r"{drive}\")].map(realpath);
        subst([&drive, "/d"]);
        std::fs::remove_dir_all(&dir).unwrap();
        let real = real.map(|path| path.unwrap().to_string_lossy().into_owned());
        assert_eq!(real, [format!(r"{drive}\in\a.txt"), format!(r"{drive}\")]);
    }

    #[test]
    fn a_folded_path_keeps_what_it_starts_with() {
        let folded = |base: &str, target: &str| resolve(Path::new(base), Path::new(target));
        assert_eq!(folded("/a/b", "c/./d/../e/"), PathBuf::from("/a/b/c/e"));
        assert_eq!(folded("/a", "/x/y"), PathBuf::from("/x/y"));
        assert_eq!(folded("/a", "../../.."), PathBuf::from("/"));
        #[cfg(windows)]
        {
            assert_eq!(folded(r"C:\a\b", r"..\c"), PathBuf::from(r"C:\a\c"));
            assert_eq!(folded("/", r"D:\a\.\b"), PathBuf::from(r"D:\a\b"));
            assert_eq!(folded(r"C:\a", r"\b"), PathBuf::from(r"C:\b"));
            assert_eq!(folded(r"\\server\share\a", r"..\..\b"), PathBuf::from(r"\\server\share\b"));
        }
    }

    #[test]
    fn what_was_written_can_be_put_on_the_disk() {
        let folder = std::env::temp_dir().join(format!("bk-base-sync-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join("kept");
        std::fs::write(&file, "kept").unwrap();
        sync_file(&file).unwrap();
        sync_folder(&folder).unwrap();
        // A read-only file too, as the objects of a repository are, and it stays read-only.
        chmod(&file, 0o400).unwrap();
        sync_file(&file).unwrap();
        assert!(std::fs::metadata(&file).unwrap().permissions().readonly());
        assert!(sync_file(folder.join("gone")).is_err() && sync_folder(folder.join("gone")).is_err());
        chmod(&file, 0o600).unwrap();
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn a_windows_failure_is_the_errno_node_says() {
        for (code, errno) in [(2, 2), (3, 2), (5, 1), (32, 16), (80, 17), (183, 17), (145, 39), (112, 28), (17, 18), (13, 0)] {
            assert_eq!(windows_errno(code).unwrap_or(0), errno, "{code}");
        }
    }

    #[test]
    fn a_line_for_cmd_keeps_its_own_quotes() {
        let line = |program: &str, args: &[&str]| cmd_line(program, args).map(|line| line.to_string_lossy().into_owned());
        let said = r#"copy "%A%\b" c"#;
        assert_eq!(line(r"C:\Windows\System32\CMD.exe", &["/d", "/s", "/c", said]), Some(format!("\"{said}\"")));
        assert_eq!(line("cmd.exe", &["/c", said]), None);
        assert_eq!(line("sh", &["/d", "/s", "/c", said]), None);
    }

    #[test]
    fn a_folded_path_keeps_where_it_starts() {
        let folded = |path: &str| lexical(std::path::Path::new(path)).to_string_lossy().into_owned();
        if cfg!(windows) {
            assert_eq!(folded(r"C:\a\.\b\..\c\"), r"C:\a\c");
            assert_eq!(folded("D:/a/../.."), r"D:\");
            assert_eq!(folded(r"\\server\share\a\.."), r"\\server\share\");
        } else {
            assert_eq!(folded("/a/./b/../c/"), "/a/c");
            assert_eq!(folded("/a/../.."), "/");
        }
    }

    #[test]
    fn a_resolved_path_is_the_one_node_says() {
        let plain = |path: &str| without_verbatim(PathBuf::from(path)).to_string_lossy().into_owned();
        assert_eq!(plain(r"\\?\C:\Users\me\a.txt"), r"C:\Users\me\a.txt");
        assert_eq!(plain(r"\\?\d:\"), r"d:\");
        assert_eq!(plain(r"\\?\UNC\server\share\a"), r"\\server\share\a");
        assert_eq!(plain(r"\\?\Volume{0f1}\a"), r"\\?\Volume{0f1}\a");
        assert_eq!(plain(r"C:\a"), r"C:\a");
        assert_eq!(plain("/home/me/a"), "/home/me/a");
    }
}
