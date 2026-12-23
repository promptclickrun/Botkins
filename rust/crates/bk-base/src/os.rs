//! What differs between the systems in files and processes, as Node has it.
//!
//! Windows has no modes and no owners, and keeps a file's number and its change time where the standard library doesn't
//! look. Node's `fs` says what stands in for them, and the JavaScript host was written against that. Code that reads these
//! facts reads them here, under the names they have on Unix.

use std::path::PathBuf;

#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub use unix::*;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::*;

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
    fn a_windows_failure_is_the_errno_node_says() {
        for (code, errno) in [(2, 2), (3, 2), (5, 1), (32, 16), (80, 17), (183, 17), (145, 39), (112, 28), (17, 18), (13, 0)] {
            assert_eq!(windows_errno(code).unwrap_or(0), errno, "{code}");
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
