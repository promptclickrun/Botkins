//! What several commands share: words made safe to show, a word written for a shell, and the sentences Node gives for
//! a file that couldn't be read or written (the commands quote them).

use std::{io, sync::OnceLock};

use regex::Regex;

use crate::text::{has_unshown, shown_text};

/// A word as it can be shown: a character that would move or hide the text around it is written as its number.
pub fn safe(text: &str) -> String {
    shown_text(text)
}

/// A command line for a person to read: each word as it is when it has plain characters only, else quoted as JSON.
pub fn shown(line: &[String]) -> String {
    static PLAIN: OnceLock<Regex> = OnceLock::new();
    let plain = PLAIN.get_or_init(|| Regex::new(r"^[A-Za-z0-9_@%+=:,./-]+$").expect("a fixed pattern"));
    line.iter().map(|word| if plain.is_match(word) { word.clone() } else { bk_base::js::quoted(&safe(word)) }).collect::<Vec<_>>().join(" ")
}

/// One word of a command that Botkins prints for someone to run, written so that a shell reads it as that one word. A
/// word that cannot be shown as it is (a control character, a mark that turns text) is not printed: `placeholder` is.
pub fn shell_word(word: &str, placeholder: &str) -> String {
    static PLAIN: OnceLock<Regex> = OnceLock::new();
    if has_unshown(word) {
        return placeholder.to_owned();
    }
    let plain = PLAIN.get_or_init(|| Regex::new(r"^[A-Za-z0-9_@.+=:,/-]+$").expect("a fixed pattern"));
    if plain.is_match(word) { word.to_owned() } else { format!("'{}'", word.replace('\'', "'\\''")) }
}

/// The code and words Node gives for a system error, as in "ENOENT: no such file or directory, open 'x'".
pub fn node_error(error: &io::Error, syscall: &str, path: Option<&str>) -> String {
    let (code, about) = match error.raw_os_error() {
        Some(libc::ENOENT) => ("ENOENT", "no such file or directory"),
        Some(libc::EACCES) => ("EACCES", "permission denied"),
        Some(libc::EPERM) => ("EPERM", "operation not permitted"),
        Some(libc::EISDIR) => ("EISDIR", "illegal operation on a directory"),
        Some(libc::ENOTDIR) => ("ENOTDIR", "not a directory"),
        Some(libc::EEXIST) => ("EEXIST", "file already exists"),
        Some(libc::ENOSPC) => ("ENOSPC", "no space left on device"),
        Some(libc::EROFS) => ("EROFS", "read-only file system"),
        Some(libc::ENAMETOOLONG) => ("ENAMETOOLONG", "name too long"),
        Some(libc::ELOOP) => ("ELOOP", "too many symbolic links encountered"),
        Some(libc::ENOTEMPTY) => ("ENOTEMPTY", "directory not empty"),
        Some(libc::EMFILE) => ("EMFILE", "too many open files"),
        _ => return error.to_string(),
    };
    match path {
        Some(path) => format!("{code}: {about}, {syscall} '{path}'"),
        None => format!("{code}: {about}, {syscall}"),
    }
}

/// `readFileSync(path, "utf8")`, with Node's sentence on failure.
pub fn read_text(path: &str) -> Result<String, String> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(String::from_utf8_lossy(&bytes).into_owned()),
        Err(error) if error.raw_os_error() == Some(libc::EISDIR) => Err(node_error(&error, "read", None)),
        Err(error) => Err(node_error(&error, "open", Some(path))),
    }
}
