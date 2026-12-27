//! Small helpers over paths and files that the modules here share. They follow Node's `path` and
//! `fs` where the JavaScript relied on them.

use std::{
    io::Write,
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Component, Path, PathBuf},
};

/// `path.dirname` (POSIX): `/a/b` → `/a`, `/a` → `/`, `/` → `/`, `a` → `.`.
pub fn dirname(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        return if path.starts_with('/') { "/".into() } else { ".".into() };
    }
    match trimmed.rfind('/') {
        None => ".".into(),
        Some(at) => {
            let head = trimmed[..at].trim_end_matches('/');
            if head.is_empty() { "/".into() } else { head.into() }
        }
    }
}

/// `path.basename` (POSIX).
pub fn basename(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    trimmed.rsplit('/').next().unwrap_or("").to_owned()
}

/// `path.join`/`path.resolve` without the working folder: steps that climb and stay are taken out.
pub fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// `path.resolve(path)`: from the working folder when it isn't from the top.
pub fn resolve(path: &Path) -> PathBuf {
    if path.is_absolute() { normalize(path) } else { normalize(&std::env::current_dir().unwrap_or_default().join(path)) }
}

/// A file's text, when what is at the path is a plain file (a link is never followed).
pub fn read_plain(path: &Path) -> Option<String> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => std::fs::read_to_string(path).ok(),
        _ => None,
    }
}

/// What is at a path, without following a link there.
pub fn existing(path: &Path) -> Option<std::fs::Metadata> {
    std::fs::symlink_metadata(path).ok()
}

/// Writes a new file with this mode and nothing else under its name: it fails when something is
/// there, and follows no link.
pub fn create_new(path: &Path, mode: u32, data: &[u8]) -> std::io::Result<()> {
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).custom_flags(libc::O_NOFOLLOW).mode(mode).open(path)?;
    file.write_all(data)?;
    // The mode of the new file is the mode asked for, whatever the umask took away.
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
}

/// Puts a whole file under a name in one step: written beside it, then renamed. Whoever reads the
/// folder at that moment finds the old file or the new one, never half of one, and a link under
/// the name is replaced, not written through.
pub fn replace_file(path: &Path, text: &str, mode: u32) -> std::io::Result<()> {
    let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let temp = path.with_file_name(format!(".{name}.{}", hex(&bk_base::random_bytes::<6>())));
    let result = (|| {
        create_new(&temp, mode, text.as_bytes())?;
        std::fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

/// Renames the link `next` over the link `current`. The replaced link first gets a second name in `keep_in`, a folder
/// that stays installed until a later update. When it can't have one, `current` is left as it is.
///
/// Linux's ext4 empties a link when its last name goes. A lookup that goes through the link at that very moment can
/// read it as empty, and a program that is there is then "no such file". So the last name goes long after the switch,
/// and never with an update's own folder.
pub fn replace_link(next: &Path, current: &Path, keep_in: &Path) -> std::io::Result<()> {
    // A second name for the link itself, not for what it points at.
    let kept = keep_in.join(format!(".replaced-{}", hex(&bk_base::random_bytes::<6>())));
    std::fs::hard_link(current, kept)
        .map_err(|error| std::io::Error::new(error.kind(), format!("The version in use can't be kept while it is switched ({error}).")))?;
    std::fs::rename(next, current)
}

/// Bytes as lower-case hex.
pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `fs.rmSync(path, { recursive: true, force: true })`: a link is removed, never followed.
pub fn remove_all(path: &Path) -> std::io::Result<()> {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
        Ok(meta) if meta.is_dir() => std::fs::remove_dir_all(path),
        Ok(_) => std::fs::remove_file(path),
    }
}

/// The owner of a path, without following a link.
pub fn owner_of(path: &Path) -> Option<(u32, u32)> {
    std::fs::symlink_metadata(path).ok().map(|meta| (meta.uid(), meta.gid()))
}
